// html_preview and html_render for apps outside Botling (server.ts). The same offline document (`renderDocument`) and the
// same sandboxed Chromium capture (`captureHtmlPreview`) as the chat's tools; only the delivery differs: preview answers
// with the PNG, render also writes <name>.html and <name>.png to the output folder chosen in Settings and answers with
// both absolute paths (text) and the PNG (an image block). Input is inline html only. `name` is
// /^[A-Za-z0-9_-]{1,64}$/, so the caller never picks a folder or an extension. Each call stops at 20 s (Gemini gives up
// at about 25 s) with an error that says so.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { HTML_INPUT_LIMIT, HTML_PREVIEW_WIDTH } from "../../contract/html-render";
import type { PreviewCapture, PreviewDiagnostics, PreviewTheme } from "../app-tools/html-preview-browser";
import type { McpTool, McpToolResult, OutsideTools } from "./server";

export const OUTSIDE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const OUTSIDE_DEADLINE_MS = 20_000;

type Capture = (html: string, theme: PreviewTheme, diagnostics: PreviewDiagnostics, live: () => boolean) => Promise<PreviewCapture>;

export type HtmlToolsOptions = {
  /** The output folder now (made if missing); throws when it cannot be used. */
  outputDir: () => string;
  bundledSkillsRoot?: string;
  capture?: Capture;
  deadlineMs?: number;
};

const Theme = z.enum(["light", "dark"]);
export const OutsidePreviewArgs = z.object({ html: z.string().min(1).max(HTML_INPUT_LIMIT), theme: Theme.optional() });
export const OutsideRenderArgs = OutsidePreviewArgs.extend({ name: z.string().regex(OUTSIDE_NAME) });

const schemaSource = {
  html: { type: "string", description: `Self-contained HTML or SVG (inline CSS and JS, images as data: URLs), at most ${HTML_INPUT_LIMIT / 1024} KiB. `
    + "No network: external URLs, fonts and scripts are blocked." },
  theme: { type: "string", enum: ["light", "dark"], description: "Color scheme of the screenshot (prefers-color-scheme). Default: light." },
};

export const OUTSIDE_HTML_TOOLS: McpTool[] = [
  {
    name: "html_preview",
    description: `Render offline HTML or SVG in a sandboxed browser ${HTML_PREVIEW_WIDTH}px wide and return a PNG screenshot plus `
      + "measurements (contentHeight) and diagnostics (console errors, page errors, blocked requests). "
      + "Writes no files. Use it to check a chart or page before html_render.",
    inputSchema: { type: "object", properties: schemaSource, required: ["html"] },
  },
  {
    name: "html_render",
    description: "Render offline HTML or SVG like html_preview, then save it as <name>.html (one self-contained offline file) and "
      + "<name>.png in Botling's output folder. Returns both absolute file paths and the PNG. The same name again replaces that pair.",
    inputSchema: {
      type: "object",
      properties: { ...schemaSource, name: { type: "string", pattern: OUTSIDE_NAME.source, description: "File name without extension: letters, digits, _ and -, at most 64." } },
      required: ["html", "name"],
    },
  },
];

const text = (value: string) => ({ type: "text" as const, text: value });
const failure = (message: string): McpToolResult => ({ isError: true, content: [text(message)] });

/** The first problem with the arguments, as one short line. */
function argsError(error: z.ZodError): string {
  const field = error.issues[0]?.path[0];
  if (field === "name") return "name must be 1-64 letters, digits, _ or - (no folders, no extension).";
  if (field === "theme") return "theme must be light or dark.";
  return `html must be a non-empty string of at most ${HTML_INPUT_LIMIT / 1024} KiB.`;
}

export class OutsideHtmlTools implements OutsideTools {
  constructor(private readonly options: HtmlToolsOptions) {}

  list(): McpTool[] { return OUTSIDE_HTML_TOOLS; }

  async call(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    if (name !== "html_preview" && name !== "html_render") return failure("Unknown tool. Botling offers html_preview and html_render.");
    const parsed = (name === "html_render" ? OutsideRenderArgs : OutsidePreviewArgs).safeParse(args);
    if (!parsed.success) return failure(argsError(parsed.error));
    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    const ms = this.options.deadlineMs ?? OUTSIDE_DEADLINE_MS;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { expired = true; reject(new Error(`The render took longer than ${ms / 1000} s. Try smaller HTML, or call again.`)); }, ms);
    });
    try {
      return await Promise.race([this.run(name, parsed.data as z.infer<typeof OutsideRenderArgs>, () => !expired), limit]);
    } catch (error) {
      return failure((error as Error).message || "The render failed.");
    } finally {
      clearTimeout(timer);
    }
  }

  private async run(name: "html_preview" | "html_render", args: z.infer<typeof OutsideRenderArgs>, live: () => boolean): Promise<McpToolResult> {
    const { renderDocument } = await import("../app-tools/html-render");
    const diagnostics: PreviewDiagnostics = { console: [], pageErrors: [], blockedRequests: 0 };
    const document = renderDocument({ html: args.html }, undefined, { bundledSkillsRoot: this.options.bundledSkillsRoot, warnings: diagnostics.console });
    const capture = this.options.capture ?? (await import("../app-tools/html-preview-browser")).captureHtmlPreview;
    // `live` lets a capture still waiting in the shared queue skip its work once this call has timed out.
    const shot = await capture(document, args.theme ?? "light", diagnostics, live);
    const metadata = {
      width: HTML_PREVIEW_WIDTH, contentHeight: shot.contentHeight, screenshotHeight: shot.screenshotHeight,
      console: diagnostics.console, pageErrors: diagnostics.pageErrors, blockedRequests: diagnostics.blockedRequests,
    };
    const image = { type: "image" as const, data: shot.png.toString("base64"), mimeType: "image/png" as const };
    if (name === "html_preview") return { content: [text(JSON.stringify(metadata)), image] };
    const dir = this.options.outputDir();
    const htmlPath = join(dir, `${args.name}.html`);
    const pngPath = join(dir, `${args.name}.png`);
    writeFileSync(htmlPath, document);
    writeFileSync(pngPath, shot.png);
    return { content: [text(JSON.stringify({ html: htmlPath, png: pngPath, ...metadata })), image] };
  }
}
