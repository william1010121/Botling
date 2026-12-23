import { HTML_PREVIEW_WIDTH } from "../../contract/html-render";
import type { HtmlWorkspace } from "./html-file";
import type { PreviewCapture, PreviewDiagnostics, PreviewTheme } from "./html-preview-browser";
import type { PreviewState } from "./html-preview-tabs";

export class HtmlPreviewOutput {
  // `preview` is the code html_render takes for this document (the chat bot's own turn only, html-drafts.ts).
  readonly metadata: PreviewDiagnostics & Omit<PreviewCapture, "png" | "states"> & { width: number; states: PreviewState[]; preview?: string };

  // width, contentHeight and screenshotHeight are CSS px of the preview frame; a tab sheet's own pixel size is in `sheet`.
  // `document` is what was drawn, for the chat's draft card; it never reaches the model (`toJSON`).
  constructor(capture: PreviewCapture, diagnostics: PreviewDiagnostics, readonly document = "") {
    const { png, states = [], contentHeight, screenshotHeight, sheet } = capture;
    this.metadata = { ...diagnostics, width: HTML_PREVIEW_WIDTH, contentHeight, screenshotHeight, states, ...(sheet ? { sheet } : {}) };
    this.png = png;
  }

  readonly png: Buffer;

  // Text-only transports get the measurements and diagnostics, never base64 in a text result.
  toJSON() { return this.metadata; }
}

export async function previewChatHtml(input: unknown, theme: PreviewTheme, live: () => boolean,
  workspace?: HtmlWorkspace): Promise<HtmlPreviewOutput> {
  // Loaded on first use, not at import: agent heads import this file on botlingd's startup path, and html-render.ts loads
  // parse5 and KaTeX (startup-budget.test.ts). Nothing is checked before this await.
  const { HtmlPreviewArgs, htmlArgsError, renderDocument } = await import("./html-render");
  const parsed = HtmlPreviewArgs.safeParse(input);
  if (!parsed.success) throw new Error(htmlArgsError(parsed.error,
    "html_preview takes only html (inline HTML) or file (absolute local path), exactly one, and data ([{file, name}]).",
    "html_preview requires exactly one of html (inline HTML) or file (absolute local path)."));
  const diagnostics: PreviewDiagnostics = { console: [], pageErrors: [], blockedRequests: 0 };
  const html = renderDocument(parsed.data, workspace, { warnings: diagnostics.console });
  const { captureHtmlPreview } = await import("./html-preview-browser");
  const { dataFiles, dataPath } = await import("./html-data");
  const files = parsed.data.data && dataFiles(parsed.data.data).map(({ name, file }) => ({ name, path: dataPath(file) }));
  const result = await (files ? captureHtmlPreview(html, theme, diagnostics, live, undefined, files) : captureHtmlPreview(html, theme, diagnostics, live));
  if (!live()) throw new Error("Preview scope expired.");
  return new HtmlPreviewOutput(result, diagnostics, html);
}
