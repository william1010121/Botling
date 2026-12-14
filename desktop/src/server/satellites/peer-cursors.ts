// The primary's read position in each satellite's `peer:` stream (docs/remote-server-ssh.md "The `peer:` stream",
// card R09), in server.db's `satellite_peer_cursors` (migration v21, a DURABLE_TABLES table: flushed before its
// promise settles).
//
// Rules this file holds:
// - The cursor moves only in the transaction that writes the entries it covers (`commit` runs the sink's write inside
//   it), so a crash between receiving and writing leaves the old cursor and the entries are read again (CS-11, CS-13).
// - `commit` and `reset` compare the stored cursor with the one the link read before its await (CS-02): if another
//   write moved it meanwhile, nothing is written and the caller reads the stream again from what is stored.
// - A retired logId (a `reset` named it) is never applied again; the list is kept with the cursor.
// - A row that does not parse throws PeerCursorError: the link stops (fail closed) instead of reading from the start
//   and applying every entry a second time.
import { z } from "zod";
import { EntryHash, LogId, Seq, type Entry } from "../../protocol";
import type { Db, SqlRow } from "../store";

/** The cursor after the last entry applied: its logId, seq and hash (the next batch's `prevHash`). */
export interface PeerCursor {
  readonly logId: string;
  readonly seq: number;
  readonly hash: string | null;
}

export interface RetiredPeerLog {
  readonly logId: string;
  readonly keptSeq: number;
}

export interface PeerCursorState {
  readonly cursor: PeerCursor | null;
  readonly retired: readonly RetiredPeerLog[];
}

/** The most retired logIds kept per satellite (a `reset` lists at most 1,000); the oldest go first. */
export const RETIRED_MAX = 1_000;

const StoredRetired = z.array(z.strictObject({ logId: LogId, keptSeq: Seq })).max(RETIRED_MAX);

export class PeerCursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PeerCursorError";
  }
}

/** What the store needs from botlingd (S4). */
export interface PeerCursorHost {
  /** Runs `command` inside one server.db write transaction (the store's writer). */
  submit<T>(command: (tx: Db) => T): Promise<T>;
  now(): number;
}

const EMPTY: PeerCursorState = { cursor: null, retired: [] };

function stateOf(row: SqlRow | undefined, satelliteId: string): PeerCursorState {
  if (!row) return EMPTY;
  let retired: RetiredPeerLog[];
  try {
    const parsed = StoredRetired.safeParse(JSON.parse(String(row.retired)));
    if (!parsed.success) throw new Error("bad list");
    retired = parsed.data;
  } catch {
    throw new PeerCursorError(`The stored peer stream position of satellite ${satelliteId} is damaged (retired logIds).`);
  }
  if (row.logId === null && row.seq === null && row.hash === null) return { cursor: null, retired };
  const logId = LogId.safeParse(row.logId);
  const seq = Seq.safeParse(typeof row.seq === "bigint" ? Number(row.seq) : row.seq);
  const hash = row.hash === null ? { success: true as const, data: null } : EntryHash.safeParse(row.hash);
  if (!logId.success || !seq.success || !hash.success) {
    throw new PeerCursorError(`The stored peer stream position of satellite ${satelliteId} is damaged (cursor).`);
  }
  return { cursor: { logId: logId.data, seq: seq.data, hash: hash.data }, retired };
}

function sameCursor(a: PeerCursor | null, b: PeerCursor | null): boolean {
  if (a === null || b === null) return a === b;
  return a.logId === b.logId && a.seq === b.seq && a.hash === b.hash;
}

export type CommitResult = { ok: true; cursor: PeerCursor } | { ok: false; why: string };

export class PeerCursorStore {
  constructor(private readonly host: PeerCursorHost) {}

  private static read(db: Db, satelliteId: string): PeerCursorState {
    return stateOf(db.prepare("SELECT * FROM satellite_peer_cursors WHERE satelliteId = ?").get(satelliteId), satelliteId);
  }

  private write(db: Db, satelliteId: string, state: PeerCursorState): void {
    const { cursor } = state;
    db.prepare(`
      INSERT INTO satellite_peer_cursors (satelliteId, logId, seq, hash, retired, updatedAt) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (satelliteId) DO UPDATE SET logId = excluded.logId, seq = excluded.seq, hash = excluded.hash,
        retired = excluded.retired, updatedAt = excluded.updatedAt
    `).run(satelliteId, cursor?.logId ?? null, cursor?.seq ?? null, cursor?.hash ?? null, JSON.stringify(state.retired), this.host.now());
  }

  /** The stored position (read in a write transaction, so it is the committed one). Throws PeerCursorError when damaged. */
  load(satelliteId: string): Promise<PeerCursorState> {
    return this.host.submit((tx) => PeerCursorStore.read(tx, satelliteId));
  }

  /**
   * In one transaction: checks the stored cursor is still `expected` (CS-02), runs `apply` (the sink's write of
   * `entries`), and stores the cursor after the last entry. `entries` are the ones right after `expected`, in order.
   * Not applied (`ok: false`) when the stored cursor moved or the logId is retired. A throw from `apply` rolls back.
   */
  commit(satelliteId: string, expected: PeerCursor | null, entries: readonly Entry[], apply: (tx: Db, entries: readonly Entry[]) => void): Promise<CommitResult> {
    return this.host.submit((tx): CommitResult => {
      const stored = PeerCursorStore.read(tx, satelliteId);
      if (!sameCursor(stored.cursor, expected)) return { ok: false, why: "the stored position moved" };
      const first = entries[0];
      const last = entries[entries.length - 1];
      if (!first || !last) return { ok: false, why: "no entries" };
      if (stored.retired.some((old) => old.logId === first.logId)) return { ok: false, why: "a retired logId" };
      if (expected !== null && (first.logId !== expected.logId || first.seq !== expected.seq + 1)) return { ok: false, why: "not the entries after the cursor" };
      apply(tx, entries);
      const cursor: PeerCursor = { logId: last.logId, seq: last.seq, hash: last.hash };
      this.write(tx, satelliteId, { cursor, retired: stored.retired });
      return { ok: true, cursor };
    });
  }

  /**
   * A `reset` of the stream: `retired` joins the retired list and the cursor is cleared (the stream is read again from
   * its new logId). Only when the stored cursor is still `expected` (CS-02). Returns the state stored, or null.
   */
  reset(satelliteId: string, expected: PeerCursor | null, retired: readonly RetiredPeerLog[]): Promise<PeerCursorState | null> {
    return this.host.submit((tx) => {
      const stored = PeerCursorStore.read(tx, satelliteId);
      if (!sameCursor(stored.cursor, expected)) return null;
      const known = new Map(stored.retired.map((old) => [old.logId, old.keptSeq]));
      for (const old of retired) if (!known.has(old.logId)) known.set(old.logId, old.keptSeq);
      const list = [...known].map(([logId, keptSeq]) => ({ logId, keptSeq })).slice(-RETIRED_MAX);
      const state: PeerCursorState = { cursor: null, retired: list };
      this.write(tx, satelliteId, state);
      return state;
    });
  }

  /** Forgets a removed satellite's position. */
  forget(satelliteId: string): Promise<void> {
    return this.host.submit((tx) => { tx.prepare("DELETE FROM satellite_peer_cursors WHERE satelliteId = ?").run(satelliteId); });
  }
}
