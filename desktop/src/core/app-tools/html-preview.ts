import { HTML_PREVIEW_WIDTH } from "../../contract/html-render";
import { HtmlPreviewArgs, renderDocument } from "./html-render";
import type { PreviewCapture, PreviewDiagnostics, PreviewTheme } from "./html-preview-browser";

export class HtmlPreviewOutput {
  readonly metadata: PreviewDiagnostics & { width: number; contentHeight: number; screenshotHeight: number };

  constructor(capture: PreviewCapture, diagnostics: PreviewDiagnostics) {
    this.metadata = {
      ...diagnostics, width: HTML_PREVIEW_WIDTH, contentHeight: capture.contentHeight, screenshotHeight: capture.screenshotHeight,
    };
    this.png = capture.png;
  }

  readonly png: Buffer;

  // Text-only transports get the measurements and diagnostics, never base64 in a text result.
  toJSON() { return this.metadata; }
}

export async function previewChatHtml(input: unknown, theme: PreviewTheme, live: () => boolean): Promise<HtmlPreviewOutput> {
  const parsed = HtmlPreviewArgs.safeParse(input);
  if (!parsed.success) throw new Error("html_preview requires an inline HTML document.");
  const html = renderDocument(parsed.data.html);
  const { captureHtmlPreview } = await import("./html-preview-browser");
  const diagnostics: PreviewDiagnostics = { console: [], pageErrors: [], blockedRequests: 0 };
  const result = await captureHtmlPreview(html, theme, diagnostics, live);
  if (!live()) throw new Error("Preview scope expired.");
  return new HtmlPreviewOutput(result, diagnostics);
}
