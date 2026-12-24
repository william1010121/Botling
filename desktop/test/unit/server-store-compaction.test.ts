// The one-time prune + VACUUM of an oversized server.db (src/server/store/compaction.ts). The prune runs in the background
// after botlingd is up, as many short writer commands (it must never hold up a start: the install script waits 120 s for
// `healthy`); the VACUUM runs at the first start after it. Old entries leave by the log's own eviction (the chain still
// verifies, readers behind the tail get a snap), the read models stay whole, the latest bot.updated / settings.updated
// of the `srv:` stream stay available to `SummaryRows.reconcile`, it runs once, a stop or crash keeps the log whole, and
// a low disk skips the VACUUM.
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BotView } from "../../src/contract";
import { settingsView } from "../../src/core/settings";
import { GENESIS_HASH, type StreamId } from "../../src/protocol";
import { appendEntries, ensureStream, LogHub, readEntries, readSnap, readStream, verifyStream, type AppendItem } from "../../src/server/log";
import { evictEntries, REBASE_HANGING_SQL } from "../../src/server/log/log-store";
import { Botlingd } from "../../src/server/botlingd";
import type { BotlingdOptions } from "../../src/server/botlingd-config";
import { pauseFor, pruneInBackground, PRUNED_KEY, runStartupVacuum, startBackgroundPrune, VACUUMED_KEY, type CompactionOptions, type PruneDeps, type PruneReport } from "../../src/server/store/compaction";
import { LATEST_SCHEMA_VERSION, listBackups, migrate, MIGRATIONS, openServerStore, schemaVersion, Writer, type Db, type WriterOptions } from "../../src/server/store";
import { openDb } from "../../src/server/store/sqlite";
import { botlingdEnv, testRoot } from "../botlingd-harness";
import { desktop, until } from "../helpers";
import { FakeFe, message } from "./server-log-helpers";

const A = "bot:alpha" as StreamId;
const B = "bot:beta" as StreamId;
const SRV = "srv:s1" as StreamId;
const dirs: string[] = [];
const dbs: Db[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const diffStorageSchema = MIGRATIONS.filter(({ version }) => version <= 15);
const upgradeFrom14 = MIGRATIONS.filter(({ version }) => version > 14).map(({ version }) => version);
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  for (const db of dbs.splice(0)) if (db.isOpen) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function open(migrations = MIGRATIONS): { db: Db; file: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "botling-compact-"));
  dirs.push(dir);
  const file = join(dir, "server.db");
  const db = openDb(file);
  dbs.push(db);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA foreign_keys = ON;");
  migrate(db, migrations);
  return { db, file, dir };
}

