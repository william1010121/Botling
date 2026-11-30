import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { brotliCompressSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../../builtin-plugins/botling.report/src/build-cli";
import { preparePlotlyFigure, MAX_FIGURE_BYTES } from "../../builtin-plugins/botling.report/src/lib/plotly-figure";
import { createPlotlyRenderer } from "../../src/main-v3/report-plotly";
import { desktop, tempDir } from "../helpers";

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
  const run = (args: string[], render?: (json: string) => Promise<string>) => runCli(
    [...args, "--shell", join(PLUGIN, "skills", "report", "shell.html"), "--json"], { stdout, stderr }, render,
  );
  return { dir, body, out, stdout, run };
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
    ['{"data":[{"type":"scattergl"}],"layout":{}}', "unsupported trace type"],
    ['{"data":[],"layout":{}}', "nonempty data array"],
    ['{"data":[{}],"layout":{"images":[]}}', "static inline data only"],
    ['{"data":[{}],"layout":{},"frames":[]}', "static inline data only"],
    ['{"data":[{}],"layout":{"width":1601}}', "between 120 and 1600"],
    ['{', "invalid Plotly figure JSON"],
  ])("rejects invalid or unsupported specs (%s)", (input, error) => {
    expect(() => preparePlotlyFigure(input)).toThrow(error);
  });

  it("uses one hidden, offline Chromium window and passes JSON as data to Plotly SVG export", async () => {
    const plugin = tempDir("report-plotly-host");
    mkdirSync(join(plugin, "assets"));
    writeFileSync(join(plugin, "assets", "plotly.min.js.br"), brotliCompressSync("void 0;"));
    const ready = vi.fn(async () => {});
    const destroy = vi.fn();
    const loadURL = vi.fn(async (_url: string) => {});
    const chart = { replaceChildren: vi.fn() };
    const Plotly = {
      newPlot: vi.fn(),
      toImage: vi.fn(async () => "data:image/svg+xml," + encodeURIComponent("<svg/>")),
      purge: vi.fn(),
    };
    const executeJavaScript = vi.fn(async (code: string) => runInNewContext(code, {
      Plotly, document: { getElementById: () => chart },
    }) as unknown);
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
    renderer.close();
    renderer.close();
    expect(destroy).toHaveBeenCalledOnce();
  });
});
