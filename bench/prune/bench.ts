// Times the hourly server.db prune on a synthetic database, the code of a base commit against this checkout's (README.md).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BotView } from "../../desktop/src/contract";
import type { StreamId } from "../../desktop/src/protocol";
import { appendEntries, ensureStream } from "../../desktop/src/server/log";
import { pruneInBackground } from "../../desktop/src/server/store/compaction";
import { durabilityGate, openWriterDb } from "../../desktop/src/server/store/connection";
import { migrate, MIGRATIONS } from "../../desktop/src/server/store/schema";
import { openDb } from "../../desktop/src/server/store/sqlite";
import { Writer } from "../../desktop/src/server/store/writer";

const view = (id: string, unread: number): BotView => ({
  id, name: `Bot ${id}`, role: "manager", avatar: "circle", folder: `/work/${id}`, phase: "awake", working: false,
  approvals: 0, unread, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [],
});

/** Bot streams of big objects written again with small changes (diffs and baselines), and an `srv:` stream of whole states. */
function build(file: string): void {
  const db = openDb(file);
  db.exec("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF;");
  migrate(db, MIGRATIONS);
  const lengths = [2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 8000, 8000];
  lengths.forEach((count, s) => {
    const stream = `bot:b${s}` as StreamId;
    db.exec("BEGIN");
    ensureStream(db, stream, "s1");
    for (let i = 0; i < count; i++) {
      const object = (i * 7) % 150;
      const size = object % 10 === 0 ? 40_000 : 3_000 + (object % 7) * 1_000;
      const text = `${String.fromCharCode(97 + (object % 26)).repeat(size)} ${i}`;
      appendEntries(db, stream, [{ kind: "message.updated", body: { botId: `b${s}`, message: { id: `m${object}`, role: "bot", text, time: "2026-12-24T00:00:00.000Z" } } }]);
    }
    db.exec("COMMIT");
  });
  db.exec("BEGIN");
  for (let b = 0; b < 60; b++) db.prepare("INSERT INTO bots (botId) VALUES (?)").run(`B${b}`);
  ensureStream(db, "srv:s1" as StreamId, "s1");
  for (let i = 0; i < 3000; i++) appendEntries(db, "srv:s1" as StreamId, [{ kind: "bot.updated", body: { bot: view(`B${i % 60}`, i) } }]);
  // The user's `bot.updated` rows are about 40 KB (big worker lists): pad with JSON white space, which parses the same.
  db.prepare("UPDATE entries SET body = body || ? WHERE stream = 'srv:s1'").run(" ".repeat(30_000));
  db.exec("CREATE TABLE bench_probe (n INTEGER)");
  db.exec("COMMIT");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
}

/** What is left, apart from the append time of the carried `srv:` copies (their hlc and hash differ between runs). */
function digest(file: string): { kept: string; rows: number } {
  const db = openDb(file, { readOnly: true });
  const hash = createHash("sha256");
  let rows = 0;
  for (const s of db.prepare("SELECT stream, head, tail, CASE WHEN stream LIKE 'srv:%' THEN '' ELSE tailHash || headHash END AS h FROM streams ORDER BY stream").all()) {
    hash.update(JSON.stringify(s));
    const page = db.prepare("SELECT seq, kind, base, okey, body, CASE WHEN stream LIKE 'srv:%' THEN '' ELSE hash END AS h FROM entries WHERE stream = ? AND seq > ? ORDER BY seq LIMIT 200");
    for (let from = 0; ;) {
      const found = page.all(s.stream!, from);
      if (!found.length) break;
      for (const row of found) { hash.update(JSON.stringify(row)); rows++; }
      from = Number(found[found.length - 1].seq);
    }
  }
  db.close();
  return { kept: hash.digest("hex"), rows };
}

const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] ?? 0;
const round = (n: number) => Math.round(n * 10) / 10;

async function measure(file: string, prune: typeof pruneInBackground) {
  const db = openWriterDb(file);
  const batches: Array<{ label: string; ms: number; sql: number; commit: number }> = [];
  const writer = new Writer(db, {
    durability: durabilityGate(db),
    onBatch: (info) => {
      const label = info.labels.find((l) => l.startsWith("prune:"));
      if (label) batches.push({ label, ms: info.ms, sql: info.sqlMs, commit: info.commitMs });
    },
  });
  const delays: number[] = [];
  let done = false;
  // A request arriving every 20 ms or so: how long past that until its small write has committed.
  const requests = (async () => {
    while (!done) {
      const at = performance.now();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await writer.submit((tx) => tx.prepare("INSERT INTO bench_probe (n) VALUES (1)").run(), "tap");
      delays.push(performance.now() - at - 20);
    }
  })();
  const started = performance.now();
  const report = await prune({ minDbBytes: 0, recurring: true, submit: (command, label) => writer.submit(command, label) });
  const total = (performance.now() - started) / 1000;
  done = true;
  await requests;
  await writer.close();
  db.close();
  const by: Record<string, unknown> = {};
  for (const label of ["prune:scan", "prune:evict", "prune:vacuum", "all"]) {
    const set = batches.filter((b) => label === "all" || b.label === label);
    const ms = set.map((b) => b.ms);
    by[label] = { n: set.length, p50: round(percentile(ms, 0.5)), p99: round(percentile(ms, 0.99)), max: round(Math.max(0, ...ms)), maxSql: round(Math.max(0, ...set.map((b) => b.sql))), maxCommit: round(Math.max(0, ...set.map((b) => b.commit))), over30: ms.filter((v) => v > 30).length };
  }
  return {
    totalSeconds: round(total), evicted: report.streams.reduce((n, s) => n + s.evicted, 0), carried: report.streams.reduce((n, s) => n + s.carried, 0),
    failed: report.failed, batches: by,
    requestDelayMs: { n: delays.length, p50: round(percentile(delays, 0.5)), p99: round(percentile(delays, 0.99)), max: round(Math.max(...delays)) },
  };
}

export async function bench(base: string, desktopDir: string): Promise<void> {
  const dir = join(desktopDir, ".cache", "bench-prune");
  const beforeLog = join(desktopDir, "src/server/log/__before_log_store.ts");
  const beforeCompaction = join(desktopDir, "src/server/store/__before_compaction.ts");
  const show = (path: string) => execFileSync("git", ["show", `${base}:desktop/${path}`], { cwd: desktopDir, encoding: "utf8", maxBuffer: 1 << 24 });
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(beforeLog, show("src/server/log/log-store.ts"));
    writeFileSync(beforeCompaction, show("src/server/store/compaction.ts").replace("\"../log/log-store\"", "\"../log/__before_log_store\""));
    const old = (await import(/* @vite-ignore */ beforeCompaction)) as { pruneInBackground: typeof pruneInBackground };
    const seed = join(dir, "seed.db");
    build(seed);
    console.log(`BENCH synthetic server.db ${Math.round(statSync(seed).size / 1048576)} MiB`);
    for (const [name, prune] of [["before", old.pruneInBackground], ["after", pruneInBackground]] as const) {
      const file = join(dir, `${name}.db`);
      copyFileSync(seed, file);
      const result = await measure(file, prune);
      console.log(`BENCH ${name} ${JSON.stringify({ ...result, ...digest(file) })}`);
    }
  } finally {
    rmSync(beforeLog, { force: true });
    rmSync(beforeCompaction, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}
