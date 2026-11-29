// `snap` and `history` for bot log streams (protocol v1 §8.4): both read the read models in one read transaction, so
// a snap is exactly the state at its `seq` (WAL snapshot isolation, §7.2).
//
// Pages are cut by size like 2.x `chat.history` (core/history-page.ts), but also so that the whole message fits one
// frame (256 KiB, §5.2): a 2.x page (1 MiB) would not. The rest comes by `history` pages.
import { MAX_PAGE_BYTES, PAGE_BYTES } from "../../core/history-page";
import type { MessageView } from "../../contract";
import type { BotSnapView, MessageOf, SnapCard, StreamId } from "../../protocol";
import { FRAME_LIMIT } from "../../protocol/frame";
import type { Db } from "../store";
import { botIdOf, readStream, type StreamRow } from "./log-store";

/** Room left in a frame for the frame's own fields around a snap view or a history page. */
const FRAME_SLACK = 2 * 1024;

export class SnapTooLargeError extends Error {
  constructor(readonly stream: string, readonly bytes: number) {
    super(`snap of ${stream} needs ${bytes} bytes; a frame is at most ${FRAME_LIMIT}`);
    this.name = "SnapTooLargeError";
  }
}

/** Runs `read` inside one read transaction (unless the connection is already in one). */
export function inRead<T>(db: Db, read: () => T): T {
  if (db.inTransaction) return read();
  db.exec("BEGIN");
  try {
    return read();
  } finally {
    if (db.inTransaction) db.exec("COMMIT");
  }
}

interface Page { messages: MessageView[]; hasMore: boolean; older: number }

/**
 * The newest lines with seq below `beforeSeq`, oldest first, as many as fit in `bytes` (always at least one), plus
 * how many older lines remain.
 */
function pageBefore(db: Db, botId: string, beforeSeq: number, bytes: number): Page {
  const select = db.prepare("SELECT seq, body FROM messages WHERE botId = ? AND seq < ? ORDER BY seq DESC LIMIT 100");
  const picked: MessageView[] = [];
  let total = 0;
  let below = beforeSeq;
  let lowest = beforeSeq;
  outer: for (;;) {
    const rows = select.all(botId, below);
    if (!rows.length) break;
    for (const row of rows) {
      const text = String(row.body);
      const size = Buffer.byteLength(text) + (picked.length ? 1 : 0); // JSON array separator
      if (picked.length >= 2_000 || (picked.length > 0 && total + size > bytes)) break outer;
      picked.push(JSON.parse(text) as MessageView);
      total += size;
      lowest = Number(row.seq);
    }
    below = lowest;
  }
  const older = picked.length
    ? Number(db.prepare("SELECT count(*) AS n FROM messages WHERE botId = ? AND seq < ?").get(botId, lowest)!.n)
    : 0;
  return { messages: picked.reverse(), hasMore: older > 0, older };
}

function readBot(db: Db, botId: string, head: number): BotSnapView["bot"] {
  const row = db.prepare("SELECT botId, settings, unread, model, liveTurnId, liveText, liveAt FROM bots WHERE botId = ?").get(botId);
  if (!row) return null;
  return {
    botId: String(row.botId),
    head,
    unread: Number(row.unread),
    model: row.model == null ? null : String(row.model),
    settings: row.settings == null ? null : JSON.parse(String(row.settings)),
    live: row.liveTurnId == null ? null : { turnId: String(row.liveTurnId), text: String(row.liveText ?? ""), at: Number(row.liveAt ?? 0) },
  };
}

