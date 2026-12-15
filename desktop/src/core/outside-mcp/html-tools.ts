// html_preview and html_render for apps outside Botling (server.ts). The same offline document (`renderDocument`) and the
// same sandboxed Chromium capture (`captureHtmlPreview`, one render at a time, network blocked) as the chat's tools; only
// the delivery differs: preview answers with the PNG, render also writes <name>.html and <name>.png to the output folder
// chosen in Settings and answers with both absolute paths (text) and the PNG (an image block: whether the Gemini app
// shows MCP images to the model is not documented, so the paths always come too).
// Limits (what the chat's tools do, plus):
//   - name: /^[A-Za-z0-9_-]{1,64}$/ (L-006); the caller never picks a folder or an extension.
//   - file: read only inside the readable folder from Settings (default: the output folder), through html-file.ts's checks
//     (canonical path, no symlinked file, no dot folders, O_NOFOLLOW, same dev:ino); anything else is refused.
//   - at most one capture running and one waiting from outside; each call stops at 20 s (Gemini gives up at about 25 s).
import { z } from "zod";
import { HTML_FILE_PATH_LIMIT, HTML_INPUT_LIMIT, HTML_PREVIEW_WIDTH } from "../../contract/html-render";
import type { PreviewCapture, PreviewDiagnostics, PreviewTheme } from "../app-tools/html-preview-browser";
import type { McpTool, McpToolResult, OutsideTools } from "./server";
import { writeFileStaged } from "./install";

export const OUTSIDE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const OUTSIDE_DEADLINE_MS = 20_000;
/** Captures from outside at once (one running, one waiting); more are told Botling is busy. */
export const OUTSIDE_IN_FLIGHT = 2;

type Capture = (html: string, theme: PreviewTheme, diagnostics: PreviewDiagnostics, live: () => boolean) => Promise<PreviewCapture>;

export type HtmlToolsOptions = {
  /** The canonical output folder now (made if missing); throws when it cannot be used. */
  outputDir: () => string;
  /** The canonical folder `file` may be read from now; throws when it cannot be used. */
  readRoot: () => string;
  /** Whether the connection is still the one this call came in on (on in Settings, same run). */
  live: () => boolean;
  bundledSkillsRoot?: string;
  capture?: Capture;
  deadlineMs?: number;
};

const Theme = z.enum(["light", "dark"]);
const source = {
  html: z.string().min(1).max(HTML_INPUT_LIMIT).optional(),
  file: z.string().min(1).max(HTML_FILE_PATH_LIMIT).optional(),
  theme: Theme.optional(),
};
const oneSource = ({ html, file }: { html?: string; file?: string }) => (html === undefined) !== (file === undefined);
export const OutsidePreviewArgs = z.strictObject(source).refine(oneSource, "Give exactly one of html or file.");
export const OutsideRenderArgs = z.strictObject({ ...source, name: z.string().regex(OUTSIDE_NAME) }).refine(oneSource, "Give exactly one of html or file.");

const schemaSource = {
  html: { type: "string", description: `Self-contained HTML or SVG (inline CSS and JS, images as data: URLs), at most ${HTML_INPUT_LIMIT / 1024} KiB. `
    + "No network: external URLs, fonts and scripts are blocked." },
  file: { type: "string", description: "Instead of html: absolute path of an .html, .htm or .svg file inside the readable folder set in Botling "
    + "(Settings > Engine setup > Gemini app). Relative images, CSS and JS beside it are inlined." },
  theme: { type: "string", enum: ["light", "dark"], description: "Color scheme of the screenshot (prefers-color-scheme). Default: light." },
};

export const OUTSIDE_HTML_TOOLS: McpTool[] = [
  {
    name: "html_preview",
    description: `Render offline HTML or SVG in a sandboxed browser ${HTML_PREVIEW_WIDTH}px wide and return a PNG screenshot plus `
      + "measurements (contentHeight) and diagnostics (console errors, page errors, blocked requests, overflow warnings). "
      + "Writes no files. Use it to check a chart or page before html_render.",
    inputSchema: { type: "object", properties: schemaSource, additionalProperties: false },
  },
  {
    name: "html_render",
    description: "Render offline HTML or SVG like html_preview, then save it as <name>.html (one self-contained offline file) and "
      + "<name>.png in Botling's output folder. Returns both absolute file paths and the PNG. The same name again replaces that pair.",
    inputSchema: {
      type: "object",
      properties: { ...schemaSource, name: { type: "string", pattern: OUTSIDE_NAME.source, description: "File name without extension: letters, digits, _ and -, at most 64." } },
      required: ["name"],
      additionalProperties: false,
    },
  },
];

const text = (value: string) => ({ type: "text" as const, text: value });
const failure = (message: string): McpToolResult => ({ isError: true, content: [text(message)] });
const deadline = new Error(`The render took longer than ${OUTSIDE_DEADLINE_MS / 1000} s. Try smaller HTML, or call again once Botling is less busy.`);

