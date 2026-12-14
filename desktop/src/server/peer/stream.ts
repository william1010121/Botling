// The satellite's `peer:<primary>` stream (design P, docs/remote-server-ssh.md "The `peer:` stream", card R11): its
// worker events, run ends (`peer.report`), notes and `peer.interrupted` markers, in server.db `peer_streams` /
// `peer_entries` (migration v22, DURABLE_TABLES), and what a peer session's `sub` / `ack` / `unsub` read of it.
//
// The contract the primary's link (satellites/link.ts, R09: `decideBatch`, `onReset`) reads it by:
// - `sub` with no cursor → batches from the oldest entry this satellite keeps of the current logId (no `snap`: a peer
//   stream has none). Everything before it was acked earlier.
// - `sub` from a cursor of the current logId, within what is kept → batches from the entry after it.
// - `sub` from a cursor of another logId (retired here, or one this satellite never had) → `reset` naming it retired;
//   the primary subscribes again from null and reconciles by keys (`peer.worker.status`).
// - `sub` from a cursor of the current logId that is past the head (this satellite's data went back) or behind what
//   is kept (the primary's went back) → the logId is retired here (`rotate`: the kept entries are chained again under
//   a new logId, none is dropped) and `reset` is sent. So a batch never leaves a gap and the hashes always chain.
// - Batches go in order, chained by `prevHash`, each one frame; at most PAGE_ENTRIES / PAGE_BYTES sent and not acked.
//
// Retention (the rules this file holds, each with a test in test/unit/peer-stream.test.ts):
// - `ack` moves the stored `acked` only for an entry this session was sent, of the current logId, re-checked in the
//   transaction that writes it (CS-02); an ack past what was sent, or of another logId, changes nothing.
// - An entry above `acked` is never dropped, by age or by size. Acked entries are pruned oldest first once they are
//   older than 14 days, or while the kept entries are over the size cap (CS-14: the primary already wrote them into
//   its own ledger and worker log, so their text stays visible there).
// - When the unacked entries alone fill the cap, `full` is true: new `start`s and `send`s are refused (workers.ts)
//   until the primary acks. Running workers keep writing (their events are never dropped).
// - Sizes are the entry's JSON-escaped UTF-8 bytes, header fields and hash included (`PEER_ENTRY_BYTES` per entry).
import { PEER_ENTRY_BYTES } from "../../contract/peer";
import { BATCH_ENTRIES_LIMIT, canonicalJson, Entry, GENESIS_HASH, type Cursor, type EntryContent, type Hlc, type Message, type MessageOf } from "../../protocol";
import { FRAME_LIMIT } from "../../protocol/frame";
import { peerStreamId } from "../../protocol/peer";
import { hashEntry } from "../log/chain";
import { newLogId, nextHlc } from "../log/log-store";
import type { Db } from "../store";

/** The size cap of one `peer:` stream (kept entries, acked or not). */
export const PEER_STREAM_CAP_BYTES = 64 * 1024 * 1024;
/** How long an acked entry is kept. */
export const PEER_ACKED_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
/** Entries / bytes sent to a peer session and not acked yet. */
export const PAGE_ENTRIES = 500;
export const PAGE_BYTES = 1024 * 1024;
/** Room in a batch frame around its entries (envelope fields, and a comma per entry). */
const BATCH_SLACK = 4 * 1024;
const BATCH_BYTES = FRAME_LIMIT - BATCH_SLACK;
const RETIRED_MAX = 1_000;

export type PeerEntryKind = "peer.event" | "peer.report" | "peer.note" | "peer.interrupted";
export interface PeerEntryItem { kind: PeerEntryKind; body: Record<string, unknown> }
export interface RetiredPeerLog { logId: string; keptSeq: number }

export interface PeerStreamRow {
  primaryId: string;
  logId: string;
  head: number;
  headHash: string;
  /** The last pruned seq (0: none). Entries `tail + 1 … head` are kept. */
  tail: number;
  tailHash: string;
  /** The highest seq the primary acked. */
  acked: number;
  retired: RetiredPeerLog[];
}

export interface PeerRetention { cap: number; keepMs: number }

export class PeerStreamError extends Error {
  constructor(message: string) { super(message); this.name = "PeerStreamError"; }
}

