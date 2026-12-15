// html_preview / html_render for the Gemini app connection (core/outside-mcp/html-tools.ts): result shapes (image block and
// paths), name rules, the readable-folder boundary for `file` (symlinks, dot folders, `..`), output file modes and atomic
// replacement, the switch checked again after the capture (CS-02), the deadline and the busy limit. The capture is a fake.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OutsideHtmlTools, OUTSIDE_HTML_TOOLS, type HtmlToolsOptions } from "../../src/core/outside-mcp/html-tools";
import { writeFileStaged } from "../../src/core/outside-mcp/install";
import type { McpToolResult } from "../../src/core/outside-mcp/server";

let root: string, out: string, read: string, outside: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "outside-tools-")));
  out = join(root, "out"); read = join(root, "read"); outside = join(root, "outside");
  for (const dir of [out, read, outside]) mkdirSync(dir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const png = Buffer.from("\x89PNG fixture");
function tools(options: Partial<HtmlToolsOptions> = {}) {
  const capture = vi.fn(async (_html: string, _theme: string, _diagnostics: unknown, _live: () => boolean) => ({ contentHeight: 321, screenshotHeight: 321, png }));
  const made = new OutsideHtmlTools({ outputDir: () => out, readRoot: () => read, live: () => true, capture, ...options });
  return { made, capture: (options.capture as typeof capture | undefined) ?? capture };
}
const textOf = (result: McpToolResult) => (result.content[0] as { text: string }).text;

describe("result shapes", () => {
  it("html_preview answers with the measurements as text and the PNG as an image block, and writes nothing", async () => {
    const { made, capture } = tools();
    const result = await made.call("html_preview", { html: "<p>Chart</p>", theme: "dark" });
    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(2);
    expect(JSON.parse(textOf(result))).toMatchObject({ width: 728, contentHeight: 321, console: [], pageErrors: [], blockedRequests: 0 });
    expect(result.content[1]).toEqual({ type: "image", mimeType: "image/png", data: png.toString("base64") });
    expect(capture).toHaveBeenCalledWith(expect.stringContaining("default-src 'none'"), "dark", expect.anything(), expect.any(Function));
    expect(readdirSync(out)).toEqual([]);
  });

  it("html_render saves <name>.html (the offline document) and <name>.png, 0644, and answers with both paths and the image", async () => {
    const { made, capture } = tools();
    const result = await made.call("html_render", { html: "<p>Sales</p>", name: "sales-q4" });
    expect(result.isError).toBeUndefined();
    const info = JSON.parse(textOf(result));
    expect(info).toMatchObject({ html: join(out, "sales-q4.html"), png: join(out, "sales-q4.png"), contentHeight: 321 });
    expect(result.content[1]).toEqual({ type: "image", mimeType: "image/png", data: png.toString("base64") });
    expect(capture).toHaveBeenCalledWith(expect.any(String), "light", expect.anything(), expect.any(Function));
    const html = readFileSync(info.html, "utf8");
    expect(html).toContain("<p>Sales</p>");
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(readFileSync(info.png)).toEqual(png);
    for (const file of [info.html, info.png]) {
      const stat = lstatSync(file);
      expect(stat.isFile()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o644);
    }
    // The same call again (a retry): the same pair, replaced in place, no staging files left (CS-11).
    const again = await made.call("html_render", { html: "<p>Sales</p>", name: "sales-q4" });
    expect(JSON.parse(textOf(again))).toMatchObject({ html: info.html, png: info.png });
    expect(readdirSync(out).sort()).toEqual(["sales-q4.html", "sales-q4.png"]);
  });

  it("lists the two tools with closed schemas (name required for html_render)", () => {
    const { made } = tools();
    expect(made.list().map((tool) => tool.name)).toEqual(["html_preview", "html_render"]);
    expect(OUTSIDE_HTML_TOOLS[1]!.inputSchema).toMatchObject({ required: ["name"], additionalProperties: false });
  });
});

describe("arguments", () => {
  it("refuses a name that could leave the output folder or pick an extension, before rendering", async () => {
    const { made, capture } = tools();
    for (const name of ["../x", "a/b", "x.html", "", "a b", ".hidden", "n".repeat(65), "..", "a\\b", "名字", 7]) {
      const result = await made.call("html_render", { html: "<p>x</p>", name });
      expect(result.isError, String(name)).toBe(true);
      expect(textOf(result)).toMatch(/name/);
    }
    expect(capture).not.toHaveBeenCalled();
    expect(readdirSync(out)).toEqual([]);
    expect(readdirSync(root).sort()).toEqual(["out", "outside", "read"]);
    expect((await made.call("html_render", { html: "<p>x</p>", name: "n".repeat(64) })).isError).toBeUndefined();
  });

  it("refuses unknown tools, unknown keys, both or neither source, and a bad theme", async () => {
    const { made, capture } = tools();
    expect((await made.call("shell", {})).isError).toBe(true);
    const bad: Record<string, unknown>[] = [{}, { html: "<p>x</p>", file: join(read, "a.html") }, { html: "<p>x</p>", width: 300 }, { html: "<p>x</p>", theme: "system" }, { html: "" }];
    for (const args of bad) expect((await made.call("html_preview", args)).isError, JSON.stringify(args)).toBe(true);
    const unknown = await made.call("html_preview", { html: "x", ["a\nb"]: 1 });
    expect(textOf(unknown)).not.toMatch(/\n/);
    expect(capture).not.toHaveBeenCalled();
  });
});

describe("file: only inside the readable folder", () => {
  it("reads a regular file there, inlining a sibling stylesheet", async () => {
    writeFileSync(join(read, "chart.html"), '<link rel="stylesheet" href="chart.css"><p class="c">From file</p>');
    writeFileSync(join(read, "chart.css"), ".c{color:red}");
    const { made, capture } = tools();
    const result = await made.call("html_preview", { file: join(read, "chart.html") });
    expect(result.isError).toBeUndefined();
    const document = capture.mock.calls[0]![0] as string;
    expect(document).toContain("From file");
    expect(document).toContain(".c{color:red}");
  });

  it("refuses files outside it, symlinks out of it, dot folders, '..' and a missing readable folder", async () => {
    writeFileSync(join(outside, "secret.html"), "<p>secret</p>");
    symlinkSync(join(outside, "secret.html"), join(read, "link.html"));
    symlinkSync(outside, join(read, "linked-dir"));
    mkdirSync(join(read, ".hidden"));
    writeFileSync(join(read, ".hidden", "x.html"), "<p>hidden</p>");
    writeFileSync(join(read, "uses-outside.html"), '<link rel="stylesheet" href="../outside/s.css"><p>x</p>');
    writeFileSync(join(outside, "s.css"), "p{}");
    const { made, capture } = tools();
    for (const file of [join(outside, "secret.html"), join(read, "link.html"), join(read, "linked-dir", "secret.html"),
      join(read, ".hidden", "x.html"), `${read}/../outside/secret.html`, "relative.html", join(read, "uses-outside.html")]) {
      const result = await made.call("html_preview", { file });
      expect(result.isError, file).toBe(true);
      expect(textOf(result)).not.toContain("secret");
    }
    expect(capture).not.toHaveBeenCalled();
    const closed = tools({ readRoot: () => { throw new Error("ENOENT /gone"); } });
    writeFileSync(join(read, "ok.html"), "<p>ok</p>");
    const refused = await closed.made.call("html_preview", { file: join(read, "ok.html") });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/readable folder/);
    expect(closed.capture).not.toHaveBeenCalled();
  });
});

