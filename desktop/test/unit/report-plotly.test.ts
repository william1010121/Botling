import * as fs from "node:fs";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { brotliCompressSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../../builtin-plugins/botling.report/src/build-cli";
import { preparePlotlyFigure, MAX_FIGURE_BYTES, type PlotlyRenderResult } from "../../builtin-plugins/botling.report/src/lib/plotly-figure";
import { runBuildReportCommand } from "../../src/main-v3/report-cli";
import { createPlotlyRenderer } from "../../src/main-v3/report-plotly";
import { desktop, tempDir } from "../helpers";

vi.mock("node:fs", async (original) => ({ ...await original<typeof fs>() }));
const realFs = await vi.importActual<typeof fs>("node:fs");

const PLUGIN = join(desktop, "builtin-plugins", "botling.report");
const FIGURE = JSON.stringify({ data: [{ type: "bar", x: ["甲"], y: [7] }], layout: { width: 640 } });
const ART = '<svg xml:base="https://example.invalid" viewBox="0 0 640 370"><defs><clipPath id="guide"><rect width="640" height="370"/></clipPath></defs>' +
  '<script>unexpected()</script><g clip-path="url(#guide)"><text style="fill:rgb(28,28,31);font-family:foreign">#1c1c1f</text>' +
  '<rect fill="rgba(47,111,224,0.25)" style="cursor:image-set(&quot;https://example.invalid/a&quot; 1x)" onload="unexpected()"/>' +
  '<path filter="u&#114;l(https://example.invalid/f)" style="fill:u&#114;l(https://example.invalid/b)" stroke="rgb(178, 106, 0)"/></g></svg>';

function setup() {
  const dir = tempDir("report-plotly");
  const body = join(dir, "body.html");
  const out = join(dir, "report.html");
  writeFileSync(join(dir, "figure.json"), FIGURE);
  writeFileSync(body, '<main class="rp"><h1>圖表</h1><div class="fg" data-plotly="figure.json" aria-label="比較"></div></main>');
  const stdout = vi.fn();
  const stderr = vi.fn();
  const run = (args: string[], render?: (json: string) => Promise<PlotlyRenderResult>) => runCli(
    [...args, "--shell", join(PLUGIN, "skills", "report", "shell.html"), "--json"], { stdout, stderr }, render,
  );
  return { dir, body, out, stdout, run };
}

function mockHost() {
  const plugin = tempDir("report-plotly-host");
  mkdirSync(join(plugin, "assets"));
  writeFileSync(join(plugin, "assets", "plotly.min.js.br"), brotliCompressSync("void 0;"));
  const ready = vi.fn(async () => {});
  const destroy = vi.fn();
  const loadURL = vi.fn(async (_url: string) => {});
  const chart = { replaceChildren: vi.fn() };
  const Plotly = {
    newPlot: vi.fn(async () => {}),
    toImage: vi.fn(async () => "data:image/svg+xml," + encodeURIComponent("<svg/>")),
    purge: vi.fn(),
  };
  const context = createContext({ Plotly, Error, document: { getElementById: () => chart } });
  const executeJavaScript = vi.fn(async (code: string) => runInContext(code, context) as unknown);
  const setWindowOpenHandler = vi.fn<(handler: () => { action: string }) => void>();
  const on = vi.fn<(event: string, handler: (event: { preventDefault(): void }) => void) => void>();
  const initWindow = vi.fn<(options: Electron.BrowserWindowConstructorOptions) => void>();
  class Window {
    constructor(options: Electron.BrowserWindowConstructorOptions) { initWindow(options); }
    loadURL = loadURL;
    webContents = { executeJavaScript, setWindowOpenHandler, on };
    destroy = destroy;
    isDestroyed = () => false;
  }
  type BeforeRequest = (details: { url: string }, reply: (result: { cancel: boolean }) => void) => void;
  const onBeforeRequest = vi.fn<(listener: BeforeRequest) => void>();
  const setPermissionRequestHandler = vi.fn();
  const setPermissionCheckHandler = vi.fn<(handler: () => boolean) => void>();
  const fromPartition = vi.fn(() => ({
    webRequest: { onBeforeRequest }, setPermissionRequestHandler, setPermissionCheckHandler,
  }));
  const electron = { app: { whenReady: ready }, BrowserWindow: Window, session: { fromPartition } };
  const renderer = createPlotlyRenderer(electron as unknown as Parameters<typeof createPlotlyRenderer>[0], plugin);
  return { renderer, destroy, chart, Plotly, executeJavaScript, fromPartition, initWindow, loadURL,
    onBeforeRequest, setWindowOpenHandler, setPermissionCheckHandler, setPermissionRequestHandler, on };
}

describe("offline Plotly reports", () => {
  it("renders figure JSON in check and build, sanitizes the SVG, and uses the shell palette", async () => {
    const { body, out, run, stdout } = setup();
    const render = vi.fn(async (_figure: string) => ART);
    expect(await run(["--check", body], render)).toBe(0);
    expect(await run([body, out], render)).toBe(0);
    expect(render).toHaveBeenCalledTimes(2);
    expect(JSON.parse(render.mock.calls[0]![0]!)).toMatchObject({
      data: [{ type: "bar", x: ["甲"], y: [7] }],
      layout: { width: 640, height: 370, template: { layout: { font: { color: "#1C1C1F" }, showlegend: false } } },
    });
    const html = readFileSync(out, "utf8");
    expect(html).toContain('data-botling-chart="plotly"');
    expect(html).toContain('data-botling-theme="vars"');
    expect(html).toContain('data-zoom=""');
    expect(html).toContain('aria-label="比較"');
    expect(html).toContain('clip-path="url(#bc1-guide)"');
    expect(html).toContain('style="fill:var(--text)">#1c1c1f</text>');
    expect(html).toContain('fill="color-mix(in srgb,var(--blue) 25%,transparent)"');
    expect(html).toContain('stroke="var(--orange-chart)"');
    expect(html).not.toMatch(/unexpected\(|onload=|example\.invalid|font-family:foreign|data-plotly=/);
    expect(JSON.parse(stdout.mock.lastCall![0])).toMatchObject({ ok: true, stats: { charts: 1 }, warnings: [expect.stringContaining("removed")] });
  });

  it("refuses paths outside the body directory, non-JSON files, missing renderer, and failed exports", async () => {
    const { dir, body, out, run, stdout } = setup();
    const render = vi.fn(async (_figure: string) => ART);
    const writeBody = (src: string) => writeFileSync(body, `<main class="rp"><h1>圖表</h1><div class="fg" data-plotly="${src}" aria-label="圖"></div></main>`);
    const expectFailure = async (message: string, renderer?: typeof render) => {
      expect(await run([body, out], renderer)).toBe(1);
      expect(JSON.parse(stdout.mock.lastCall![0]).errors.join("\n")).toContain(message);
    };

    const external = join(tempDir("report-plotly-external"), "outside.json");
    writeFileSync(external, FIGURE);
    symlinkSync(external, join(dir, "outside.json"));
    writeBody("outside.json");
    await expectFailure("escapes the body directory", render);
    writeBody("https://example.invalid/chart.json");
    await expectFailure("external or URI", render);
    writeFileSync(join(dir, "figure.txt"), FIGURE);
    writeBody("figure.txt");
    await expectFailure("must be an .json file", render);
    writeBody("figure.json");
    await expectFailure("run Botling --build-report");
    expect(render).not.toHaveBeenCalled();
    writeFileSync(body, readFileSync(body, "utf8").replace("</main>",
      '<div class="fg" data-plotly="figure.json" aria-label="第二張"></div></main>'));
    render.mockRejectedValueOnce(new Error("untrusted figure payload"));
    await expectFailure("could not render the Plotly figure offline", render);
    expect(stdout.mock.lastCall![0]).not.toContain("untrusted figure payload");
    expect(render).toHaveBeenCalledTimes(1);
    writeBody("figure.json");
    render.mockResolvedValueOnce(" ".repeat(4 * 1024 * 1024 + 1));
    await expectFailure("SVG exceeds 4 MiB", render);
  });

  it("checks the UTF-8 file size before calling Chromium and accepts the exact limit", async () => {
    const { dir, body, run, stdout } = setup();
    const data = `${FIGURE.slice(0, -1)},"note":"${"字".repeat(Math.floor(MAX_FIGURE_BYTES / 3) - 100)}"}`;
    const atLimit = data.padEnd(data.length + (MAX_FIGURE_BYTES - Buffer.byteLength(data)), " ");
    const render = vi.fn(async () => '<svg><text fill="#1c1c1f">值</text></svg>');
    writeFileSync(join(dir, "figure.json"), atLimit);
    expect(await run(["--check", body], render)).toBe(0);
    writeFileSync(join(dir, "figure.json"), atLimit + "\n");
    expect(await run(["--check", body], render)).toBe(1);
    expect(render).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout.mock.lastCall![0]).errors[0]).toContain("exceeds 2097152 bytes");
  });

  it.each([
    ['{"data":[{"type":"bar","__proto__":{}}],"layout":{}}', "reserved object key"],
    ['{"data":[{"type":"bar","constructor":{}}],"layout":{}}', "reserved object key"],
    ['{"data":[{"type":"bar","prototype":{}}],"layout":{}}', "reserved object key"],
    ['{"data":[{"type":"scattergl"}],"layout":{}}', "unsupported trace type"],
    ['{"data":[],"layout":{}}', "nonempty data array"],
    ['{"data":[{}],"layout":{"images":[]}}', "static inline data only"],
    ['{"data":[{}],"layout":{"updatemenus":[]}}', "static inline data only"],
    ['{"data":[{}],"layout":{},"frames":[]}', "static inline data only"],
    ['{"data":[{}],"layout":{"width":1601}}', "between 120 and 1600"],
    ['{"data":[{}],"layout":{"width":119}}', "between 120 and 1600"],
    ['{"data":[{}],"layout":{"width":640.5}}', "between 120 and 1600"],
    ['{', "invalid Plotly figure JSON"],
  ])("rejects invalid or unsupported specs (%s)", (input, error) => {
    expect(() => preparePlotlyFigure(input)).toThrow(error);
  });

  it("preserves the report template over a supplied figure template", () => {
    const prepared = preparePlotlyFigure('{"data":[{}],"layout":{"template":{"layout":{"font":{"size":1}}}}}');
    expect(JSON.parse(prepared).layout.template.layout.font).toMatchObject({ size: 14, color: "#1C1C1F" });
  });

  it("centres labels on horizontal bar axes while respecting explicit report axis styling", () => {
    const { layout } = JSON.parse(preparePlotlyFigure(JSON.stringify({
      data: [
        { type: "scatter", y: [3] },
        { type: "bar", orientation: "h", yaxis: "y2", x: [7], y: ["甲"] },
        { type: "bar", orientation: "h", yaxis: "y3", x: [9], y: ["乙"] },
      ],
      layout: {
        yaxis2: { autorange: "reversed" },
        yaxis3: { ticklabelposition: "inside" },
      },
    })));
    expect(layout.yaxis2).toEqual({ autorange: "reversed", ticklabelposition: "outside" });
    expect(layout.yaxis3).toEqual({ ticklabelposition: "inside" });
    expect(layout.yaxis).toBeUndefined();
    expect(layout.template.layout.yaxis.ticklabelposition).toBe("inside top");
  });

  it.each([
    { type: "funnel", x: [5], y: ["A"] },
    { type: "histogram", orientation: "h", y: ["A"] },
    { type: "box", orientation: "h", x: [5], y: ["A"] },
    { type: "violin", orientation: "h", x: [5], y: ["A"] },
    { type: "waterfall", orientation: "h", x: [5], y: ["A"] },
  ])("defaults horizontal $type category ticks to outside", (trace) => {
    const { layout } = JSON.parse(preparePlotlyFigure(JSON.stringify({ data: [trace], layout: {} })));
    expect(layout.yaxis.ticklabelposition).toBe("outside");
  });

  it("reports a single bounded figure error and still renders the following chart", async () => {
    const { body, out, run, stdout } = setup();
    const twoFigures = readFileSync(body, "utf8").replace("</main>",
      '<div class="fg" data-plotly="figure.json" aria-label="第二張"></div></main>');
    writeFileSync(body, twoFigures);
    const render = vi.fn(async (_figure: string): Promise<PlotlyRenderResult> => ART);
    render.mockResolvedValueOnce({ figureError: "bad\n\u001b\u2028\u202e trace " + "字".repeat(250) + "unwanted" });
    expect(await run([body, out], render)).toBe(1);
    const report = JSON.parse(stdout.mock.lastCall![0]);
    expect(report.errors).toEqual(['Plotly figure "figure.json" failed: bad  trace ' + '字'.repeat(189)]);
    expect(report.stats.charts).toBe(1);
    expect(render).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(out)).toBe(false);
  });

  it.each(["inode", "realpath", "size"] as const)("refuses an asset changed after open (%s)", async (change) => {
    const { dir, body, out, run, stdout } = setup();
    const asset = join(dir, "figure.json");
    const replacement = join(dir, "replacement.json");
    const render = vi.fn(async () => ART);
    const checked = change === "realpath" ? join(dir, "old.json") : asset;
    if (change === "realpath") {
      fs.renameSync(asset, checked);
      fs.symlinkSync(checked, asset);
      writeFileSync(replacement, FIGURE);
    }
    const checkedPath = realFs.realpathSync.native(checked);
    let openedAsset: number | undefined;
    const stat = change === "size" ? vi.spyOn(fs, "fstatSync").mockImplementation((fd) => {
      const snapshot = realFs.fstatSync(fd);
      if (fd === openedAsset) realFs.appendFileSync(checked, " ");
      return snapshot;
    }) : undefined;
    const open = vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      const fd = realFs.openSync(path, flags, mode);
      if (path === checkedPath) {
        openedAsset = fd;
        if (change !== "size") {
          realFs.renameSync(asset, asset + ".bak");
          if (change === "inode") realFs.writeFileSync(asset, FIGURE);
          else realFs.symlinkSync(replacement, asset);
        }
      }
      return fd;
    });
    try {
      expect(await run([body, out], render)).toBe(1);
      expect(JSON.parse(stdout.mock.lastCall![0]).errors).toEqual(['Plotly figure changed while it was read: "figure.json"']);
      expect(render).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      stat?.mockRestore();
    }
  });

  it.skipIf(!realFs.constants.O_NOFOLLOW)("does not open a symlink swapped in just before open", async () => {
    const { dir, body, out, run } = setup();
    const asset = join(realFs.realpathSync.native(dir), "figure.json");
    const external = join(tempDir("plotly-swap-external"), "external.json");
    writeFileSync(external, FIGURE);
    let attempted = false;
    let opened = false;
    const spy = vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (path !== asset) return realFs.openSync(path, flags, mode);
      attempted = true;
      realFs.renameSync(asset, asset + ".bak");
      realFs.symlinkSync(external, asset);
      const fd = realFs.openSync(path, flags, mode);
      opened = true;
      return fd;
    });
    try {
      expect(await run([body, out], vi.fn(async () => ART))).toBe(1);
      expect(attempted).toBe(true);
      expect(opened).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("closes the renderer if the plugin command throws and passes the selected plugin directory and callback", async () => {
    const built = tempDir("plotly-report-cli");
    const plugin = join(built, "botling.report");
    mkdirSync(plugin);
    writeFileSync(join(plugin, "package.json"), JSON.stringify({
      name: "botling.report", version: "1.0.0", ccb: {
        contributes: { agentCommands: [{ id: "botling.report.build", flag: "--build-report", script: "build-report.cjs", docs: "skills/report/guide.md" }] },
      },
    }));
    writeFileSync(join(plugin, "build-report.cjs"), `exports.runCli = async (_args, _io, render) => {
      if (await render("figure") !== "rendered") throw Error("renderer missing");
      throw Error("plugin failed after rendering");
    };`);
    const render = vi.fn(async (_figure: string) => "rendered");
    const close = vi.fn();
    const factory = vi.fn(() => ({ render, close }));
    await expect(runBuildReportCommand([], built, {}, { stdout: vi.fn(), stderr: vi.fn() }, factory))
      .rejects.toThrow("plugin failed after rendering");
    expect(factory).toHaveBeenCalledWith(plugin);
    expect(render).toHaveBeenCalledWith("figure");
    expect(close).toHaveBeenCalledOnce();
  });

  it("destroys its window if startup fails after the window exists", async () => {
    const { renderer, destroy, loadURL } = mockHost();
    loadURL.mockRejectedValueOnce(new Error("startup failed"));
    await expect(renderer.render(FIGURE)).rejects.toThrow("startup failed");
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("destroys its window if Chromium rejects a render request", async () => {
    const { renderer, destroy, executeJavaScript } = mockHost();
    await renderer.render(FIGURE);
    executeJavaScript.mockRejectedValueOnce(new Error("renderer crashed"));
    await expect(renderer.render(FIGURE)).rejects.toThrow("renderer crashed");
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("refuses other image formats and closes on an invalid renderer response", async () => {
    const { renderer, destroy, Plotly } = mockHost();
    Plotly.toImage.mockResolvedValueOnce("data:image/png,not-an-svg");
    await expect(renderer.render(FIGURE)).rejects.toThrow("Plotly did not return an SVG");
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("clears a failed figure and reuses the window for the next render", async () => {
    const { renderer, destroy, chart, Plotly } = mockHost();
    Plotly.toImage.mockRejectedValueOnce(new Error("invalid trace inside Plotly"));
    await expect(renderer.render(FIGURE)).resolves.toEqual({ figureError: "invalid trace inside Plotly" });
    expect(Plotly.purge).toHaveBeenCalledOnce();
    expect(chart.replaceChildren).toHaveBeenCalledOnce();
    expect(destroy).not.toHaveBeenCalled();
    await expect(renderer.render(FIGURE)).resolves.toBe("<svg/>");
    renderer.close();
  });

  it("ends a stalled render at the 15 second deadline", async () => {
    vi.useFakeTimers();
    const { renderer, destroy, executeJavaScript } = mockHost();
    try {
      await renderer.render(FIGURE);
      executeJavaScript.mockImplementationOnce(() => new Promise(() => {}));
      const timeout = renderer.render(FIGURE).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(destroy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(destroy).toHaveBeenCalledOnce();
      expect(await timeout).toMatchObject({ message: "Plotly rendering timed out in Botling" });
    } finally {
      renderer.close();
      vi.useRealTimers();
    }
  });

  it("uses one hidden, offline Chromium window and passes JSON as data to Plotly SVG export", async () => {
    const { renderer, destroy, chart, Plotly, fromPartition, initWindow, loadURL,
      onBeforeRequest, setWindowOpenHandler, setPermissionCheckHandler, setPermissionRequestHandler, on } = mockHost();
    const text = '"); throw new Error("this is only text"); //';
    const input = JSON.stringify({ data: [{ text }], layout: { width: 640, height: 370 } });
    expect(await renderer.render(input)).toBe("<svg/>");
    expect(await renderer.render(input)).toBe("<svg/>");
    expect(fromPartition).toHaveBeenCalledWith("botling-report-plotly");
    expect(initWindow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      show: false, focusable: false,
      webPreferences: expect.objectContaining({ sandbox: true, offscreen: true, contextIsolation: true, nodeIntegration: false }),
    }));
    expect(decodeURIComponent(loadURL.mock.lastCall![0])).toContain("default-src 'none'");
    const reply = vi.fn();
    const filter = onBeforeRequest.mock.lastCall![0];
    filter({ url: "https://example.invalid/data" }, reply);
    filter({ url: "file:///tmp/data.txt" }, reply);
    filter({ url: "data:text/html,test" }, reply);
    expect(reply.mock.calls).toEqual([[{ cancel: true }], [{ cancel: true }], [{ cancel: false }]]);
    expect(setWindowOpenHandler.mock.lastCall![0]()).toEqual({ action: "deny" });
    expect(setPermissionCheckHandler.mock.lastCall![0]()).toBe(false);
    const permission = vi.fn();
    setPermissionRequestHandler.mock.lastCall![0](null, "clipboard-read", permission);
    expect(permission).toHaveBeenCalledWith(false);
    const preventDefault = vi.fn();
    expect(on.mock.lastCall![0]).toBe("will-frame-navigate");
    on.mock.lastCall![1]({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(Plotly.newPlot).toHaveBeenCalledWith(chart, [{ text }], { width: 640, height: 370 }, {
      staticPlot: true, displayModeBar: false,
    });
    expect(Plotly.toImage).toHaveBeenCalledWith(chart, { format: "svg", width: 640, height: 370 });
    expect(Plotly.purge).toHaveBeenCalledTimes(2);
    expect(chart.replaceChildren).toHaveBeenCalledTimes(2);
    renderer.close();
    renderer.close();
    expect(destroy).toHaveBeenCalledOnce();
  });
});
