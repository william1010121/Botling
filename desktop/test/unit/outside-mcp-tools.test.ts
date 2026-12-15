// html_preview / html_render for the Gemini app connection (core/outside-mcp/html-tools.ts): each tool's result shape
// (image block; render's two paths), the name rule, and the per-call deadline. The capture is a fake.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OutsideHtmlTools, type HtmlToolsOptions } from "../../src/core/outside-mcp/html-tools";
import type { McpToolResult } from "../../src/core/outside-mcp/server";

let out: string;
beforeEach(() => { out = mkdtempSync(join(tmpdir(), "outside-tools-")); });
afterEach(() => rmSync(out, { recursive: true, force: true }));

const png = Buffer.from("\x89PNG fixture");
function tools(options: Partial<HtmlToolsOptions> = {}) {
  const capture = vi.fn(async (_html: string, _theme: string, _diagnostics: unknown, _live: () => boolean) => ({ contentHeight: 321, screenshotHeight: 321, png }));
  return { made: new OutsideHtmlTools({ outputDir: () => out, capture, ...options }), capture };
}
const textOf = (result: McpToolResult) => (result.content[0] as { text: string }).text;
const image = { type: "image", mimeType: "image/png", data: png.toString("base64") };

it("html_preview answers with the measurements and the PNG as an image block, and writes nothing", async () => {
  const { made, capture } = tools();
  const result = await made.call("html_preview", { html: "<p>Chart</p>", theme: "dark" });
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(textOf(result))).toMatchObject({ width: 728, contentHeight: 321, console: [], pageErrors: [], blockedRequests: 0 });
  expect(result.content[1]).toEqual(image);
  expect(capture).toHaveBeenCalledWith(expect.stringContaining("<p>Chart</p>"), "dark", expect.anything(), expect.any(Function));
  expect(readdirSync(out)).toEqual([]);
});

it("html_render saves <name>.html and <name>.png and answers with both paths and the image", async () => {
  const { made } = tools();
  const result = await made.call("html_render", { html: "<p>Sales</p>", name: "sales-2026_q4" });
  expect(result.isError).toBeUndefined();
  const answer = JSON.parse(textOf(result)) as { html: string; png: string };
  expect(answer).toMatchObject({ html: join(out, "sales-2026_q4.html"), png: join(out, "sales-2026_q4.png"), width: 728 });
  expect(readFileSync(answer.html, "utf8")).toContain("<p>Sales</p>");
  expect(readFileSync(answer.png)).toEqual(png);
  expect(result.content[1]).toEqual(image);
});

it("refuses a name that is not 1-64 letters, digits, _ or - before rendering", async () => {
  const { made, capture } = tools();
  for (const name of ["", "../x", "a/b", "x.html", ".hidden", "a b", "é", "a".repeat(65)]) {
    const result = await made.call("html_render", { html: "<p>x</p>", name });
    expect(result.isError, name).toBe(true);
    expect(textOf(result)).toMatch(/name must be/);
  }
  expect(capture).not.toHaveBeenCalled();
  expect(readdirSync(out)).toEqual([]);
});

it("answers with a clear error once a call passes its deadline", async () => {
  const capture = vi.fn(() => new Promise<never>(() => undefined));
  const { made } = tools({ capture: capture as never, deadlineMs: 30 });
  const result = await made.call("html_preview", { html: "<p>x</p>" });
  expect(result.isError).toBe(true);
  expect(textOf(result)).toMatch(/longer than/);
});