describe("output writes", () => {
  it("replaces a symlink planted at the target instead of writing through it", async () => {
    writeFileSync(join(outside, "victim.txt"), "keep");
    symlinkSync(join(outside, "victim.txt"), join(out, "chart.html"));
    const { made } = tools();
    expect((await made.call("html_render", { html: "<p>x</p>", name: "chart" })).isError).toBeUndefined();
    expect(readFileSync(join(outside, "victim.txt"), "utf8")).toBe("keep");
    expect(lstatSync(join(out, "chart.html")).isSymbolicLink()).toBe(false);
  });

  it("refuses a folder that is not canonical and leaves nothing when the last check fails", () => {
    symlinkSync(out, join(root, "out-link"));
    expect(() => writeFileStaged(join(root, "out-link"), "a.png", png, 0o644)).toThrow(/unavailable/);
    expect(() => writeFileStaged(out, "../a.png", png, 0o644)).toThrow(/name/);
    expect(() => writeFileStaged(out, "a.png", png, 0o644, () => { throw new Error("switched off"); })).toThrow("switched off");
    expect(readdirSync(out)).toEqual([]);
    expect(existsSync(join(root, "a.png"))).toBe(false);
  });

  it("an unusable output folder refuses the save with Botling's own words", async () => {
    const { made } = tools({ outputDir: () => { throw new Error(`ENOENT ${join(root, "gone")}`); } });
    const result = await made.call("html_render", { html: "<p>x</p>", name: "x" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/output folder/);
  });
});

describe("the switch, the deadline and the busy limit", () => {
  it("saves nothing when the connection is turned off while the capture runs (CS-02)", async () => {
    let on = true;
    const capture = vi.fn(async () => { on = false; return { contentHeight: 1, screenshotHeight: 1, png }; });
    const { made } = tools({ live: () => on, capture });
    const result = await made.call("html_render", { html: "<p>x</p>", name: "late" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/turned off/);
    expect(readdirSync(out)).toEqual([]);
    expect((await made.call("html_preview", { html: "<p>x</p>" })).isError).toBe(true);
  });

  it("answers within the deadline and tells the capture to stop", async () => {
    let seen: (() => boolean) | undefined;
    let release!: () => void;
    const capture = vi.fn((_html: string, _theme: string, _diagnostics: unknown, live: () => boolean) => {
      seen = live;
      return new Promise<never>((_resolve, reject) => { release = () => reject(new Error("stopped")); });
    });
    const { made } = tools({ capture: capture as never, deadlineMs: 30 });
    const result = await made.call("html_preview", { html: "<p>x</p>" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/longer than 20 s/);
    // The work goes on until its next live() check: that check now says stop.
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
    expect(seen!()).toBe(false);
    release();
  });

  it("takes one running and one waiting capture from outside; a third is told Botling is busy", async () => {
    const pending: Array<() => void> = [];
    let held = true;
    const capture = vi.fn(() => new Promise<{ contentHeight: number; screenshotHeight: number; png: Buffer }>((resolve) => {
      const done = () => resolve({ contentHeight: 1, screenshotHeight: 1, png });
      if (held) pending.push(done); else done();
    }));
    const { made } = tools({ capture: capture as never });
    const first = made.call("html_preview", { html: "<p>1</p>" });
    const second = made.call("html_preview", { html: "<p>2</p>" });
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(2));
    const third = await made.call("html_preview", { html: "<p>3</p>" });
    expect(textOf(third)).toMatch(/busy/);
    held = false;
    for (const done of pending) done();
    expect((await first).isError).toBeUndefined();
    expect((await second).isError).toBeUndefined();
    expect((await made.call("html_preview", { html: "<p>4</p>" })).isError).toBeUndefined();
  });
});
