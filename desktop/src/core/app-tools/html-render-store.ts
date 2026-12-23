// The stored side of coordinator HTML attachments (html-render.ts): one sidecar file per attachment beside the bot's chat log.
// Kept apart from html-render.ts so botlingd's startup path (commands.ts, bad-chart.ts) can read a stored attachment without
// loading parse5 and KaTeX; rendering a new attachment loads html-render.ts on first use (startup-budget.test.ts).
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CHAT_HTML_DOCUMENT_LIMIT, HTML_PART_BYTES, HTML_RENDER_ID, offlineDocument, type HtmlSplit } from "../../contract/html-render";
import { stateFile } from "../state-file";

const StoredDocument = z.strictObject({ messageId: z.string(), html: z.string() }).nullable();

export function renderFile(directory: string, id: string) {
  if (!HTML_RENDER_ID.test(id) || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("HTML render storage is unavailable.");
  }
  return stateFile({
    path: join(directory, `html-render-${id}.json`), dataDir: directory, schema: StoredDocument,
    // JSON spells a control character in six bytes.
    maxBytes: 256 + 6 * CHAT_HTML_DOCUMENT_LIMIT, fallback: () => null, onCorrupt: "fallback",
  });
}

export function readHtmlRender(directory: string, messageId: string, id: string): string | null {
  if (!HTML_RENDER_ID.test(id)) return null;
  try {
    const saved = renderFile(directory, id).read();
    if (saved?.messageId !== messageId) return null;
    const bytes = Buffer.from(saved.html, "utf8");
    return bytes.length <= CHAT_HTML_DOCUMENT_LIMIT && offlineDocument(bytes) !== null ? bytes.toString("base64") : null;
  } catch { return null; }
}

/**
 * `chat.htmlRender`'s answer for a stored or draft document (base64). One that fits a frame is given whole. A longer one
 * is described (`html: null`) until a `part` is named, so a reader that does not know of parts shows no half document.
 */
export function htmlRenderAnswer(html: string | null, part?: number): { html: string | null; split?: HtmlSplit } {
  const bytes = html === null ? null : Buffer.from(html, "base64");
  if (!bytes || bytes.length <= HTML_PART_BYTES) return { html: part === undefined ? html : null };
  const split = { parts: Math.ceil(bytes.length / HTML_PART_BYTES), bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const piece = part === undefined || part >= split.parts ? null
    : bytes.subarray(part * HTML_PART_BYTES, (part + 1) * HTML_PART_BYTES).toString("base64");
  return { html: piece, split };
}