export function readPeerStream(db: Db, primaryId: string): PeerStreamRow | null {
  const row = db.prepare("SELECT primaryId, logId, head, headHash, tail, tailHash, acked, retired FROM peer_streams WHERE primaryId = ?").get(primaryId);
  if (!row) return null;
  let retired: RetiredPeerLog[] = [];
  try { retired = JSON.parse(String(row.retired)) as RetiredPeerLog[]; } catch { retired = []; }
  return {
    primaryId, logId: String(row.logId), head: Number(row.head), headHash: String(row.headHash), tail: Number(row.tail),
    tailHash: String(row.tailHash), acked: Number(row.acked), retired: Array.isArray(retired) ? retired : [],
  };
}

/** The stream of `primaryId`, made (empty, a new logId) when there is none yet. Inside a write transaction. */
export function ensurePeerStream(tx: Db, primaryId: string): PeerStreamRow {
  const row = readPeerStream(tx, primaryId);
  if (row) return row;
  tx.prepare("INSERT INTO peer_streams (primaryId, logId, head, headHash, tail, tailHash, acked, retired) VALUES (?, ?, 0, ?, 0, ?, 0, '[]')")
    .run(primaryId, newLogId(), GENESIS_HASH, GENESIS_HASH);
  return readPeerStream(tx, primaryId)!;
}

/** The entry's size as counted everywhere here: its JSON text's UTF-8 bytes (escapes included). */
export function entryBytes(entry: Entry | EntryContent): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf8");
}

/**
 * Appends entries to the stream of `primaryId` (inside a write transaction): the next seqs, chained hashes, checked
 * against the protocol's entry schema and `PEER_ENTRY_BYTES`. A malformed or oversized entry throws (the caller cuts
 * its text first, entry-body.ts `fitBody`). Then prunes what the retention allows.
 */
export function appendPeerEntries(tx: Db, primaryId: string, items: readonly PeerEntryItem[], now: number, retention: PeerRetention): Entry[] {
  const row = ensurePeerStream(tx, primaryId);
  const stream = peerStreamId(primaryId);
  let last: Hlc | null = null;
  if (row.head > row.tail) {
    const headRow = tx.prepare("SELECT hlc FROM peer_entries WHERE primaryId = ? AND seq = ?").get(primaryId, row.head);
    if (headRow) last = JSON.parse(String(headRow.hlc)) as Hlc;
  }
  let seq = row.head;
  let prevHash = row.headHash;
  const out: Entry[] = [];
  const insert = tx.prepare("INSERT INTO peer_entries (primaryId, seq, logId, hlc, kind, body, hash, bytes, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const item of items) {
    seq += 1;
    const hlc = nextHlc(last, now);
    last = hlc;
    const content: EntryContent = { stream, logId: row.logId, seq, hlc, kind: item.kind, body: item.body };
    const entry = { ...content, hash: hashEntry(prevHash, content) } as Entry;
    const parsed = Entry.safeParse(entry);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new PeerStreamError(`peer entry ${item.kind}: ${issue?.path.join(".") ?? ""} ${issue?.message ?? "invalid"}`.trim());
    }
    const bytes = entryBytes(entry);
    if (bytes > PEER_ENTRY_BYTES) throw new PeerStreamError(`peer entry ${item.kind} is ${bytes} bytes; one entry is at most ${PEER_ENTRY_BYTES}`);
    insert.run(primaryId, seq, row.logId, canonicalJson(hlc), item.kind, canonicalJson(item.body), entry.hash, bytes, now);
    prevHash = entry.hash;
    out.push(entry);
  }
  if (out.length) tx.prepare("UPDATE peer_streams SET head = ?, headHash = ? WHERE primaryId = ?").run(seq, prevHash, primaryId);
  prunePeerStream(tx, primaryId, now, retention);
  return out;
}

/** Bytes of the entries the primary has not acked yet. */
export function unackedBytes(db: Db, primaryId: string): number {
  const row = readPeerStream(db, primaryId);
  if (!row) return 0;
  return Number(db.prepare("SELECT COALESCE(SUM(bytes), 0) AS n FROM peer_entries WHERE primaryId = ? AND seq > ?").get(primaryId, row.acked)!.n);
}

/** Whether the unacked entries alone fill the cap: new starts and sends are refused until the primary acks. */
export function peerStreamFull(db: Db, primaryId: string, cap: number): boolean {
  return unackedBytes(db, primaryId) >= cap;
}

/**
 * Prunes acked entries, oldest first: those older than `keepMs`, and more while the kept entries are over `cap`. Never
 * an entry above `acked`. Entries go from the tail only, so what is kept stays one run of seqs. Returns how many.
 */
