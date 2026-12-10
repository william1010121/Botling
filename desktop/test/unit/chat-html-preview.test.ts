import { expect, it, vi } from "vitest";
import { HTML_INPUT_LIMIT } from "../../src/contract/html-render";
import { captureHtmlPreview } from "../../src/core/app-tools/html-preview-browser";
import { previewChatHtml } from "../../src/core/app-tools/html-preview";

vi.mock("../../src/core/app-tools/html-preview-browser", () => ({ captureHtmlPreview: vi.fn() }));

it("prepares the same offline chart document and returns height, diagnostics and PNG", async () => {
  const png = Buffer.from("PNG fixture");
  vi.mocked(captureHtmlPreview).mockImplementation(async (_html, _theme, diagnostics) => {
    diagnostics.console.push("warning: labels overflow");
    return { contentHeight: 382, screenshotHeight: 382, png };
  });
  const live = () => true;
  const result = await previewChatHtml({ html: '<link href="https://example.com/"><p>Chart</p>' }, "light", live);
  expect(captureHtmlPreview).toHaveBeenLastCalledWith(expect.stringContaining("default-src 'none'"), "light", expect.anything(), live);
  const document = vi.mocked(captureHtmlPreview).mock.lastCall?.[0];
  expect(document).toContain("--fg:");
  expect(document).toContain("<p>Chart</p>");
  expect(document).not.toContain("example.com");
  expect(result.metadata).toMatchObject({ width: 728, contentHeight: 382, console: ["warning: labels overflow"] });
  expect(result.png).toBe(png);
  expect(JSON.parse(JSON.stringify(result))).toEqual(result.metadata);
});

it("refuses malformed and over-budget input before opening the browser", async () => {
  vi.mocked(captureHtmlPreview).mockClear();
  await expect(previewChatHtml({ html: "<p>x</p>", path: "/tmp/x" }, "dark", () => true)).rejects.toThrow(/inline HTML/);
  await expect(previewChatHtml({ html: "字".repeat(HTML_INPUT_LIMIT) }, "dark", () => true)).rejects.toThrow(/48 KiB/);
  await expect(previewChatHtml({ html: "<meta http-equiv='Content-Security-Policy' content=\"default-src https:\">" }, "dark", () => true)).rejects.toThrow(/CSP/);
  expect(captureHtmlPreview).not.toHaveBeenCalled();
});

it("discards a completed preview when its originating reply has ended", async () => {
  let live = true;
  vi.mocked(captureHtmlPreview).mockImplementationOnce(async () => {
    live = false;
    return { contentHeight: 90, screenshotHeight: 90, png: Buffer.alloc(1) };
  });
  await expect(previewChatHtml({ html: "<p>x</p>" }, "dark", () => live)).rejects.toThrow(/scope expired/);
});
