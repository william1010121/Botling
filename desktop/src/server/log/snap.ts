// `snap` and `history` for bot log streams (protocol v1 §8.4): both read the read models in one read transaction, so
// a snap is exactly the state at its `seq` (WAL snapshot isolation, §7.2).
//
// Pages aim to fit one frame. A history line too large for one frame is sent through the chunked response path.
import { MAX_PAGE_BYTES, PAGE_BYTES } from "../../core/history-page";
import type { MessageView } from "../../contract";
import type { BotSnapView, MessageOf, SnapCard, StreamId } from "../../protocol";
import { FRAME_LIMIT } from "../../protocol/frame";
import type { Db } from "../store";
import { botIdOf, readStream, type StreamRow } from "./log-store";

const SNAP_CARD_LIMIT = 500;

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
function pageBefore(db: Db, botId: string, beforeSeq: number, budgetFor: (older: number) => number): Page {
  const count = Number(db.prepare("SELECT count(*) AS n FROM messages WHERE botId = ? AND seq < ?").get(botId, beforeSeq)!.n);
  const select = db.prepare("SELECT seq, body FROM messages WHERE botId = ? AND seq < ? ORDER BY seq DESC LIMIT 100");
  const picked: MessageView[] = [];
  let total = 0;
  let below = beforeSeq;
  outer: for (;;) {
    const rows = select.all(botId, below);
    if (!rows.length) break;
    for (const row of rows) {
      const text = String(row.body);
      const size = Buffer.byteLength(text) + (picked.length ? 1 : 0); // JSON array separator
      if (picked.length >= 2_000 || (picked.length > 0 && total + size > budgetFor(count - picked.length - 1))) break outer;
      picked.push(JSON.parse(text) as MessageView);
      total += size;
      below = Number(row.seq);
    }
  }
  const older = count - picked.length;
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

/** The index is reserved in full before allocating space to chat, metadata and duplicated card bodies. */
function readCards(db: Db, botId: string) {
  const rows = db.prepare("SELECT cardId, rev, state, body FROM cards WHERE botId = ? AND state = 'open' ORDER BY rev, cardId LIMIT ?");
  return rows.all(botId, SNAP_CARD_LIMIT + 1).map((row) => {
    const ref: SnapCard = { cardId: String(row.cardId), rev: Number(row.rev), state: String(row.state), body: null };
    return { ref, body: String(row.body) };
  });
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
    if (bytes > FRAME_LIMIT) throw new SnapTooLargeError(stream, bytes);
    return { frame, row };
  });
}

/** The chat page takes priority over duplicated card bodies and optional bot metadata. */
function readBotView(db: Db, header: Omit<MessageOf<"snap">, "view">): BotSnapView {
  const botId = botIdOf(header.stream);
  if (!botId) throw new Error("readSnap: expected a bot stream");

  const state = readBot(db, botId, header.seq);
  const bot: BotSnapView["bot"] = state && { ...state, settings: null, live: null };
  const cards = readCards(db, botId);
  const view: BotSnapView = { bot, messages: [], history: { hasMore: false, older: 0 }, cards: cards.map(({ ref }) => ref) };
  const baseBytes = jsonBytes({ ...header, view });
  if (cards.length > SNAP_CARD_LIMIT) throw new Error("snap card index exceeds its schema limit");
  const page = pageBefore(db, botId, Number.MAX_SAFE_INTEGER, (older) => Math.min(PAGE_BYTES, FRAME_LIMIT - baseBytes - olderBytes(older)));
  view.messages = page.messages;
  view.history = { hasMore: page.hasMore, older: page.older };

  let remaining = FRAME_LIMIT - jsonBytes({ ...header, view });
  if (bot && state) {
    const settings = jsonBytes(state.settings) - 4;
    if (settings <= remaining) { bot.settings = state.settings; remaining -= settings; }
    const live = jsonBytes(state.live) - 4;
    if (live <= remaining) { bot.live = state.live; remaining -= live; }
  }
  for (const { ref, body } of cards) {
    const extra = Buffer.byteLength(body) - 4; // replaces JSON null
    if (extra > remaining) continue;
    ref.body = JSON.parse(body);
    remaining -= extra;
  }
  return view;
}

/** A positive older count replaces `false` with `true` and `0` with the count. */
function olderBytes(older: number): number {
  return older > 0 ? String(older).length - 2 : 0;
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
    const shell = { t: "history.page", req: req.req, stream: req.stream, logId: row.logId, messages: [], hasMore: false, older: 0 } as const;
    const baseBytes = jsonBytes(shell);
    const wanted = Math.min(req.bytes ?? PAGE_BYTES, MAX_PAGE_BYTES);
    const page = pageBefore(db, botId, Number(at.seq), (older) => Math.min(wanted, FRAME_LIMIT - baseBytes - olderBytes(older)));
    return { ...shell, ...page };
  });
}