/** Keeps full cards when they fit; a reference still carries the revision needed for basis checks. */
function readCards(db: Db, botId: string, budget: number): SnapCard[] {
  const cards: SnapCard[] = [];
  const bodies: string[] = [];
  const rows = db.prepare("SELECT cardId, rev, state, body FROM cards WHERE botId = ? AND state = 'open' ORDER BY rev, cardId LIMIT 500");
  for (const row of rows.all(botId)) {
    const card: SnapCard = { cardId: String(row.cardId), rev: Number(row.rev), state: String(row.state), body: null };
    const bytes = jsonBytes(card) + (cards.length ? 1 : 0);
    if (bytes > budget) continue;
    budget -= bytes;
    cards.push(card);
    bodies.push(String(row.body));
  }
  // Reserve room for the references first, then add the bodies that fit.
  for (const [index, body] of bodies.entries()) {
    const extra = Buffer.byteLength(body) - 4; // replaces JSON null
    if (extra > budget) continue;
    cards[index].body = JSON.parse(body);
    budget -= extra;
  }
  return cards;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

export interface Snap {
  frame: MessageOf<"snap">;
  row: StreamRow;
}

/**
 * The view of a server's `srv:` stream (botlingd): which server and which bots it has. Its entries (settings, plugins,
 * bot updates…) are what a front end follows; the 2.x views of them come by `req` (`chat.snapshot`).
 */
export interface ServerSnapView {
  serverId: string;
  bots: string[];
}

function readServerView(db: Db, row: StreamRow): ServerSnapView {
  const bots = db.prepare("SELECT botId FROM bots ORDER BY botId LIMIT 2000").all().map((bot) => String(bot.botId));
  return { serverId: row.owner, bots };
}

/** The snap of a bot stream (or a `srv:` stream) at its head, or null when the stream does not exist. */
export function readSnap(db: Db, stream: StreamId): Snap | null {
  return inRead(db, () => {
    const row = readStream(db, stream);
    if (!row) return null;
    const header = { t: "snap", stream, logId: row.logId, seq: row.head, hash: row.headHash } as const;
    const frame: MessageOf<"snap"> = { ...header, view: stream.startsWith("srv:")
      ? { ...readServerView(db, row) }
      : readBotView(db, header) };
    const bytes = jsonBytes(frame);
    if (bytes >= FRAME_LIMIT) throw new SnapTooLargeError(stream, bytes);
    return { frame, row };
  });
}

/** The chat page takes priority over duplicated card bodies and optional bot metadata. */
function readBotView(db: Db, header: Omit<MessageOf<"snap">, "view">): BotSnapView {
  const botId = botIdOf(header.stream);
  if (!botId) throw new Error("readSnap: expected a bot stream");

  const state = readBot(db, botId, header.seq);
  const bot: BotSnapView["bot"] = state && { ...state, settings: null, live: null };
  const view: BotSnapView = { bot, messages: [], history: { hasMore: false, older: Number.MAX_SAFE_INTEGER }, cards: [] };
  const budget = FRAME_LIMIT - 1 - jsonBytes({ ...header, view });
  const page = pageBefore(db, botId, Number.MAX_SAFE_INTEGER, Math.min(PAGE_BYTES, budget));
  view.messages = page.messages;
  view.history = { hasMore: page.hasMore, older: page.older };

  let remaining = FRAME_LIMIT - 1 - jsonBytes({ ...header, view });
  if (bot && state) {
    const settings = jsonBytes(state.settings) - 4;
    if (settings <= remaining) { bot.settings = state.settings; remaining -= settings; }
    const live = jsonBytes(state.live) - 4;
    if (live <= remaining) { bot.live = state.live; remaining -= live; }
  }
  view.cards = readCards(db, botId, remaining);
  return view;
}

/**
 * A page of lines older than message `before` (2.x `chat.history`), from the current incarnation; null when the
 * stream or the line is unknown (2.x answers `not_found`).
 */
export function readHistory(db: Db, req: MessageOf<"history">): MessageOf<"history.page"> | null {
  return inRead(db, () => {
    const row = readStream(db, req.stream);
    const botId = botIdOf(req.stream);
    if (!row || !botId) return null;
    const at = db.prepare("SELECT seq FROM messages WHERE botId = ? AND msgId = ?").get(botId, req.before);
    if (!at) return null;
    const shell = { t: "history.page", req: req.req, stream: req.stream, logId: row.logId, messages: [], hasMore: true, older: Number.MAX_SAFE_INTEGER };
    const budget = Math.min(req.bytes ?? PAGE_BYTES, MAX_PAGE_BYTES, FRAME_LIMIT - FRAME_SLACK - Buffer.byteLength(JSON.stringify(shell)));
    const page = pageBefore(db, botId, Number(at.seq), budget);
    return { t: "history.page", req: req.req, stream: req.stream, logId: row.logId, ...page };
  });
}
