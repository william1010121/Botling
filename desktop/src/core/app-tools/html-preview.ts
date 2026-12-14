import { HTML_PREVIEW_WIDTH } from "../../contract/html-render";
import type { HtmlWorkspace } from "./html-file";
import { HtmlPreviewArgs, renderDocument } from "./html-render";
import type { PreviewCapture, PreviewDiagnostics, PreviewTheme } from "./html-preview-browser";

export class HtmlPreviewOutput {
  readonly metadata: PreviewDiagnostics & Required<Omit<PreviewCapture, "png">> & { width: number };

  constructor(capture: PreviewCapture, diagnostics: PreviewDiagnostics) {
    const { png, states = [], contentHeight, screenshotHeight } = capture;
    this.metadata = { ...diagnostics, width: HTML_PREVIEW_WIDTH, contentHeight, screenshotHeight, states };
    this.png = png;
  }

  readonly png: Buffer;

  // Text-only transports get the measurements and diagnostics, never base64 in a text result.
  toJSON() { return this.metadata; }
}

export async function previewChatHtml(input: unknown, theme: PreviewTheme, live: () => boolean,
  workspace?: HtmlWorkspace, bundledSkillsRoot?: string): Promise<HtmlPreviewOutput> {
  const parsed = HtmlPreviewArgs.safeParse(input);
  if (!parsed.success) throw new Error("html_preview requires exactly one of html (inline HTML) or file (absolute local path).");
  const diagnostics: PreviewDiagnostics = { console: [], pageErrors: [], blockedRequests: 0 };
  const html = renderDocument(parsed.data, workspace, { bundledSkillsRoot, warnings: diagnostics.console });
  const { captureHtmlPreview } = await import("./html-preview-browser");
  const result = await captureHtmlPreview(html, theme, diagnostics, live);
  if (!live()) throw new Error("Preview scope expired.");
  return new HtmlPreviewOutput(result, diagnostics);
}