export function prunePeerStream(tx: Db, primaryId: string, now: number, retention: PeerRetention): number {
  const row = readPeerStream(tx, primaryId);
  if (!row || row.acked <= row.tail) return 0;
  let total = Number(tx.prepare("SELECT COALESCE(SUM(bytes), 0) AS n FROM peer_entries WHERE primaryId = ?").get(primaryId)!.n);
  const candidates = tx.prepare("SELECT seq, hash, bytes, at FROM peer_entries WHERE primaryId = ? AND seq > ? AND seq <= ? ORDER BY seq")
    .all(primaryId, row.tail, row.acked);
  let tail = row.tail;
  let tailHash = row.tailHash;
  for (const entry of candidates) {
    const old = Number(entry.at) < now - retention.keepMs;
    if (!old && total <= retention.cap) break;
    tail = Number(entry.seq);
    tailHash = String(entry.hash);
    total -= Number(entry.bytes);
  }
  if (tail === row.tail) return 0;
  const removed = tx.prepare("DELETE FROM peer_entries WHERE primaryId = ? AND seq <= ?").run(primaryId, tail).changes;
  tx.prepare("UPDATE peer_streams SET tail = ?, tailHash = ? WHERE primaryId = ?").run(tail, tailHash, primaryId);
  return Number(removed);
}

/**
 * The primary acked up to `cursor`: stored when it is of the current logId, at or below the head and above what was
 * acked (checked here, in the transaction that writes it, CS-02); then prunes. Returns whether it moved.
 */
export function ackPeerStream(tx: Db, primaryId: string, cursor: Cursor, now: number, retention: PeerRetention): boolean {
  const row = readPeerStream(tx, primaryId);
  if (!row || cursor.logId !== row.logId || cursor.seq > row.head || cursor.seq <= row.acked) return false;
  tx.prepare("UPDATE peer_streams SET acked = ? WHERE primaryId = ?").run(cursor.seq, primaryId);
  prunePeerStream(tx, primaryId, now, retention);
  return true;
}

/**
 * Retires the current logId: the kept entries are chained again (from the last pruned hash) under a new logId, the
 * old one joins `retired` with its head. Nothing is dropped; what was acked under the old logId is unacked again (the
 * primary reads everything kept from null and acks it anew). Returns the new row.
 */
export function rotatePeerStream(tx: Db, primaryId: string): PeerStreamRow {
  const row = ensurePeerStream(tx, primaryId);
  const logId = newLogId();
  const stream = peerStreamId(primaryId);
  let prevHash = row.tailHash;
  const update = tx.prepare("UPDATE peer_entries SET logId = ?, hash = ?, bytes = ? WHERE primaryId = ? AND seq = ?");
  for (const stored of tx.prepare("SELECT seq, hlc, kind, body FROM peer_entries WHERE primaryId = ? ORDER BY seq").all(primaryId)) {
    const content: EntryContent = {
      stream, logId, seq: Number(stored.seq), hlc: JSON.parse(String(stored.hlc)) as Hlc, kind: String(stored.kind),
      body: JSON.parse(String(stored.body)) as Record<string, unknown>,
    };
    const hash = hashEntry(prevHash, content);
    update.run(logId, hash, entryBytes({ ...content, hash } as Entry), primaryId, content.seq);
    prevHash = hash;
  }
  const retired = [...row.retired.filter((old) => old.logId !== row.logId), { logId: row.logId, keptSeq: row.head }].slice(-RETIRED_MAX);
  tx.prepare("UPDATE peer_streams SET logId = ?, headHash = ?, acked = tail, retired = ? WHERE primaryId = ?").run(logId, prevHash, JSON.stringify(retired), primaryId);
  return readPeerStream(tx, primaryId)!;
}

/** Kept entries from `from` on, at most `maxEntries` and `maxBytes` (at least one when there is one). */
export function readPeerEntries(db: Db, primaryId: string, from: number, maxEntries: number, maxBytes: number): { entries: Entry[]; sizes: number[] } {
  const stream = peerStreamId(primaryId);
  const entries: Entry[] = [];
  const sizes: number[] = [];
  let total = 0;
  for (const stored of db.prepare("SELECT seq, logId, hlc, kind, body, hash, bytes FROM peer_entries WHERE primaryId = ? AND seq >= ? ORDER BY seq LIMIT ?").all(primaryId, from, maxEntries)) {
    const bytes = Number(stored.bytes);
    if (entries.length && total + bytes > maxBytes) break;
    if (!entries.length && bytes > maxBytes) break;
    entries.push({
      stream, logId: String(stored.logId), seq: Number(stored.seq), hlc: JSON.parse(String(stored.hlc)) as Hlc, kind: String(stored.kind),
      body: JSON.parse(String(stored.body)) as Record<string, unknown>, hash: String(stored.hash),
    } as Entry);
    sizes.push(bytes);
    total += bytes;
  }
  return { entries, sizes };
}

