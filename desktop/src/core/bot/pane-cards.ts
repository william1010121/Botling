// The cards the ticket-mode pane pins under a run or on a ticket: an html_render attachment of this bot's chat, shown by the
// pane itself. Only which attachment it is and which files it reads is kept here; the page reads the document and the data
// as the chat's own card does (`chat.htmlRender`, `chat.htmlData`). Nothing of this goes into the ticket view, which
// server.db keeps and older builds read strictly.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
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

/** Changes whenever one of the files does. */
export function filesRevision(files: readonly string[]): string {
  return createHash("sha1").update(files.map(file => {
    try { const { mtimeMs, size, ino } = statSync(file); return `${mtimeMs}:${size}:${ino}`; }
    catch { return ""; }
  }).join()).digest("hex").slice(0, 16);
}

export const paneCard = (key: string, card: PinnedCard): PaneCard =>
  ({ key, messageId: card.messageId, renderId: card.renderId, rev: filesRevision(card.files) });