/** The first problem with the arguments, as one short line (never the caller's text verbatim). */
function argsError(error: z.ZodError): string {
  const unknown = error.issues.flatMap((issue) => (issue.code === "unrecognized_keys" ? issue.keys : []));
  if (unknown.length) {
    const names = unknown.slice(0, 5).map((key) => JSON.stringify(key.slice(0, 40))).join(", ");
    return `Unknown argument(s): ${names}. Takes html or file, and theme (html_render also name).`;
  }
  const issue = error.issues[0];
  if (issue?.path[0] === "name") return "name must be 1-64 letters, digits, _ or - (no folders, no extension).";
  if (issue?.path[0] === "theme") return "theme must be light or dark.";
  if (issue?.path[0] === "html") return `html must be a non-empty string of at most ${HTML_INPUT_LIMIT / 1024} KiB.`;
  return "Give exactly one of html (inline HTML) or file (absolute path).";
}

export class OutsideHtmlTools implements OutsideTools {
  private inFlight = 0;
  constructor(private readonly options: HtmlToolsOptions) {}

  list(): McpTool[] { return OUTSIDE_HTML_TOOLS; }

  async call(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    if (name !== "html_preview" && name !== "html_render") return failure("Unknown tool. Botling offers html_preview and html_render.");
    const parsed = (name === "html_render" ? OutsideRenderArgs : OutsidePreviewArgs).safeParse(args);
    if (!parsed.success) return failure(argsError(parsed.error));
    if (!this.options.live()) return failure("Botling's Gemini app connection is off.");
    if (this.inFlight >= OUTSIDE_IN_FLIGHT) return failure("Botling is busy with another render. Call again in a few seconds.");
    this.inFlight++;
    let expired = false;
    const live = () => !expired && this.options.live();
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { expired = true; reject(deadline); }, this.options.deadlineMs ?? OUTSIDE_DEADLINE_MS);
    });
    // The slot is held until the work itself ends (past the deadline it stops at its next live() check), not the answer.
    const work = this.run(name, parsed.data as z.infer<typeof OutsideRenderArgs>, live);
    void work.then(() => { this.inFlight--; }, () => { this.inFlight--; });
    try {
      return await Promise.race([work, limit]);
    } catch (error) {
      return failure((error as Error).message || "The render failed.");
    } finally {
      clearTimeout(timer);
    }
  }

  private async run(name: "html_preview" | "html_render", args: { html?: string; file?: string; theme?: "light" | "dark"; name?: string }, live: () => boolean): Promise<McpToolResult> {
    const { renderDocument } = await import("../app-tools/html-render");
    const diagnostics: PreviewDiagnostics = { console: [], pageErrors: [], blockedRequests: 0 };
    let workspace: { project: string; artifacts: string } | undefined;
    if (args.file !== undefined) {
      let root: string;
      try { root = this.options.readRoot(); } catch { throw new Error("The readable folder set in Botling is unavailable, so file cannot be read. Pass html instead."); }
      workspace = { project: root, artifacts: root };
    }
    const document = renderDocument({ ...(args.html !== undefined ? { html: args.html } : { file: args.file! }) }, workspace,
      { bundledSkillsRoot: this.options.bundledSkillsRoot, warnings: diagnostics.console });
    const capture = this.options.capture ?? (await import("../app-tools/html-preview-browser")).captureHtmlPreview;
    const shot = await capture(document, args.theme ?? "light", diagnostics, live);
    if (!live()) throw new Error("Botling's Gemini app connection was turned off during the render. Nothing was saved.");
    const metadata = {
      width: HTML_PREVIEW_WIDTH, contentHeight: shot.contentHeight, screenshotHeight: shot.screenshotHeight,
      ...(shot.states?.length ? { states: shot.states } : {}), ...(shot.sheet ? { sheet: shot.sheet } : {}),
      console: diagnostics.console, pageErrors: diagnostics.pageErrors, blockedRequests: diagnostics.blockedRequests,
    };
    const image = { type: "image" as const, data: shot.png.toString("base64"), mimeType: "image/png" as const };
    if (name === "html_preview") return { content: [text(JSON.stringify(metadata)), image] };
    // The folder is resolved again here, after the capture's awaits, and checked again right before each rename (CS-02).
    let dir: string;
    try { dir = this.options.outputDir(); } catch { throw new Error("The output folder set in Botling is unavailable. Nothing was saved."); }
    const still = () => { if (!live()) throw new Error("Botling's Gemini app connection was turned off. Nothing more was saved."); };
    const htmlPath = writeFileStaged(dir, `${args.name}.html`, document, 0o644, still);
    const pngPath = writeFileStaged(dir, `${args.name}.png`, shot.png, 0o644, still);
    return { content: [text(JSON.stringify({ html: htmlPath, png: pngPath, ...metadata })), image] };
  }
}