/** The hash before `seq` (a batch's `prevHash`): the kept entry before it, or the last pruned one's. */
function hashBefore(db: Db, row: PeerStreamRow, seq: number): string {
  if (seq - 1 <= row.tail) return row.tailHash;
  const before = db.prepare("SELECT hash FROM peer_entries WHERE primaryId = ? AND seq = ?").get(row.primaryId, seq - 1);
  return before ? String(before.hash) : row.tailHash;
}

// ---------------------------------------------------------------------------------------------
// The live half: the satellite's streams and their peer-session readers

export interface PeerStreamHost {
  /** Runs `command` in one server.db write transaction. */
  submit<T>(command: (tx: Db) => T): Promise<T>;
  log(line: string): void;
  now?(): number;
  /** Tests make these small. */
  capBytes?: number;
  keepMs?: number;
  pageEntries?: number;
  pageBytes?: number;
}

export class PeerStream {
  private readonly readers = new Set<PeerStreamReader>();

  constructor(readonly host: PeerStreamHost) {}

  get retention(): PeerRetention { return { cap: this.host.capBytes ?? PEER_STREAM_CAP_BYTES, keepMs: this.host.keepMs ?? PEER_ACKED_KEEP_MS }; }
  now(): number { return this.host.now?.() ?? Date.now(); }

  /** Appends inside the caller's transaction (call `committed` once it committed). */
  append(tx: Db, primaryId: string, items: readonly PeerEntryItem[]): Entry[] {
    return appendPeerEntries(tx, primaryId, items, this.now(), this.retention);
  }

  /** Whether new starts and sends are refused now (inside the admitting transaction). */
  full(tx: Db, primaryId: string): boolean { return peerStreamFull(tx, primaryId, this.retention.cap); }

  /** Entries of `primaryId` committed: its readers send what fits. */
  committed(primaryId: string): void {
    for (const reader of [...this.readers]) if (reader.primaryId === primaryId) reader.notify();
  }

  /** A peer session's reader of `peer:<primaryId>`; `send` false: the session ended. */
  attach(primaryId: string, send: (message: Message) => boolean): PeerStreamReader {
    const reader = new PeerStreamReader(this, primaryId, send);
    this.readers.add(reader);
    return reader;
  }

  detach(reader: PeerStreamReader): void { this.readers.delete(reader); }
}

interface Subscription { logId: string; sent: number; acked: number; inflight: Array<[number, number]>; inflightBytes: number }

type SubPlan =
  | { kind: "follow"; logId: string; from: number }
  | { kind: "reset"; logId: string; retired: RetiredPeerLog[]; reason: "restored" | "rewind" };

export class PeerStreamReader {
  private sub: Subscription | null = null;
  private steps: Promise<void> = Promise.resolve();
  private closed = false;
  readonly stream: string;

  constructor(private readonly owner: PeerStream, readonly primaryId: string, private readonly send: (message: Message) => boolean) {
    this.stream = peerStreamId(primaryId);
  }

  /** Steps run one at a time, in order (a `sub`, an `ack`, a push): none overtakes another. */
  private queue(step: () => Promise<void>): Promise<void> {
    this.steps = this.steps.then(() => (this.closed ? undefined : step())).catch((error: unknown) => {
      this.owner.host.log(`peer stream ${this.primaryId}: ${error instanceof Error ? error.message : String(error)}`);
    });
    return this.steps;
  }

  subscribe(cursor: Cursor | null): Promise<void> {
    return this.queue(async () => {
      this.sub = null;
      const plan = await this.owner.host.submit((tx): SubPlan => {
        const row = ensurePeerStream(tx, this.primaryId);
        if (cursor === null) return { kind: "follow", logId: row.logId, from: row.tail };
        if (cursor.logId === row.logId) {
          if (cursor.seq >= row.tail && cursor.seq <= row.head) return { kind: "follow", logId: row.logId, from: cursor.seq };
          // Past the head (this satellite's data went back) or behind what is kept (the primary's did): never a gap.
          const rotated = rotatePeerStream(tx, this.primaryId);
          return { kind: "reset", logId: rotated.logId, retired: rotated.retired, reason: cursor.seq > row.head ? "rewind" : "restored" };
        }
        const known = row.retired.some((old) => old.logId === cursor.logId);
        const retired = known ? row.retired : [...row.retired, { logId: cursor.logId, keptSeq: 0 }];
        return { kind: "reset", logId: row.logId, retired: retired.slice(-RETIRED_MAX), reason: "restored" };
      });
      if (this.closed) return;
      if (plan.kind === "reset") {
        // The primary subscribes again from null (R09 `onReset`); nothing is sent until it does.
        this.send({ t: "reset", stream: this.stream, logId: plan.logId, retired: plan.retired, reason: plan.reason } as MessageOf<"reset">);
        return;
      }
      this.sub = { logId: plan.logId, sent: plan.from, acked: plan.from, inflight: [], inflightBytes: 0 };
      await this.pump();
    });
  }

