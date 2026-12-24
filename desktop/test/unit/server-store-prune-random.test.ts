// Randomised logs with a fixed seed: what the prune (store/compaction.ts, log-store.ts `evictEntries`) keeps is what the
// eviction before 2026-12-24 kept, byte for byte, and reads back as it was written from every cursor, also when a commit
// fails or the prune is stopped at any of its commands.
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BotView } from "../../src/contract";
import { settingsView } from "../../src/core/settings";
import { canonicalJson, type Entry, type StreamId } from "../../src/protocol";
import { appendEntries, ensureStream, readEntries, readStream, verifyStream, type AppendItem } from "../../src/server/log";
import { pruneInBackground, type PruneDeps } from "../../src/server/store/compaction";
import { migrate, MIGRATIONS, Writer, type Db, type WriterOptions } from "../../src/server/store";
import { openDb } from "../../src/server/store/sqlite";
import { message } from "./server-log-helpers";

const BOTS_STREAMS = ["bot:alpha", "bot:beta"] as StreamId[];
const SRV = "srv:s1" as StreamId;
const STREAMS = [...BOTS_STREAMS, SRV];
const LIVE = ["B0", "B1", "B2", "B3", "B4", "B5"];

const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) if (db.isOpen) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function connect(file: string, readOnly = false): Db {
  const db = openDb(file, readOnly ? { readOnly: true } : {});
  dbs.push(db);
  if (!readOnly) db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF;");
  return db;
}

function newFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "botling-prune-random-"));
  dirs.push(dir);
  return join(dir, "server.db");
}

function copyOf(db: Db): string {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const file = newFile();
  copyFileSync(db.path, file);
  return file;
}

function tx(db: Db, run: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  run();
  db.exec("COMMIT");
}

const view = (id: string, unread: number): BotView => ({
  id, name: `Bot ${id}`, role: "manager", avatar: "circle", folder: `/work/${id}`, phase: "awake", working: false,
  approvals: 0, unread, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [],
});

/** Bot streams with small and big objects (baselines, diffs, rows from before diff storage, one huge entry) and `srv:`. */
function build(seed: number, count: number, huge: boolean): string {
  const rnd = random(seed);
  const pick = (n: number) => Math.floor(rnd() * n);
  const file = newFile();
  let db = connect(file);
  migrate(db, MIGRATIONS);
  const line = (botId: string, id: string, text: string): AppendItem => ({ kind: "message.updated", body: { botId, message: message(id, text) } });
  // Rows from before schema 15: whole bodies, no object key.
  tx(db, () => {
    for (const stream of BOTS_STREAMS) {
      ensureStream(db, stream, "s1");
      for (let i = 0; i < 8; i++) appendEntries(db, stream, [line(stream.slice(4), `o${i}`, `舊 ${"z".repeat(pick(900))}`)]);
    }
    db.exec("UPDATE entries SET okey = NULL");
  });
  db.close();
  db = connect(file);
  tx(db, () => {
    for (const stream of BOTS_STREAMS) {
      const botId = stream.slice(4);
      const objects = 4 + pick(9);
      for (let i = 0; i < count; i++) {
        const roll = rnd();
        // Some objects only early, some only late, most all the way.
        const id = roll < 0.04 ? `early${pick(2)}` : i > count * 0.8 && roll < 0.2 ? `late${pick(3)}` : i < count / 4 && roll < 0.2 ? "early9" : `o${pick(objects)}`;
        const shape = rnd();
        const text = shape < 0.12 ? `short ${i}` : shape < 0.9 ? `${id} ${"訊x".repeat(400 + id.length * 150)} ${i}` : `new ${i} ${String.fromCharCode(97 + pick(26)).repeat(500 + pick(3000))}`;
        appendEntries(db, stream, [line(botId, id, huge && i === count - 30 ? "H".repeat(150_000) : text)]);
      }
    }
    for (const id of LIVE) db.prepare("INSERT INTO bots (botId) VALUES (?)").run(id);
    ensureStream(db, SRV, "s1");
    for (let i = 0; i < count; i++) {
      const roll = rnd();
      // B4 and B5 are written early only, GONE is no bot.
      const id = roll < 0.05 ? "GONE" : i < 20 && roll < 0.5 ? LIVE[4 + pick(2)] : LIVE[pick(4)];
      if (rnd() < 0.05) appendEntries(db, SRV, [{ kind: "settings.updated", body: { settings: settingsView({}) } }]);
      else appendEntries(db, SRV, [{ kind: "bot.updated", body: { bot: view(id, i) } }]);
    }
  });
  db.close();
  return file;
}

