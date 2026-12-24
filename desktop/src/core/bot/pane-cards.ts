// The cards the ticket-mode pane pins under a run or on a ticket: an html_render attachment of this bot's chat, shown by the
// pane itself. Only which attachment it is and which files it reads is kept here; the page reads the document and the data
// as the chat's own card does (`chat.htmlRender`, `chat.htmlData`). Nothing of this goes into the ticket view, which
// server.db keeps and older builds read strictly.
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { z } from "zod";
import { HTML_RENDER_ID } from "../../contract/html-render";
import type { PaneCard } from "../../contract/tickets";
import { renderFile } from "../app-tools/html-render-store";

/** `files`: the data files the card reads anew at each read (a `copy` never changes). */
export const PinnedCard = z.object({ renderId: z.string(), messageId: z.string(), files: z.array(z.string()) });
export type PinnedCard = z.infer<typeof PinnedCard>;

/** The attachment html_render returned `id` for, in the chat kept in `directory`. */
export function attachedCard(directory: string, id: unknown): PinnedCard {
  const renderId = String(id);
  let saved;
  try { saved = HTML_RENDER_ID.test(renderId) ? renderFile(directory, renderId).read() : null; }
  catch { saved = null; }
  if (!saved) throw new Error("card is the id html_render returned: there is no such chart in this chat. Attach it with html_render first.");
  return { renderId, messageId: saved.messageId, files: (saved.data ?? []).filter(each => !each.copy).map(each => each.file) };
}

/** Read whole up to here; a larger file is told apart by its size and its two ends. */
const WHOLE = 1_000_000;
const END = 64 * 1024;
/** What a file held when it last looked like `stat`, so an unchanged one is not read again. */
const read = new Map<string, { stat: string; hash: string }>();

function held(file: string, size: number): string {
  const hash = createHash("sha1");
  if (size <= WHOLE) return hash.update(readFileSync(file)).digest("hex");
  const end = Buffer.alloc(END), handle = openSync(file, "r");
  try {
    for (const at of [0, size - END]) hash.update(end.subarray(0, readSync(handle, end, 0, END, at)));
  } finally { closeSync(handle); }
  return `${size}:${hash.digest("hex")}`;
}

/**
 * Changes when what one of the files holds does, not when it is only written again. A large file (over 1 MB) is judged by its
 * size and ends; `reread` adds its write time, for the card, which must not miss a change in the middle.
 */
export function filesRevision(files: readonly string[], reread = false): string {
  return createHash("sha1").update(files.map(file => {
    try {
      const found = statSync(file);
      // A pipe would hold the read for ever.
      if (!found.isFile()) return "";
      const stat = `${found.mtimeMs}:${found.size}:${found.ino}`;
      let kept = read.get(file);
      if (kept?.stat !== stat) {
        if (read.size >= 200) read.clear();
        read.set(file, kept = { stat, hash: held(file, found.size) });
      }
      return reread && found.size > WHOLE ? `${kept.hash}:${found.mtimeMs}` : kept.hash;
    } catch { return ""; }
  }).join()).digest("hex").slice(0, 16);
}

export const paneCard = (key: string, card: PinnedCard): PaneCard =>
  ({ key, messageId: card.messageId, renderId: card.renderId, rev: filesRevision(card.files, true) });