  /** The primary wrote everything up to `cursor` durably: store it (prunes), free the window, send what waits. */
  ack(cursor: Cursor): Promise<void> {
    return this.queue(async () => {
      const sub = this.sub;
      // Only an entry this subscription was sent, of its logId (an ack past what was sent never prunes, CS-12).
      if (!sub || cursor.logId !== sub.logId || cursor.seq > sub.sent || cursor.seq <= sub.acked) return;
      sub.acked = cursor.seq;
      while (sub.inflight.length && sub.inflight[0]![0] <= cursor.seq) sub.inflightBytes -= sub.inflight.shift()![1];
      await this.owner.host.submit((tx) => ackPeerStream(tx, this.primaryId, cursor, this.owner.now(), this.owner.retention));
      await this.pump();
    });
  }

  unsub(): void { this.sub = null; }

  notify(): void { if (this.sub) void this.queue(() => this.pump()); }

  close(): void {
    this.closed = true;
    this.sub = null;
    this.owner.detach(this);
  }

  /** Whatever fits the window, as batches of one frame each, in order. */
  private async pump(): Promise<void> {
    const pageEntries = this.owner.host.pageEntries ?? PAGE_ENTRIES;
    const pageBytes = this.owner.host.pageBytes ?? PAGE_BYTES;
    for (;;) {
      const sub = this.sub;
      if (!sub || this.closed) return;
      const roomEntries = Math.min(pageEntries - (sub.sent - sub.acked), BATCH_ENTRIES_LIMIT);
      const roomBytes = Math.min(pageBytes - sub.inflightBytes, BATCH_BYTES);
      if (roomEntries <= 0 || roomBytes <= 0) return;
      const read = await this.owner.host.submit((tx) => {
        const row = readPeerStream(tx, this.primaryId);
        if (!row) return { kind: "none" as const };
        if (row.logId !== sub.logId) return { kind: "moved" as const, row };
        // Pruned under this reader (another session of the primary acked past what this one sent): the logId is
        // retired for real (rotated), so the `reset` never names the current logId as retired (the primary would then
        // drop every later batch of it, R09 `onReset`).
        if (sub.sent < row.tail) return { kind: "moved" as const, row: rotatePeerStream(tx, this.primaryId) };
        if (sub.sent >= row.head) return { kind: "none" as const };
        const page = readPeerEntries(tx, this.primaryId, sub.sent + 1, Math.min(roomEntries, row.head - sub.sent), Math.min(roomBytes, BATCH_BYTES));
        return { kind: "page" as const, head: row.head, prevHash: hashBefore(tx, row, sub.sent + 1), ...page };
      });
      if (this.sub !== sub || this.closed) return;
      if (read.kind === "none") return;
      if (read.kind === "moved") {
        // Retired under this reader (another session rotated it, or it was rotated just now): `reset`, and the primary
        // reads it again from null.
        this.sub = null;
        const retired = read.row.retired.some((old) => old.logId === sub.logId) ? read.row.retired : [...read.row.retired, { logId: sub.logId, keptSeq: sub.sent }];
        this.send({ t: "reset", stream: this.stream, logId: read.row.logId, retired: retired.slice(-RETIRED_MAX), reason: "restored" } as MessageOf<"reset">);
        return;
      }
      if (!read.entries.length) return;
      const from = sub.sent + 1;
      const to = from + read.entries.length - 1;
      if (!this.send({ t: "batch", stream: this.stream, logId: sub.logId, from, to, prevHash: read.prevHash, entries: read.entries, more: to < read.head } as MessageOf<"batch">)) {
        this.sub = null;
        return;
      }
      read.entries.forEach((entry, index) => { sub.inflight.push([entry.seq, read.sizes[index]!]); sub.inflightBytes += read.sizes[index]!; });
      sub.sent = to;
    }
  }
}