const all = (db: Db, stream: string, from: number): Entry[] => readEntries(db, stream, from, { maxEntries: 1e6, maxBytes: 1e9 }).entries;
const rows = (db: Db, stream: string, from = 0) =>
  db.prepare("SELECT seq, logId, hlc, kind, body, slot, hash, okey, base FROM entries WHERE stream = ? AND seq > ? ORDER BY seq").all(stream, from);
const noPause = async () => undefined;

async function prune(db: Db, over: Partial<PruneDeps>, writerOptions: WriterOptions = {}): Promise<void> {
  const writer = new Writer(db, writerOptions);
  try {
    await pruneInBackground({ minDbBytes: 0, recurring: true, pause: noPause, submit: (command) => writer.submit(command), ...over });
  } finally {
    await writer.close();
  }
}

/** The eviction as it was before 2026-12-24 (every kept row looked at, 200 entries a step), on a copy of the same log. */
function oldEvict(db: Db, stream: string, cut: number, written: Entry[]): number {
  let rewrites = 0;
  for (let tail = readStream(db, stream)!.tail; tail < cut; tail = readStream(db, stream)!.tail) {
    const to = Math.min(cut, tail + 200);
    tx(db, () => {
      const hanging = db.prepare("SELECT okey, base, min(seq) AS first FROM entries WHERE stream = ? AND okey IS NOT NULL AND seq > ? AND base IS NOT NULL AND base <= ? GROUP BY okey, base").all(stream, to, to);
      for (const item of hanging) {
        const first = Number(item.first);
        db.prepare("UPDATE entries SET body = ?, base = NULL WHERE stream = ? AND seq = ?").run(canonicalJson(written[first - 1].body), stream, first);
        db.prepare("UPDATE entries SET base = ? WHERE stream = ? AND okey = ? AND base = ? AND seq > ?").run(first, stream, item.okey!, item.base!, first);
        rewrites++;
      }
      db.prepare("DELETE FROM entries WHERE stream = ? AND seq <= ?").run(stream, to);
      db.prepare("UPDATE streams SET tail = ?, tailHash = ? WHERE stream = ?").run(to, written[to - 1].hash, stream);
    });
  }
  return rewrites;
}

/** What `SummaryRows.reconcile` would find: the newest state of each live bot and of the settings. */
function latest(entries: Entry[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const entry of entries) {
    const body = entry.body as { bot?: BotView };
    if (entry.kind === "settings.updated") found.set("settings", canonicalJson(entry.body));
    else if (entry.kind === "bot.updated" && LIVE.includes(body.bot!.id)) found.set(body.bot!.id, canonicalJson(entry.body));
  }
  return found;
}

/** Every kept entry reads as it was written, from every cursor, with a warm reader and with cold ones. */
function readsAsWritten(db: Db, stream: string, written: Entry[], everyCursorCold: boolean): void {
  const row = readStream(db, stream)!;
  expect(verifyStream(db, stream).ok).toBe(true);
  const warm = connect(db.path, true);
  for (let from = row.head; from > row.tail; from--) {
    const read = readEntries(warm, stream, from, { maxEntries: 3, maxBytes: 1e9 });
    expect(read.unreadable).toBeUndefined();
    expect(read.entries).toEqual(written.slice(from - 1, from + 2));
    if (everyCursorCold || from % 17 === 0) {
      const cold = connect(db.path, true);
      expect(all(cold, stream, from)).toEqual(written.slice(from - 1, row.head));
      cold.close();
    }
  }
  warm.close();
}

