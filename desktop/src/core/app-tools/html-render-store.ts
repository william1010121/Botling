// The stored side of coordinator HTML attachments (html-render.ts): one sidecar file per attachment beside the bot's chat log.
// Kept apart from html-render.ts so botlingd's startup path (commands.ts, bad-chart.ts) can read a stored attachment without
// loading parse5 and KaTeX; rendering a new attachment loads html-render.ts on first use (startup-budget.test.ts).
import { createHash } from "node:crypto";
import { constants, copyFileSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { CHAT_HTML_DOCUMENT_LIMIT, HTML_PART_BYTES, HTML_RENDER_ID, offlineDocument, type HtmlSplit } from "../../contract/html-render";
import { stateFile } from "../state-file";
import { dataError, dataFiles, dataPath, HtmlDataFile, type HtmlData } from "./html-data";
import { replaceFile } from "../durable/atomic";

// Not strict: a sidecar written by a later app may hold more, and is still read.
const StoredDocument = z.object({ messageId: z.string(), html: z.string(), data: z.array(HtmlDataFile).optional() }).nullable();

export function renderFile(directory: string, id: string) {
  if (!HTML_RENDER_ID.test(id) || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("HTML render storage is unavailable.");
  }
  return stateFile({
    path: join(directory, `html-render-${id}.json`), dataDir: directory, schema: StoredDocument,
    // JSON spells a control character in six bytes; the data list is paths and names.
    maxBytes: 256 * 1024 + 6 * CHAT_HTML_DOCUMENT_LIMIT, fallback: () => null, onCorrupt: "fallback",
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

/** Where an attachment keeps its copies of data files: beside its sidecar, so they go when the bot's chat does. */
const copyFolder = (directory: string, id: string) => join(directory, `html-render-${id}.data`);

/** Removes an attachment that no reply line will name: its sidecar and its copies. */
export function removeHtmlRender(directory: string, id: string): void {
  rmSync(copyFolder(directory, id), { recursive: true, force: true });
  rmSync(join(directory, `html-render-${id}.json`), { force: true });
}

/** A copy left to make once the attachment is written; a failure removes the attachment's files and throws. */
export type PendingCopy = () => Promise<void>;

/**
 * Writes an attachment: the copies it asked for, then the sidecar. A copy is a clone where the volume can (instant, almost no
 * space). Where it cannot, a whole copy is left in `copying` for the caller to await, so botlingd is not blocked by it;
 * without `copying` it is made here.
 */
export function writeHtmlRender(directory: string, id: string, saved: { messageId: string; html: string; data?: HtmlDataFile[] },
  copying?: PendingCopy[]): void {
  const file = renderFile(directory, id);
  const folder = copyFolder(directory, id);
  rmSync(folder, { recursive: true, force: true });
  const later: PendingCopy[] = [];
  try {
    for (const [index, { name, file: source, copy }] of (saved.data ?? []).entries()) {
      if (!copy) continue;
      try {
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        const from = dataPath(source), to = join(folder, String(index));
        try { copyFileSync(from, to, constants.COPYFILE_FICLONE_FORCE); }
        catch (error) {
          if (!copying) copyFileSync(from, to);
          // Under another name until whole, so a card never reads half a copy.
          else later.push(() => copyFile(from, `${to}.part`).then(() => replaceFile(`${to}.part`, to))
            .catch((failed: unknown) => { removeHtmlRender(directory, id); throw dataError(index, name, failed); }));
        }
      } catch (error) { throw dataError(index, name, error); }
    }
    file.write(saved);
    copying?.push(...later);
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

/** The file a shown attachment reads as data file `name` now: its copy, else the original, checked again. Null when it cannot. */
export function htmlDataPath(directory: string, messageId: string, id: string, name: string): string | null {
  if (!HTML_RENDER_ID.test(id)) return null;
  try {
    const saved = renderFile(directory, id).read();
    if (saved?.messageId !== messageId) return null;
    const index = saved.data?.findIndex(each => each.name === name) ?? -1;
    const found = saved.data?.[index];
    return found ? dataPath(found.copy ? join(copyFolder(directory, id), String(index)) : found.file) : null;
  } catch { return null; }
}

/** The same for a draft card, which has no copy yet. */
export function htmlDraftDataPath(data: HtmlData, name: string): string | null {
  try {
    const found = dataFiles(data).find(each => each.name === name);
    return found ? dataPath(found.file) : null;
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