function tx<T>(db: Db, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = run();
    db.exec("COMMIT");
    return out;
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

const view = (id: string, over: Partial<BotView> = {}): BotView => ({
  id, name: `Bot ${id}`, role: "manager", avatar: "circle", folder: `/work/${id}`, phase: "awake", working: false,
  approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [], ...over,
});
const line = (botId: string, id: string, text: string, kind = "message.updated"): AppendItem => ({ kind, body: { botId, message: message(id, text) } });
const botUpdated = (id: string, unread: number): AppendItem => ({ kind: "bot.updated", body: { bot: view(id, { unread }) } });
const BIG = "x".repeat(4000);

/** A bot stream with `count` entries: line l<n> added, then re-sent (a growing state snapshot) over and over. */
function fillBot(db: Db, stream: StreamId, count: number): void {
  const botId = stream.slice(4);
  tx(db, () => {
    ensureStream(db, stream, "s1");
    for (let i = 0; i < count; i++) {
      const id = `l${i % 7}`;
      appendEntries(db, stream, [line(botId, id, `${BIG}${i}`, i < 7 ? "message.added" : "message.updated")]);
    }
  });
}

/**
 * What a v14 file looks like (before diff storage): no `okey`/`base`, schemaVersion 14. The bodies of the rows are not
 * read by the tests that use this, so a stream may hold diffs from the fill (they are never decoded).
 */
function downgradeTo14(db: Db): void {
  db.exec("DROP INDEX entries_by_okey; ALTER TABLE entries DROP COLUMN okey; ALTER TABLE entries DROP COLUMN base;");
  db.prepare("UPDATE meta SET value = '14' WHERE key = 'schemaVersion'").run();
}

const SMALL: CompactionOptions = { minDbBytes: 0, keepEntries: 20, keepBytes: 1e9, minKeepEntries: 5, minReclaimBytes: 1, headroomBytes: 0, freeBytes: () => 1e12 };
const table = (db: Db, name: string) => db.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all();
const noPause = async () => undefined;
const marked = (db: Db, key: string) => db.prepare("SELECT 1 FROM meta WHERE key = ?").get(key) !== undefined;

interface Run { report: PruneReport; commands: number }

/** Runs the background prune on `db` through a writer (the way botlingd does), with no pause between commands. */
async function prune(db: Db, over: Partial<PruneDeps> = {}, writerOptions: WriterOptions = {}): Promise<Run> {
  const writer = new Writer(db, writerOptions);
  try {
    const report = await pruneInBackground({ ...SMALL, submit: (command) => writer.submit(command), pause: noPause, ...over });
    return { report, commands: report.commands };
  } finally {
    await writer.close();
  }
}

describe("prune: the old entries of each own stream go by eviction", () => {
  it("moves the tail up so the newest keepEntries stay, the chain still verifies and the read models are untouched", async () => {
    const { db } = open();
    fillBot(db, A, 80);
    fillBot(db, B, 12); // already short: nothing to evict
    const before = { messages: table(db, "messages"), bots: table(db, "bots"), cards: table(db, "cards") };
    const headHash = readStream(db, A)!.headHash;
    const { report } = await prune(db);
    expect(report).toMatchObject({ ran: true, failed: [], stopped: false });
    const row = readStream(db, A)!;
    expect(row).toMatchObject({ head: 80, tail: 60, headHash });
    expect(readStream(db, B)).toMatchObject({ head: 12, tail: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM entries WHERE stream = ?").get(A)!.n).toBe(20);
    expect(db.prepare("SELECT min(seq) AS n FROM entries WHERE stream = ?").get(A)!.n).toBe(61);
    expect(verifyStream(db, A).ok).toBe(true);
    expect(verifyStream(db, B).ok).toBe(true);
    const all = readEntries(db, A, 61, { maxEntries: 100, maxBytes: 1e9 }).entries;
    expect(all).toHaveLength(20);
    expect(table(db, "messages")).toEqual(before.messages);
    expect(table(db, "bots")).toEqual(before.bots);
    expect(table(db, "cards")).toEqual(before.cards);
    expect(before.messages.length).toBe(14); // 7 lines in each of the two bots
  });

  it("keeps fewer entries when they are big (keepBytes) but never fewer than minKeepEntries", async () => {
    const { db } = open();
    fillBot(db, A, 80);
    await prune(db, { keepEntries: 50, keepBytes: 18000, minKeepEntries: 2 });
    expect(readStream(db, A)!.head - readStream(db, A)!.tail).toBe(4);
    const second = open();
    fillBot(second.db, A, 80);
    await prune(second.db, { keepEntries: 50, keepBytes: 1, minKeepEntries: 7 });
    expect(readStream(second.db, A)!.head - readStream(second.db, A)!.tail).toBe(7);
  });

  it("only touches own streams: a followed (live) stream's row and entries stay", async () => {
    const { db } = open();
    fillBot(db, A, 40);
    db.prepare("INSERT INTO streams (stream, owner, logId, head, headHash, state, tail, tailHash) VALUES ('bot:peer', 'other', 'lid', 40, 'h40', 'live', 0, ?)").run(GENESIS_HASH);
    for (let seq = 1; seq <= 40; seq++) db.prepare("INSERT INTO entries (stream, seq, logId, hlc, kind, body, hash) VALUES ('bot:peer', ?, 'lid', '{}', 'turn.delta', '{}', ?)").run(seq, `h${seq}`);
    await prune(db);
    expect(readStream(db, "bot:peer")).toMatchObject({ tail: 0, head: 40, state: "live" });
    expect(db.prepare("SELECT count(*) AS n FROM entries WHERE stream = 'bot:peer'").get()!.n).toBe(40);
    expect(readStream(db, A)!.tail).toBe(20);
  });

  it("a reader at the tail still gets entries; one behind it gets a snap whose messages are all there (catch-up before the tail)", async () => {
    const { db, file } = open();
    fillBot(db, A, 80);
    const early = readEntries(db, A, 1, { maxEntries: 80, maxBytes: 1e9 }).entries;
    await prune(db);
    const writer = new Writer(db);
    const hub = new LogHub({ submit: (command) => writer.submit(command), openReader: () => { const r = openDb(file, { readOnly: true }); dbs.push(r); return r; } });
    try {
      const row = readStream(db, A)!;
      const atTail = new FakeFe("tail");
      atTail.forceCursor(A, { logId: row.logId, seq: row.tail }, early[row.tail - 1].hash);
      await hub.attach(atTail.receive).sub(A, atTail.cursor(A));
      expect(atTail.frames.map((f) => f.t)).toEqual(["batch"]);
      expect(atTail.cursor(A)!.seq).toBe(80);
      const behind = new FakeFe("behind");
      behind.forceCursor(A, { logId: row.logId, seq: 10 }, early[9].hash);
      await hub.attach(behind.receive).sub(A, behind.cursor(A));
      expect(behind.frames.map((f) => f.t)).toEqual(["snap"]);
      expect(behind.cursor(A)!.seq).toBe(80);
      for (const fe of [atTail, behind]) expect(fe.violations).toEqual([]);
      const snap = readSnap(db, A)!.frame.view as { messages: Array<{ id: string }> };
      expect(snap.messages.map((m) => m.id).sort()).toEqual(["l0", "l1", "l2", "l3", "l4", "l5", "l6"]);
      tx(db, () => appendEntries(db, A, [line("alpha", "l1", "later")]));
      expect(verifyStream(db, A).ok).toBe(true);
    } finally {
      hub.close();
      await writer.close();
    }
  });
});

describe("prune: many short commands, never one long transaction", () => {
  it("evicts at most batchEntries per command and uses many commands", async () => {
    const { db } = open();
    fillBot(db, A, 240); // cut 220
    const tails: number[] = [];
    const writer = new Writer(db);
    try {
      const report = await pruneInBackground({
        ...SMALL, batchEntries: 25, pause: noPause,
        submit: async (command) => { const out = await writer.submit(command); tails.push(readStream(db, A)!.tail); return out; },
      });
      expect(report).toMatchObject({ ran: true, failed: [], stopped: false });
    } finally { await writer.close(); }
    const steps = tails.map((tail, index) => tail - (index ? tails[index - 1] : 0));
    expect(Math.max(...steps)).toBeLessThanOrEqual(25);
    expect(steps.filter((step) => step > 0).length).toBeGreaterThanOrEqual(9); // 220 in steps of at most 25
    expect(readStream(db, A)!.tail).toBe(220);
    expect(verifyStream(db, A).ok).toBe(true);
  });

  it("other writes get in between: an append that arrives mid-prune chains on, and the chain verifies", async () => {
    const { db } = open();
    fillBot(db, A, 120);
    const writer = new Writer(db);
    let appended = 0;
    try {
      const report = await pruneInBackground({
        ...SMALL, batchEntries: 10, submit: (command) => writer.submit(command),
        pause: async () => { appended++; await writer.submit((tx2) => appendEntries(tx2, A, [line("alpha", "l1", `during ${appended}`)])); },
      });
      expect(report.failed).toEqual([]);
    } finally { await writer.close(); }
    expect(appended).toBeGreaterThan(3);
    const row = readStream(db, A)!;
    expect(row.head).toBe(120 + appended);
    expect(row.tail).toBe(100); // the cut was planned at head 120 (keep 20)
    expect(verifyStream(db, A).ok).toBe(true);
  });

  it("reports the streams it changed, so readers behind the new tail get a snap", async () => {
    const { db } = open();
    fillBot(db, A, 80);
    fillBot(db, B, 12);
    const changed: string[] = [];
    await prune(db, { changed: (stream) => changed.push(stream) });
    expect(changed).toEqual([A]);
  });
});

describe("prune: each command sized by time and bytes, so it never holds the event loop for long", () => {
  /** The entries each eviction command took, and the last command times the pauses were given. */
  async function steps(over: Partial<PruneDeps>): Promise<{ taken: number[]; rests: number[] }> {
    const { db } = open();
    fillBot(db, A, 520); // cut 500
    const taken: number[] = [];
    const rests: number[] = [];
    const writer = new Writer(db);
    let tail = 0;
    try {
      const report = await pruneInBackground({
        ...SMALL, pause: async (ms) => { rests.push(ms!); },
        submit: async (command) => {
          const out = await writer.submit(command);
          const now = readStream(db, A)!.tail;
          if (now > tail) { taken.push(now - tail); tail = now; }
          return out;
        },
        ...over,
      });
      expect(report.failed).toEqual([]);
    } finally { await writer.close(); }
    expect(tail).toBe(500);
    expect(verifyStream(db, A).ok).toBe(true);
    return { taken, rests };
  }
  /** Every command looks as if it took `ms`: the clock is read once when it starts and once after its commit. */
  const takes = (ms: number) => { let reads = 0; let now = 0; return () => { if (reads++ % 2) now += ms; return now; }; };

  it("grows while commands are quick, up to batchEntries, and shrinks to one entry while they are slow", async () => {
    const quick = await steps({ clock: takes(1), batchEntries: 80 });
    expect(quick.taken.slice(0, 5)).toEqual([10, 20, 40, 80, 80]);
    const slow = await steps({ clock: takes(400) });
    expect(slow.taken.slice(0, 4)).toEqual([10, 8, 8, 8]); // never under the floor
    expect(slow.rests[0]).toBe(400); // the pause follows the command's time
    const onTarget = await steps({ clock: takes(20) });
    expect(new Set(onTarget.taken)).toEqual(new Set([10]));
  });

  it("stops at evictBytes of body, and a larger entry goes alone", async () => {
    const two = await steps({ clock: takes(1), evictBytes: 9_000 }); // each entry is a little over 4 000 bytes
    expect(Math.max(...two.taken)).toBe(2);
    const one = await steps({ clock: takes(400), evictBytes: 1 }); // the byte cap goes under the floor
    expect(new Set(one.taken)).toEqual(new Set([1]));
  });

  it("rests three times as long as the last command, never under 50 ms nor over 250", () => {
    expect([pauseFor(0), pauseFor(30), pauseFor(60), pauseFor(5_000)]).toEqual([50, 90, 180, 250]);
  });
});

describe("prune: the srv: state is carried in several commands", () => {
  const BOTS = Array.from({ length: 12 }, (_, i) => `B${i}`);
  function fill(db: Db): void {
    tx(db, () => {
      for (const id of BOTS) db.prepare("INSERT INTO bots (botId) VALUES (?)").run(id);
      ensureStream(db, SRV, "s1");
      for (const id of BOTS) appendEntries(db, SRV, [botUpdated(id, 1)]);
      appendEntries(db, SRV, [{ kind: "settings.updated", body: { settings: settingsView({}) } }]);
      for (let i = 0; i < 30; i++) appendEntries(db, SRV, [botUpdated("B0", 2)]);
    });
  }
  const states = (db: Db, id: string) => db.prepare("SELECT body FROM entries WHERE stream = ? AND kind = 'bot.updated' ORDER BY seq").all(SRV)
    .map((row) => (JSON.parse(String(row.body)) as { bot: BotView }).bot).filter((bot) => bot.id === id).map((bot) => bot.unread);
  const slowClock = () => { let now = 0; return () => (now += 400); };

  it("an update that arrives between two of them wins over the old copy still to be written", async () => {
    const { db } = open();
    fill(db);
    const writer = new Writer(db);
    let arrived = false;
    try {
      const report = await pruneInBackground({
        ...SMALL, clock: slowClock(), submit: (command) => writer.submit(command),
        pause: async () => {
          const carried = readStream(db, SRV)!.head > 43;
          if (arrived || !carried) return;
          arrived = true;
          await writer.submit((tx2) => appendEntries(tx2, SRV, [botUpdated("B11", 99), { kind: "settings.updated", body: { settings: settingsView({}) } }]));
        },
      });
      expect(report.failed).toEqual([]);
    } finally { await writer.close(); }
    expect(arrived).toBe(true);
    expect(states(db, "B11")).toEqual([99]);
    for (const id of BOTS.slice(1, 11)) expect(states(db, id)).toEqual([1]);
    expect(db.prepare("SELECT count(*) AS n FROM entries WHERE stream = ? AND kind = 'settings.updated'").get(SRV)!.n).toBe(1);
    expect(verifyStream(db, SRV).ok).toBe(true);
  });

  it("stopped between two of them: nothing is evicted, and the next run keeps every bot's latest state", async () => {
    const { db } = open();
    fill(db);
    const stopped = await prune(db, { clock: slowClock(), stopped: () => readStream(db, SRV)!.head > 43 });
    expect(stopped.report.stopped).toBe(true);
    expect(readStream(db, SRV)!.tail).toBe(0);
    expect(readStream(db, SRV)!.head).toBeLessThan(43 + 11);
    const next = await prune(db);
    expect(next.report.failed).toEqual([]);
    expect(readStream(db, SRV)!.tail).toBeGreaterThan(0);
    for (const id of BOTS.slice(1)) expect(states(db, id)).toEqual([1]);
    expect(verifyStream(db, SRV).ok).toBe(true);
  });

  it("a diff below the cut leaves the stream as it is, with nothing written", async () => {
    const { db } = open();
    fill(db);
    db.prepare("UPDATE entries SET okey = 'b:B0', base = 1 WHERE stream = ? AND seq = 18").run(SRV);
    const { report } = await prune(db, { scanSpan: 5 });
    expect(report.failed).toEqual([SRV]);
    expect(readStream(db, SRV)).toMatchObject({ tail: 0, head: 43 });
  });
});

describe("eviction of diff rows: the same rows are kept and rewritten as when every kept row was looked at", () => {
  /** The query `evictEntries` used before: every hanging diff above `to`, grouped by its baseline. */
  const EVERY_ROW = "SELECT okey, base, min(seq) AS first FROM entries WHERE stream = ? AND okey IS NOT NULL AND seq > ? AND base IS NOT NULL AND base <= ? GROUP BY okey, base";
  const rows = (db: Db) => db.prepare("SELECT seq, base, okey, body, hash FROM entries WHERE stream = ? ORDER BY seq").all(A);

  function fill(db: Db): void {
    tx(db, () => {
      ensureStream(db, A, "s1");
      // Objects written often and rarely, one only early, one only late; big bodies that change a little, so diffs.
      for (let i = 0; i < 90; i++) {
        const id = i === 2 || i === 80 ? "rare" : i === 1 ? "early" : i > 70 && i % 5 === 0 ? "late" : `l${i % 3}`;
        appendEntries(db, A, [line("alpha", id, i % 23 === 22 ? `new ${"y".repeat(4000 + i)}` : `${BIG}${i}`)]);
      }
    });
  }

  it("rewrites exactly the first hanging diff of each object, at every cut", () => {
    const { db } = open();
    fill(db);
    let rewrites = 0;
    for (let to = 1; to < 90; to++) {
      const expected = db.prepare(EVERY_ROW).all(A, to, to).map((row) => Number(row.first)).sort((x, y) => x - y);
      const before = new Map(rows(db).map((row) => [Number(row.seq), row.base]));
      db.exec("BEGIN IMMEDIATE");
      evictEntries(db, A, to);
      const after = rows(db);
      // Every diff that stayed hangs on a whole body that stayed (the rows after a rewritten one moved onto it).
      expect(after.filter((row) => row.base !== null && !after.some((other) => other.seq === row.base && other.base === null))).toEqual([]);
      const made = after.filter((row) => row.base === null && before.get(Number(row.seq)) !== null).map((row) => Number(row.seq));
      expect(made).toEqual(expected);
      expect(verifyStream(db, A).ok).toBe(true);
      db.exec("ROLLBACK");
      rewrites += expected.length;
    }
    expect(rewrites).toBeGreaterThan(100);
  });

  it("in many small steps or in one, the kept entries read back the same", () => {
    const { db } = open();
    fill(db);
    const read = () => readEntries(db, A, 61, { maxEntries: 100, maxBytes: 1e9 });
    const before = read().entries;
    for (let to = 1; to <= 60; to += 4) tx(db, () => evictEntries(db, A, to));
    tx(db, () => evictEntries(db, A, 60));
    expect(read()).toMatchObject({ entries: before });
    expect(read().unreadable).toBeUndefined();
    expect(verifyStream(db, A).ok).toBe(true);
  });
});

describe("prune: the srv: stream keeps the latest state SummaryRows.reconcile reads", () => {
  function fillSrv(db: Db): void {
    tx(db, () => {
      db.prepare("INSERT INTO bots (botId) VALUES ('B1'), ('B2')").run();
      ensureStream(db, SRV, "s1");
      appendEntries(db, SRV, [botUpdated("B2", 7), { kind: "settings.updated", body: { settings: settingsView({}) } }, botUpdated("GONE", 1)]);
      for (let i = 0; i < 60; i++) appendEntries(db, SRV, [botUpdated("B1", i)]);
    });
  }
  const latest = (db: Db) => {
    const found = new Map<string, unknown>();
    for (const row of db.prepare("SELECT kind, body FROM entries WHERE stream = ? AND kind IN ('bot.updated', 'settings.updated') ORDER BY seq").all(SRV)) {
      const body = JSON.parse(String(row.body)) as { bot?: BotView; settings?: unknown };
      if (row.kind === "bot.updated") found.set(body.bot!.id, body.bot); else found.set("settings", body.settings);
    }
    return found;
  };

  it("writes the latest bot.updated of each live bot and settings.updated at the head before evicting below them", async () => {
    const { db } = open();
    fillSrv(db);
    const before = latest(db);
    const { report } = await prune(db, { scanSpan: 7 }); // the scan is several commands
    expect(report.streams.find((s) => s.stream === SRV)).toMatchObject({ evicted: 43, carried: 2 });
    const after = latest(db);
    expect(after.get("B1")).toEqual(before.get("B1"));
    expect(after.get("B2")).toEqual(before.get("B2")); // its only entry was below the cut
    expect(after.get("settings")).toEqual(before.get("settings"));
    expect(after.has("GONE")).toBe(false); // a bot no longer in `bots` is not carried
    expect(verifyStream(db, SRV).ok).toBe(true);
    const row = readStream(db, SRV)!;
    expect(row.head).toBe(65);
    expect(row.tail).toBe(43);
  });

  it("carries a bot.updated an older build wrote, leaving out what this build's BotView no longer accepts", async () => {
    // The user's server.db (2026-12-18): two Workflow sub bots last updated before Workflow mode was removed
    // (bdac79ee6) kept `graphicModeBlocked: "planning"` and the `workflow` / `workflowProgress` keys, so every
    // hourly prune failed on the srv: stream ("left as it is"). Stored as written then: the body is set in place.
    const { db } = open();
    fillSrv(db);
    const seq = Number(db.prepare("SELECT seq FROM entries WHERE stream = ? AND kind = 'bot.updated' AND json_extract(body, '$.bot.id') = 'B2'").get(SRV)!.seq);
    const old = { ...view("B2", { unread: 7, role: "bot", graphicMode: false }), graphicModeBlocked: "planning", workflow: { runId: "w1" }, workflowProgress: { done: 1 } };
    db.prepare("UPDATE entries SET body = ? WHERE stream = ? AND seq = ?").run(JSON.stringify({ bot: old }), SRV, seq);
    const { report } = await prune(db);
    expect(report.failed).toEqual([]);
    expect(report.streams.find((s) => s.stream === SRV)).toMatchObject({ evicted: 43, carried: 2 });
    expect(latest(db).get("B2")).toEqual(view("B2", { unread: 7, role: "bot", graphicMode: false }));
    expect(verifyStream(db, SRV).ok).toBe(true);
  });

  it("a newer bot.updated that arrives during the scan wins: the stale copy is not written after it", async () => {
    const { db } = open();
    fillSrv(db);
    const writer = new Writer(db);
    let first = true;
    try {
      await pruneInBackground({
        ...SMALL, scanSpan: 7, submit: (command) => writer.submit(command),
        pause: async () => {
          if (!first) return;
          first = false;
          await writer.submit((tx2) => appendEntries(tx2, SRV, [botUpdated("B2", 99)]));
        },
      });
    } finally { await writer.close(); }
    const states = db.prepare("SELECT body FROM entries WHERE stream = ? AND kind = 'bot.updated' ORDER BY seq").all(SRV)
      .map((row) => (JSON.parse(String(row.body)) as { bot: BotView }).bot).filter((bot) => bot.id === "B2");
    expect(states.map((bot) => bot.unread)).toEqual([99]); // not [99, 7]: the old copy did not follow the newer one
    expect(verifyStream(db, SRV).ok).toBe(true);
  });

  it("a newer settings.updated that arrives during the scan wins too", async () => {
    const { db } = open();
    fillSrv(db);
    const writer = new Writer(db);
    let first = true;
    const fresh = settingsView({});
    try {
      await pruneInBackground({
        ...SMALL, scanSpan: 7, submit: (command) => writer.submit(command),
        pause: async () => {
          if (!first) return;
          first = false;
          await writer.submit((tx2) => appendEntries(tx2, SRV, [{ kind: "settings.updated", body: { settings: fresh } }]));
        },
      });
    } finally { await writer.close(); }
    expect(db.prepare("SELECT count(*) AS n FROM entries WHERE stream = ? AND kind = 'settings.updated'").get(SRV)!.n).toBe(1);
    expect(verifyStream(db, SRV).ok).toBe(true);
  });
});

describe("stop, crash and run once", () => {
  it("writes its marker, and a second run does nothing", async () => {
    const { db } = open();
    fillBot(db, A, 60);
    const first = await prune(db);
    expect(first.report).toMatchObject({ ran: true, failed: [] });
    expect(marked(db, PRUNED_KEY)).toBe(true);
    fillBot(db, B, 60); // history that would be pruned again
    const again = await prune(db);
    expect(again.report).toMatchObject({ ran: false, skipped: "done" });
    expect(readStream(db, B)!.tail).toBe(0);
  });

  it("stopped between commands: no marker, the log is shorter but whole, and the next run finishes", async () => {
    const { db } = open();
    fillBot(db, A, 240);
    let commands = 0;
    const stopped = await prune(db, { batchEntries: 25, stopped: () => commands >= 4 }, { onBatch: () => { commands++; } });
    expect(stopped.report).toMatchObject({ stopped: true });
    expect(marked(db, PRUNED_KEY)).toBe(false);
    const part = readStream(db, A)!;
    expect(part.tail).toBeGreaterThan(0);
    expect(part.tail).toBeLessThan(220);
    expect(verifyStream(db, A).ok).toBe(true);
    const next = await prune(db, { batchEntries: 25 });
    expect(next.report).toMatchObject({ ran: true, stopped: false, failed: [] });
    expect(readStream(db, A)).toMatchObject({ tail: 220, head: 240 });
    expect(verifyStream(db, A).ok).toBe(true);
    expect(marked(db, PRUNED_KEY)).toBe(true);
  });

  it("a writer closed under it (botlingd stopping) ends it quietly, with no marker", async () => {
    const { db } = open();
    fillBot(db, A, 240);
    const writer = new Writer(db);
    let calls = 0;
    const report = await pruneInBackground({
      ...SMALL, batchEntries: 25, pause: noPause,
      submit: (command) => { if (++calls === 4) void writer.close(); return writer.submit(command); },
    });
    expect(report.stopped).toBe(true);
    expect(report.failed).toEqual([]);
    expect(marked(db, PRUNED_KEY)).toBe(false);
    expect(verifyStream(db, A).ok).toBe(true);
  });

  it("leaves a stream as it was when its commit fails, goes on with the others, and the next run finishes the job", async () => {
    const { db } = open();
    fillBot(db, A, 80);
    fillBot(db, B, 80);
    const beforeA = readStream(db, A)!;
    // Batches: 1 the gate, 2 A's plan, 3 A's eviction (killed), 4 B's plan, 5 B's eviction.
    const killed = await prune(db, {}, { beforeCommit: (batch) => { if (batch === 3) throw new Error("killed"); } });
    expect(killed.report.failed).toEqual([A]);
    expect(readStream(db, A)).toEqual(beforeA);
    expect(verifyStream(db, A).ok).toBe(true);
    expect(db.inTransaction).toBe(false);
    expect(readStream(db, B)!.tail).toBe(60); // the other stream went through
    expect(marked(db, PRUNED_KEY)).toBe(false); // not done: it is tried again
    const next = await prune(db);
    expect(next.report.failed).toEqual([]);
    expect(readStream(db, A)).toMatchObject({ tail: 60, head: 80 });
    expect(readStream(db, B)!.tail).toBe(60);
    expect(verifyStream(db, A).ok && verifyStream(db, B).ok).toBe(true);
    expect(marked(db, PRUNED_KEY)).toBe(true);
  });

  it("a process death in the middle (the connection gone) keeps the log whole on the next open", async () => {
    const { db, file } = open();
    fillBot(db, A, 240);
    let commands = 0;
    const writer = new Writer(db);
    await pruneInBackground({
      ...SMALL, batchEntries: 25, pause: noPause, submit: (command) => writer.submit(command), stopped: () => ++commands > 4,
    });
    await writer.close();
    db.close(); // the process dies here
    const reopened = openDb(file);
    dbs.push(reopened);
    expect(verifyStream(reopened, A).ok).toBe(true);
    expect(marked(reopened, PRUNED_KEY)).toBe(false);
    const next = await prune(reopened, { batchEntries: 25 });
    expect(next.report.failed).toEqual([]);
    expect(readStream(reopened, A)).toMatchObject({ tail: 220, head: 240 });
  });
});

/**
 * "Nothing ran in this window" is proved by something that did run after it: a control prune on its own db, started now with
 * `delayMs: ms`, has pruned (the same scheduler, so `ms` of its time have passed). No bare sleep.
 */
async function windowPassed(ms: number): Promise<void> {
  const { db } = open();
  fillBot(db, A, 60);
  const writer = new Writer(db);
  cleanups.push(() => writer.close());
  const control = startBackgroundPrune({ ...SMALL, submit: (command) => writer.submit(command), pause: noPause, delayMs: ms, everyMs: 0 });
  await until(() => readStream(db, A)!.tail > 0, { what: "the control run that ends the window" });
  await control.stop();
}

describe("startBackgroundPrune", () => {
  it("waits delayMs before it starts anything, and stop() before then means it never runs", async () => {
    const { db } = open();
    fillBot(db, A, 80);
    const writer = new Writer(db);
    try {
      const started = Date.now();
      let firstCallAt = 0;
      const later = startBackgroundPrune({ ...SMALL, delayMs: 150, pause: noPause, submit: (command) => { firstCallAt ||= Date.now(); return writer.submit(command); } });
      await until(() => marked(db, PRUNED_KEY), { timeout: 5_000, what: "the prune marker" });
      expect(firstCallAt - started).toBeGreaterThanOrEqual(140); // nothing was submitted before delayMs (150), minus timer slack
      await later.stop();
      const earlyStop = open();
      fillBot(earlyStop.db, A, 80);
      const w2 = new Writer(earlyStop.db);
      const never = startBackgroundPrune({ ...SMALL, delayMs: 30, submit: (command) => w2.submit(command) });
      await never.stop();
      await windowPassed(80);
      expect(readStream(earlyStop.db, A)!.tail).toBe(0);
      await w2.close();
    } finally { await writer.close(); }
  });
});

describe("VACUUM (at the first start after the prune)", () => {
  it("does nothing before the prune has finished", () => {
    const { db } = open();
    fillBot(db, A, 200);
    expect(runStartupVacuum(db, SMALL)).toMatchObject({ vacuum: null });
    expect(Number(db.pragma("auto_vacuum"))).toBe(0);
  });

  it("shrinks the file and switches auto_vacuum to INCREMENTAL, and it is done once", async () => {
    const { db, file } = open();
    fillBot(db, A, 400);
    await prune(db, { keepEntries: 10 });
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const before = statSync(file).size;
    expect(Number(db.pragma("auto_vacuum"))).toBe(0);
    const report = runStartupVacuum(db, SMALL);
    expect(report.vacuum).toBe("done");
    expect(Number(db.pragma("auto_vacuum"))).toBe(2);
    expect(Number(db.pragma("freelist_count"))).toBe(0);
    expect(statSync(file).size).toBeLessThan(before / 5);
    expect(db.pragma("integrity_check")).toBe("ok");
    expect(verifyStream(db, A).ok).toBe(true);
    expect(marked(db, VACUUMED_KEY)).toBe(true);
    expect(runStartupVacuum(db, SMALL)).toMatchObject({ vacuum: null });
  });

  it("is skipped with a log line when the disk has no room, and it is retried at the next start", async () => {
    const { db } = open();
    fillBot(db, A, 200);
    await prune(db);
    const lines: string[] = [];
    const lowDisk = runStartupVacuum(db, { ...SMALL, freeBytes: () => 10, log: (text) => lines.push(text) });
    expect(lowDisk.vacuum).toBe("low-disk");
    expect(lines.some((text) => /VACUUM skipped: it needs/.test(text))).toBe(true);
    expect(Number(db.pragma("auto_vacuum"))).toBe(0);
    expect(Number(db.pragma("freelist_count"))).toBeGreaterThan(0);
    expect(marked(db, VACUUMED_KEY)).toBe(false);
    // The data folder's volume needs 3x the result, the temp folder's 1x: either one short is enough to skip.
    const tight = runStartupVacuum(db, { ...SMALL, freeBytes: (path) => (path === db.path.replace(/\/server\.db$/, "") ? 1e12 : 10) });
    expect(tight.vacuum).toBe("low-disk");
    expect(runStartupVacuum(db, SMALL).vacuum).toBe("done");
    expect(Number(db.pragma("freelist_count"))).toBe(0);
  });

  it("a VACUUM that fails, or free space that cannot be read, never stops the start: the file is as it was", async () => {
    const { db } = open();
    fillBot(db, A, 200);
    await prune(db);
    const lines: string[] = [];
    const unknown = runStartupVacuum(db, { ...SMALL, freeBytes: () => { throw new Error("ENOENT: no such temp folder"); }, log: (text) => lines.push(text) });
    expect(unknown.vacuum).toBe("low-disk");
    expect(marked(db, VACUUMED_KEY)).toBe(false);
    // An open transaction makes SQLite refuse the VACUUM (as a full disk or an I/O error would make it fail).
    db.exec("BEGIN");
    const failed = runStartupVacuum(db, { ...SMALL, log: (text) => lines.push(text) });
    db.exec("COMMIT");
    expect(failed.vacuum).toBe("failed");
    expect(lines.some((text) => /VACUUM failed, server\.db is left as it was/.test(text))).toBe(true);
    expect(Number(db.pragma("freelist_count"))).toBeGreaterThan(0);
    expect(db.pragma("integrity_check")).toBe("ok");
    expect(verifyStream(db, A).ok).toBe(true);
    // Not tried again at the next start.
    expect(marked(db, VACUUMED_KEY)).toBe(true);
    expect(runStartupVacuum(db, SMALL)).toMatchObject({ vacuum: null });
  });

  it("openServerStore opens a file whose VACUUM fails", async () => {
    const { db, dir } = open();
    fillBot(db, A, 200);
    await prune(db);
    db.close();
    const lines: string[] = [];
    const store = await openServerStore(dir, { compaction: { ...SMALL, freeBytes: () => { throw new Error("statfs failed"); }, log: (text) => lines.push(text) } });
    try {
      expect(lines.some((text) => /VACUUM skipped: the free space could not be read/.test(text))).toBe(true);
      expect(store.meta(PRUNED_KEY)).toBeDefined();
    } finally {
      await store.close();
    }
  });

  it("is skipped (and not tried again) when little would come back", async () => {
    const { db } = open();
    fillBot(db, A, 10);
    await prune(db);
    const report = runStartupVacuum(db, { ...SMALL, minReclaimBytes: 1e9 });
    expect(report.vacuum).toBe("nothing-to-reclaim");
    expect(Number(db.pragma("auto_vacuum"))).toBe(0);
    expect(marked(db, VACUUMED_KEY)).toBe(true);
  });
});

describe("when it runs at all", () => {
  it("leaves a file under minDbBytes alone, with no marker", async () => {
    const { db } = open();
    fillBot(db, A, 80);
    const { report } = await prune(db, { minDbBytes: 1e12 });
    expect(report).toMatchObject({ ran: false, skipped: "small" });
    expect(readStream(db, A)!.tail).toBe(0);
    expect(db.prepare("SELECT 1 FROM meta WHERE key LIKE 'compaction.%'").get()).toBeUndefined();
  });

  it("is not done on a schema newer than this build knows", async () => {
    const { db } = open();
    fillBot(db, A, 80);
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schemaVersion'").run(String(LATEST_SCHEMA_VERSION + 1));
    const { report } = await prune(db);
    expect(report).toMatchObject({ ran: false, skipped: "schema" });
    expect(readStream(db, A)!.tail).toBe(0);
    expect(runStartupVacuum(db, SMALL)).toMatchObject({ vacuum: null });
  });

  it("openServerStore does not prune and does not VACUUM while the prune is still to do, and opens at once", async () => {
    const { dir, db } = open(diffStorageSchema);
    fillBot(db, A, 400);
    downgradeTo14(db); // apply v15 and later migrations
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    const lines: string[] = [];
    const started = performance.now();
    const store = await openServerStore(dir, { compaction: { ...SMALL, log: (text) => lines.push(text) } });
    try {
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(store.migrated).toEqual(upgradeFrom14);
      expect(store.meta(PRUNED_KEY)).toBeUndefined();
      expect(store.meta(VACUUMED_KEY)).toBeUndefined();
      const reader = store.openReader();
      try {
        expect(readStream(reader, A)).toMatchObject({ tail: 0, head: 400 });
        expect(Number(reader.pragma("auto_vacuum"))).toBe(0);
        expect(lines).toEqual([]); // nothing was pruned or compacted at open
      } finally { reader.close(); }
    } finally {
      await store.close();
    }
  });

  it("openServerStore VACUUMs once the prune is done, before the pre-migration backup, and a fresh file is left alone", async () => {
    const { dir, db } = open(diffStorageSchema);
    fillBot(db, A, 400);
    await prune(db, { keepEntries: 10 });
    downgradeTo14(db);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    const store = await openServerStore(dir, { compaction: SMALL });
    try {
      expect(store.migrated).toEqual(upgradeFrom14);
      expect(store.meta(VACUUMED_KEY)).toBeDefined();
      const backups = listBackups(store.backupsDir, "pre-migration");
      expect(backups).toHaveLength(1);
      // Measure VACUUM in the backup it precedes. Dropping the retired tables later frees new pages.
      const reader = openDb(backups[0], { readOnly: true });
      try {
        expect(schemaVersion(reader)).toBe(14);
        expect(Number(reader.pragma("auto_vacuum"))).toBe(2);
        expect(Number(reader.pragma("freelist_count"))).toBe(0);
      } finally { reader.close(); }
      // The live file keeps incremental auto_vacuum, so the pages freed by the table cleanup can be given back later.
      const live = store.openReader();
      try { expect(Number(live.pragma("auto_vacuum"))).toBe(2); } finally { live.close(); }
    } finally {
      await store.close();
    }
    const fresh = mkdtempSync(join(tmpdir(), "botling-compact-fresh-"));
    dirs.push(fresh);
    const young = await openServerStore(fresh, { compaction: SMALL });
    expect(young.meta(PRUNED_KEY)).toBeUndefined();
    await young.close();
  });
});

describe("a v14 file upgraded to v15 (diff storage): the prune still runs and what it keeps reads back the same", () => {
  it("prunes after the upgrade; the chain verifies, kept entries read back exactly as before, diff rows were rebased", async () => {
    const { dir, db } = open(diffStorageSchema);
    // A real v14 file: whole bodies (short ones, never diffs), no okey/base columns.
    const short = (id: string, i: number): AppendItem => line("alpha", id, `v14 ${i}`, i < 7 ? "message.added" : "message.updated");
    tx(db, () => {
      ensureStream(db, A, "s1");
      for (let i = 0; i < 60; i++) appendEntries(db, A, [short(`l${i % 7}`, i)]);
      db.prepare("INSERT INTO bots (botId) VALUES ('B1'), ('B2')").run();
      ensureStream(db, SRV, "s1");
      appendEntries(db, SRV, [botUpdated("B2", 7), { kind: "settings.updated", body: { settings: settingsView({}) } }]);
      for (let i = 0; i < 40; i++) appendEntries(db, SRV, [botUpdated("B1", i)]);
    });
    downgradeTo14(db);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();

    const store = await openServerStore(dir, { compaction: false });
    try {
      expect(store.migrated).toEqual(upgradeFrom14);
      // After the upgrade the same objects are written again, now as diffs (the bodies are big and change a little).
      await store.submit((tx2) => {
        for (let i = 0; i < 60; i++) appendEntries(tx2, A, [line("alpha", `l${i % 7}`, `${BIG}${i}`)]);
        for (let i = 40; i < 44; i++) appendEntries(tx2, SRV, [botUpdated("B1", i)]);
      });
      const reader = store.openReader();
      let before: ReturnType<typeof readEntries>["entries"];
      let messagesBefore: unknown[];
      try {
        expect(Number(reader.prepare("SELECT count(*) AS n FROM entries WHERE stream = ? AND base IS NOT NULL").get(A)!.n)).toBeGreaterThan(10);
        expect(Number(reader.prepare("SELECT count(*) AS n FROM entries WHERE stream = ? AND base IS NOT NULL").get(SRV)!.n)).toBe(0); // srv: stays whole
        before = readEntries(reader, A, 1, { maxEntries: 500, maxBytes: 1e9 }).entries;
        messagesBefore = table(reader, "messages");
      } finally { reader.close(); }
      expect(before).toHaveLength(120);

      const report = await pruneInBackground({ ...SMALL, batchEntries: 25, scanSpan: 10, pause: noPause, submit: (command) => store.submit(command) });
      expect(report).toMatchObject({ ran: true, failed: [], stopped: false });
      expect(store.meta(PRUNED_KEY)).toBeDefined();
      expect(report.commands).toBeGreaterThan(8);

      const after = store.openReader();
      try {
        const row = readStream(after, A)!;
        expect(row).toMatchObject({ head: 120, tail: 100 });
        expect(verifyStream(after, A).ok).toBe(true);
        const kept = readEntries(after, A, 101, { maxEntries: 500, maxBytes: 1e9 });
        expect(kept.unreadable).toBeUndefined();
        expect(kept.entries).toEqual(before.slice(100)); // bodies, hashes, hlc: all as before the prune
        // Diff rows are still there above the cut, and each object's first kept row is a baseline now.
        const rows = after.prepare("SELECT okey, base, seq FROM entries WHERE stream = ? ORDER BY seq").all(A);
        expect(rows.some((r) => r.base !== null)).toBe(true);
        const first = new Map<string, unknown>();
        for (const r of rows) if (!first.has(String(r.okey))) first.set(String(r.okey), r.base);
        expect([...first.values()].every((base) => base === null)).toBe(true);
        expect(table(after, "messages")).toEqual(messagesBefore);
        // The srv: stream keeps the latest bot.updated of each bot and settings.updated.
        expect(verifyStream(after, SRV).ok).toBe(true);
        const kinds = after.prepare("SELECT kind, json_extract(body, '$.bot.id') AS id FROM entries WHERE stream = ? ORDER BY seq").all(SRV);
        expect(kinds.some((k) => k.kind === "bot.updated" && k.id === "B2")).toBe(true);
        expect(kinds.some((k) => k.kind === "settings.updated")).toBe(true);
        expect(kinds.filter((k) => k.id === "B1").length).toBeGreaterThan(0);
        // The one stream row each: the log keeps appending on the pruned chain.
        await store.submit((tx2) => appendEntries(tx2, A, [line("alpha", "l1", `${BIG}after`)]));
      } finally { after.close(); }
    } finally {
      await store.close();
    }

    // The next start VACUUMs the pruned file; the chains are still whole and the bodies read back.
    const again = await openServerStore(dir, { compaction: SMALL });
    try {
      expect(again.meta(VACUUMED_KEY)).toBeDefined();
      const reader = again.openReader();
      try {
        expect(verifyStream(reader, A).ok).toBe(true);
        expect(verifyStream(reader, SRV).ok).toBe(true);
        expect(readEntries(reader, A, 101, { maxEntries: 500, maxBytes: 1e9 }).unreadable).toBeUndefined();
        expect(reader.pragma("integrity_check")).toBe("ok");
      } finally { reader.close(); }
    } finally {
      await again.close();
    }
  });

  it("a srv: stream with a bot.updated stored as a diff is left as it is (never loses state silently)", async () => {
    const { db } = open();
    fillBot(db, A, 80);
    tx(db, () => {
      db.prepare("INSERT INTO bots (botId) VALUES ('B1')").run();
      ensureStream(db, SRV, "s1");
      for (let i = 0; i < 60; i++) appendEntries(db, SRV, [botUpdated("B1", i)]);
    });
    db.prepare("UPDATE entries SET okey = 'b:B1', base = 1 WHERE stream = ? AND seq = 50").run(SRV); // a row no writer would make
    const lines: string[] = [];
    const { report } = await prune(db, { log: (text) => lines.push(text) });
    expect(report.failed).toEqual([SRV]);
    expect(lines.some((text) => /stored as diffs/.test(text))).toBe(true);
    expect(readStream(db, SRV)!.tail).toBe(0);
    expect(readStream(db, A)!.tail).toBe(60); // the others went on
    expect(marked(db, PRUNED_KEY)).toBe(false);
  });

  it("the rebase query reads the rows that go and seeks the index, never walking the stream", () => {
    const { db } = open();
    fillBot(db, A, 20);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${REBASE_HANGING_SQL}`).all("bot:alpha", 5, "bot:alpha", 5).map((row) => String(row.detail)).join("\n");
    expect(plan).toMatch(/PRIMARY KEY \(stream=\? AND seq<\?\)/); // only the rows up to the cut
    expect(plan).toMatch(/COVERING INDEX entries_by_okey \(stream=\? AND okey=\? AND seq>\?\)/); // one seek per object, no body
  });
});

describe("botlingd: the prune runs after the start, then the next start VACUUMs", () => {
  it("starts with the file as it was, prunes in the background, and the following start compacts it", async () => {
    const root = testRoot("compaction");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const options = (logs: string[], compaction: BotlingdOptions["compaction"]) => ({
      env: botlingdEnv(dataDir, { BOTLING_SERVER_PORT: "off", BOTLING_SERVER_BACKUP_CHECK_MS: "0" }),
      outDir: join(desktop, "out"),
      log: (text: string) => logs.push(text),
      compaction,
    });
    // A server.db that has seen a server: make it, then give a bot stream a long history.
    const made = await Botlingd.start(options([], false));
    const main = made.store.meta("ids.main")!;
    await made.stop();
    const stream = `bot:${main}` as StreamId;
    const seeded = await openServerStore(dataDir, { compaction: false });
    await seeded.submit((db) => {
      ensureStream(db, stream, "s1");
      for (let i = 0; i < 300; i++) appendEntries(db, stream, [line(main, `l${i % 5}`, `${BIG}${i}`, i < 5 ? "message.added" : "message.updated")]);
    });
    const headBefore = await seeded.submit((db) => readStream(db, stream)!.head);
    await seeded.close();

    const logs: string[] = [];
    const daemon = await Botlingd.start(options(logs, { ...SMALL, delayMs: 400, batchEntries: 40 }));
    let stopped = false;
    try {
      // The start returned with nothing pruned yet; the prune follows by itself.
      expect(daemon.store.meta(PRUNED_KEY)).toBeUndefined();
      expect(logs.some((text) => text.includes("started:"))).toBe(true);
      // The run's last act is its "pruned" line, after the marker and after the free pages went back (small steps with a
      // pause each): the marker alone is not the end of the run.
      await until(() => logs.some((text) => /compaction: pruned \d+ streams/.test(text)), { timeout: 30_000, what: "the background prune to finish" });
      expect(daemon.store.meta(PRUNED_KEY)).toBeDefined();
      const reader = daemon.store.openReader();
      try {
        const row = readStream(reader, stream)!;
        expect(row.head).toBeGreaterThanOrEqual(headBefore);
        expect(row.head - row.tail).toBeLessThanOrEqual(40);
        expect(verifyStream(reader, stream).ok).toBe(true);
      } finally { reader.close(); }
      expect(logs.some((text) => /compaction: pruned \d+ streams/.test(text))).toBe(true);
      await daemon.stop();
      stopped = true;
    } finally {
      if (!stopped) await daemon.stop();
    }

    const logs2: string[] = [];
    const again = await Botlingd.start(options(logs2, { ...SMALL, delayMs: 60_000 }));
    try {
      expect(again.store.meta(VACUUMED_KEY)).toBeDefined();
      expect(logs2.some((text) => /compaction: VACUUM took/.test(text))).toBe(true);
    } finally {
      await again.stop();
    }
  }, 120_000);
});

describe("periodic prune: the same eviction, repeated, after the one-time run", () => {
  /** `count` more entries on a stream that exists (a growing state snapshot, re-sent). */
  function grow(db: Db, stream: StreamId, count: number): void {
    const botId = stream.slice(4);
    tx(db, () => { for (let i = 0; i < count; i++) appendEntries(db, stream, [line(botId, `l${i % 7}`, `${BIG}g${i}`, "message.updated")]); });
  }
  const markerValue = (db: Db) => String(db.prepare("SELECT value FROM meta WHERE key = ?").get(PRUNED_KEY)!.value);

  it("evicts what came after the one-time prune, keeps the first marker, and says so in one line", async () => {
    const { db } = open();
    fillBot(db, A, 60);
    await prune(db);                                  // the one-time run: marker
    const first = markerValue(db);
    grow(db, A, 200);
    const lines: string[] = [];
    const { report } = await prune(db, { recurring: true, log: (text) => lines.push(text) });
    expect(report).toMatchObject({ ran: true, failed: [], stopped: false });
    const row = readStream(db, A)!;
    expect(row.head).toBe(260);
    expect(row.head - row.tail).toBeLessThanOrEqual(SMALL.keepEntries!);
    expect(verifyStream(db, A).ok).toBe(true);
    expect(markerValue(db)).toBe(first);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^compaction: periodic prune: 200 old entries evicted from 1 streams/);
  });

  it("a run with nothing to evict logs nothing and writes nothing", async () => {
    const { db } = open();
    fillBot(db, A, 60);
    await prune(db);
    const lines: string[] = [];
    const changes = () => Number(db.prepare("SELECT total_changes() AS n").get()!.n);
    const before = changes();
    const { report } = await prune(db, { recurring: true, log: (text) => lines.push(text) });
    expect(report).toMatchObject({ ran: true, skipped: null, failed: [], streams: [{ stream: A, evicted: 0 }] });
    expect(lines).toEqual([]);
    expect(changes()).toBe(before);
  });

  it("a one-time run (not recurring) still stops at its marker", async () => {
    const { db } = open();
    fillBot(db, A, 60);
    await prune(db);
    grow(db, A, 200);
    expect((await prune(db)).report).toMatchObject({ ran: false, skipped: "done" });
    expect(readStream(db, A)!.tail).toBe(40);
  });

  it("the srv: stream's bot.updated rows are cut to the cap again, and the latest state of each live bot stays", async () => {
    const { db } = open();
    tx(db, () => {
      db.prepare("INSERT INTO bots (botId) VALUES ('B1'), ('B2')").run();
      ensureStream(db, SRV, "s1");
      appendEntries(db, SRV, [botUpdated("B2", 7), { kind: "settings.updated", body: { settings: settingsView({}) } }]);
      for (let i = 0; i < 60; i++) appendEntries(db, SRV, [botUpdated("B1", i)]);
    });
    await prune(db);
    tx(db, () => { for (let i = 60; i < 1_060; i++) appendEntries(db, SRV, [botUpdated("B1", i)]); });
    expect(Number(db.prepare("SELECT count(*) AS n FROM entries WHERE stream = ? AND kind = 'bot.updated'").get(SRV)!.n)).toBeGreaterThan(1_000);
    await prune(db, { recurring: true, scanSpan: 50 });
    const kept = Number(db.prepare("SELECT count(*) AS n FROM entries WHERE stream = ? AND kind = 'bot.updated'").get(SRV)!.n);
    expect(kept).toBeLessThanOrEqual(SMALL.keepEntries! + 2);   // the cap, and the two carried states at the head
    const states = new Map<string, number>();
    for (const row of db.prepare("SELECT body FROM entries WHERE stream = ? AND kind = 'bot.updated' ORDER BY seq").all(SRV)) {
      const bot = (JSON.parse(String(row.body)) as { bot: BotView }).bot;
      states.set(bot.id, bot.unread);
    }
    expect(states.get("B1")).toBe(1_059);
    expect(states.get("B2")).toBe(7);
    expect(verifyStream(db, SRV).ok).toBe(true);
  });

  it("gives the freed pages back in small steps when the file is auto_vacuum INCREMENTAL, and leaves a plain file's free pages for reuse", async () => {
    const { db } = open();
    fillBot(db, A, 400);
    await prune(db, { keepEntries: 10 });
    expect(runStartupVacuum(db, SMALL).vacuum).toBe("done");   // sets auto_vacuum INCREMENTAL
    expect(Number(db.pragma("auto_vacuum"))).toBe(2);
    grow(db, A, 300);
    const lines: string[] = [];
    const first = await prune(db, { recurring: true, reclaimPages: 20, log: (text) => lines.push(text) });
    expect(Number(db.pragma("freelist_count"))).toBe(0);
    expect(first.commands).toBeGreaterThan(4);                  // the pages went back in several short commands
    expect(lines.join("\n")).toMatch(/free pages given back/);
    expect(db.pragma("integrity_check")).toBe("ok");
    expect(verifyStream(db, A).ok).toBe(true);

    const plain = open();
    fillBot(plain.db, A, 400);
    await prune(plain.db, { keepEntries: 10 });
    grow(plain.db, A, 300);
    const free = Number(plain.db.pragma("freelist_count"));
    await prune(plain.db, { recurring: true, reclaimPages: 20 });
    expect(Number(plain.db.pragma("auto_vacuum"))).toBe(0);
    expect(Number(plain.db.pragma("freelist_count"))).toBeGreaterThanOrEqual(free);
  });

  it("at most maxReclaimPages go back in one run", async () => {
    const { db } = open();
    fillBot(db, A, 400);
    await prune(db, { keepEntries: 10 });
    runStartupVacuum(db, SMALL);
    grow(db, A, 300);
    const lines: string[] = [];
    await prune(db, { recurring: true, reclaimPages: 5, maxReclaimPages: 12, log: (text) => lines.push(text) });
    // The prune freed far more than 12 pages; only 12 went back (steps of 5, 5, then 2: never past the budget).
    expect(Number(db.pragma("freelist_count"))).toBeGreaterThan(12);
    expect(lines.join("\n")).toMatch(/, 12 free pages given back/);
  });

  it("startBackgroundPrune repeats every everyMs, and stop() ends it", async () => {
    const { db } = open();
    fillBot(db, A, 60);
    const writer = new Writer(db);
    cleanups.push(() => writer.close());
    const handle = startBackgroundPrune({ ...SMALL, submit: (command) => writer.submit(command), pause: noPause, delayMs: 10, everyMs: 60 });
    await until(() => readStream(db, A)!.tail === 40, { what: "the first run" });
    await writer.submit((tx2) => { for (let i = 0; i < 100; i++) appendEntries(tx2, A, [line("alpha", `l${i % 7}`, `${BIG}r${i}`, "message.updated")]); });
    await until(() => readStream(db, A)!.tail === 140, { what: "the second run, with no restart" });
    await writer.submit((tx2) => { for (let i = 0; i < 100; i++) appendEntries(tx2, A, [line("alpha", `l${i % 7}`, `${BIG}s${i}`, "message.updated")]); });
    await until(() => readStream(db, A)!.tail === 240, { what: "the third run" });
    await handle.stop();
    await writer.submit((tx2) => { for (let i = 0; i < 100; i++) appendEntries(tx2, A, [line("alpha", `l${i % 7}`, `${BIG}t${i}`, "message.updated")]); });
    await windowPassed(300);
    expect(readStream(db, A)!.tail).toBe(240);
  }, 30_000);

  it("everyMs 0 runs once", async () => {
    const { db } = open();
    fillBot(db, A, 60);
    const writer = new Writer(db);
    cleanups.push(() => writer.close());
    const handle = startBackgroundPrune({ ...SMALL, submit: (command) => writer.submit(command), pause: noPause, delayMs: 10, everyMs: 0 });
    await until(() => readStream(db, A)!.tail === 40, { what: "the one run" });
    await handle.stop();
    await writer.submit((tx2) => { for (let i = 0; i < 100; i++) appendEntries(tx2, A, [line("alpha", `l${i % 7}`, `${BIG}u${i}`, "message.updated")]); });
    await windowPassed(200);
    expect(readStream(db, A)!.tail).toBe(40);
  }, 30_000);
});