describe("prune on randomised logs (fixed seed)", () => {
  it("keeps what the old eviction kept, byte for byte, readable from every cursor", async () => {
    let rewrites = 0;
    for (let seed = 1; seed <= 8; seed++) {
      const rnd = random(1000 + seed);
      const count = 150 + Math.floor(rnd() * 250);
      const file = build(seed, count, seed % 3 === 0);
      const db = connect(file);
      const written = new Map(STREAMS.map((stream) => [stream, all(db, stream, 1)]));
      const before = new Map(STREAMS.map((stream) => [stream, rows(db, stream)]));
      const oldCopy = connect(copyOf(db));
      const keepEntries = 10 + Math.floor(rnd() * 90);
      let now = 0;
      await prune(db, {
        keepEntries, minKeepEntries: 3, keepBytes: seed % 2 ? 1e9 : 40_000 + Math.floor(rnd() * 100_000),
        batchEntries: 1 + Math.floor(rnd() * 60), evictBytes: 1 + Math.floor(rnd() * 60_000), scanSpan: 1 + Math.floor(rnd() * 40),
        clock: () => (now += rnd() * 60),
      });
      for (const stream of BOTS_STREAMS) {
        const { tail, head } = readStream(db, stream)!;
        expect(head).toBe(written.get(stream)!.length);
        expect(head - tail).toBeLessThanOrEqual(keepEntries);
        expect(head - tail).toBeGreaterThanOrEqual(3);
        rewrites += oldEvict(oldCopy, stream, tail, written.get(stream)!);
        expect(rows(db, stream)).toEqual(rows(oldCopy, stream));
        expect(readStream(db, stream)).toEqual(readStream(oldCopy, stream));
        readsAsWritten(db, stream, written.get(stream)!, seed <= 2);
      }
      // `srv:`: the rows above the cut are untouched, and what was only below it is written again, oldest first.
      const srv = written.get(SRV)!;
      const { tail, head } = readStream(db, SRV)!;
      expect(rows(db, SRV).filter((row) => Number(row.seq) <= srv.length)).toEqual(before.get(SRV)!.filter((row) => Number(row.seq) > tail));
      const newest = new Map<string, Entry>();
      for (const entry of srv) newest.set(entry.kind === "bot.updated" ? (entry.body as { bot: BotView }).bot.id : "settings", entry);
      newest.delete("GONE");
      const carried = [...newest.values()].filter((entry) => entry.seq <= tail).sort((x, y) => x.seq - y.seq);
      expect(all(db, SRV, srv.length + 1).map((entry) => [entry.kind, entry.body])).toEqual(carried.map((entry) => [entry.kind, entry.body]));
      expect(head).toBe(srv.length + carried.length);
      expect(latest(all(db, SRV, tail + 1))).toEqual(latest(srv));
      expect(verifyStream(db, SRV).ok).toBe(true);
      db.close();
      oldCopy.close();
    }
    expect(rewrites).toBeGreaterThan(50);
  }, 120_000);

  it.each(["a commit that fails", "a stop"])("%s at any command leaves a log that verifies, and the next run finishes", async (how) => {
    const source = connect(build(99, 70, false));
    const written = new Map(STREAMS.map((stream) => [stream, all(source, stream, 1)]));
    const sizes = { keepEntries: 12, minKeepEntries: 3, keepBytes: 1e9, batchEntries: 9, evictBytes: 30_000, scanSpan: 11 };
    let slow = 0;
    const clock = () => (slow += 40); // the carry goes in several commands
    let at = 1;
    for (let reached = true; reached; at++) {
      const db = connect(copyOf(source));
      let commands = 0;
      reached = false;
      const writerOptions: WriterOptions = how === "a stop"
        ? { onBatch: () => { commands++; } }
        : { beforeCommit: (batch) => { if (batch === at) { reached = true; throw new Error("crash"); } } };
      const stopped = () => { if (how !== "a stop" || commands < at) return false; reached = true; return true; };
      await prune(db, { ...sizes, clock, stopped }, writerOptions).catch(() => undefined);
      for (const stream of STREAMS) expect(verifyStream(db, stream).ok).toBe(true);
      await prune(db, { ...sizes, clock });
      for (const stream of BOTS_STREAMS) {
        const { tail, head } = readStream(db, stream)!;
        expect(head - tail).toBe(12);
        readsAsWritten(db, stream, written.get(stream)!, false);
      }
      expect(verifyStream(db, SRV).ok).toBe(true);
      expect(latest(all(db, SRV, readStream(db, SRV)!.tail + 1))).toEqual(latest(written.get(SRV)!));
      db.close();
    }
    expect(at).toBeGreaterThan(20); // every command of the run was tried
  }, 120_000);
});
