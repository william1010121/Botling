import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgyAcpAdapter, AgyWorkers } from "../../src/core/agent/agy-workers";
import { AGY_EXIT_WAL_LIMIT, AGY_WORKER_RETENTION_MS, agyWorkerExited, startAgyWorkerMaintenance, stopAgyWorkerMaintenance } from "../../src/core/agent/agy-worker-storage";
import { agyUsageInProfiles, agyWorkerConversation, agyWorkerUsage } from "../../src/core/agy-usage-db";
import type { HeadHandlers } from "../../src/core/agent/head";
import type { WorkerLedgerRecord, RunHandle } from "../../src/core/worker-core";
import { fake } from "../helpers/typed-fakes";
import { conversation, generation, usage } from "./agy-db-fixture";

let data: string, profile: string;
const home = (id: string) => join(profile, "workers", id);
const connections: ReturnType<typeof conversation>["db"][] = [];
const owner = {};
const ledger = new Map<string, WorkerLedgerRecord>();
const ended = (id: string) => fake<WorkerLedgerRecord>({
  id, engine: "agy", adapter: "agy-acp", run: 1, processes: [], engineData: {}, status: "done", endedAt: Date.now(),
});

beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "agy-storage-"));
  profile = join(data, "agy-acp", "project");
  mkdirSync(profile, { recursive: true });
});
afterEach(() => {
  stopAgyWorkerMaintenance(owner);
  vi.restoreAllMocks();
  vi.useRealTimers();
  ledger.clear();
  for (const db of connections.splice(0)) db.close();
  rmSync(data, { recursive: true, force: true });
});

// Keep the fixture connection open: otherwise SQLite can checkpoint on last close.
function wal(dir: string, session = "session") {
  const { db, add } = conversation(dir, session);
  connections.push(db);
  add(generation({ usage: usage({ input: 123, output: 45 }) }));
  const file = join(dir, "antigravity-acp", "conversations", session + ".db");
  const size = () => statSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0;
  expect(size()).toBeGreaterThan(0);
  return { db, file, size };
}

it.each(["finish", "cancel", "crash", "quit"])("checkpoints every conversation on %s without losing commits", async how => {
  let handlers!: HeadHandlers;
  let reported!: () => void;
  const report = new Promise<void>(resolve => { reported = resolve; });
  const workers = new AgyWorkers({ command: "", cwd: data, acpHome: profile, sessionId: "owner", resume: false },
    () => {}, () => reported(), (config, h) => {
      handlers = h;
      return { config, start() {}, send() {}, answer() {}, async terminate() { return { killed: [], forced: false }; } };
    });
  const { task_id: id } = await workers.tool("app_handoff", { instructions: "check" });
  const a = wal(home(id)), b = wal(home(id), "second");
  writeFileSync(join(dirname(a.file), "broken.db"), "not sqlite");
  if (how === "quit") await workers.close();
  else if (how === "cancel") await workers.cancelTask(id);
  else {
    if (how === "crash") handlers.onExit({ code: 1, signal: null, expected: false, silent: false, stderr: "" });
    else handlers.onItem({ kind: "result", ok: true, text: "finished", error: "", subtype: "end_turn" });
    await report;
  }
  for (const item of [a, b]) {
    expect(item.size()).toBe(0);
    expect(item.db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  }
  expect(agyUsageInProfiles(data, "session")?.total.input).toBe(123);
  if (how !== "quit") await workers.close();
});

it("preserves the usage timestamp fallback and newest conversation across checkpoint", () => {
  const a = wal(home("mtime"), "z-first"), b = wal(home("mtime"), "a-last");
  utimesSync(a.file, 1000, 1000);
  utimesSync(b.file, 2000, 2000);
  agyWorkerExited(home("mtime"), "mtime");
  expect(a.size()).toBe(0);
  expect(b.size()).toBe(0);
  expect(agyWorkerConversation(data, "mtime")?.sessionId).toBe("a-last");
  expect(agyWorkerUsage(data, "mtime")?.calls[0]?.at).toBe(2_000_000);
});

it("leaves a busy WAL recoverable for the next sweep", () => {
  const a = wal(home("busy"));
  a.db.exec("BEGIN IMMEDIATE");
  agyWorkerExited(home("busy"), "busy");
  expect(a.size()).toBeGreaterThan(0);
  a.db.exec("ROLLBACK");
  ledger.set("busy", ended("busy"));
  start();
  vi.advanceTimersByTime(120_000);
  expect(a.size()).toBe(0);
  expect(agyWorkerUsage(data, "busy")?.total.input).toBe(123);
});

it("uses the routed home only once the tree and recorded processes are both gone", async () => {
  let gone = false, started = "same";
  const adapter = new AgyAcpAdapter({ command: "", cwd: data, acpHome: join(data, "staging"), sessionId: "test", resume: false },
    () => ({ config: { acpHome: home("routed") }, start() {}, send() {}, answer() {}, gone: () => gone,
      async terminate() { return { killed: [], forced: true }; } }), { processStartTime: () => started });
  const record = ended("routed");
  record.processes = [{ pid: 42, started }];
  const a = wal(home("routed"));
  adapter.start(record, "go", fake<RunHandle>({ run: 1, emit() {} }));
  expect(await adapter.stop(record)).toEqual({ cleaned: false });
  expect(a.size()).toBeGreaterThan(0);
  gone = true;
  expect(await adapter.cleanup(record)).toEqual({ cleaned: false });
  expect(a.size()).toBeGreaterThan(0);
  started = "reused";
  expect(await adapter.recover(record)).toEqual({ state: "clean" });
  expect(a.size()).toBe(0);
});

it("recovery without a head needs positive process evidence", async () => {
  const adapter = new AgyAcpAdapter({ command: "", cwd: data, acpHome: profile, sessionId: "test", resume: false },
    () => { throw Error("unexpected launch"); }, { processStartTime: () => "reused" });
  const record = ended("recover"), a = wal(home(record.id));
  expect(adapter.recover(record)).toMatchObject({ state: "blocked" });
  expect(a.size()).toBeGreaterThan(0);
  record.processes = [{ pid: 42, started: "prior" }];
  expect(adapter.recover(record)).toEqual({ state: "clean" });
  expect(a.size()).toBe(0);
});

function start(books = (): readonly ReadonlyMap<string, WorkerLedgerRecord>[] | undefined => [new Map(), ledger]) {
  vi.useFakeTimers();
  const log = vi.fn();
  startAgyWorkerMaintenance(owner, data, { books, registered: (_, id) => id === "owned", log });
  return log;
}

function folder(id: string) {
  const config = join(home(id), "config");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "hooks.json"), "{}");
  agyWorkerExited(home(id), id);
  return config;
}

it("retains young, live, ledger-resumable and registry workers across daily sweeps", () => {
  for (const id of ["young", "live", "resume", "owned", "expired"]) folder(id);

  ledger.set("resume", ended("resume"));
  ledger.set("live", { ...ended("live"), status: "running" });
  start();
  vi.advanceTimersByTime(120_000);
  expect(existsSync(home("young"))).toBe(true);
  vi.setSystemTime(Date.now() + AGY_WORKER_RETENTION_MS);
  vi.advanceTimersByTime(86_400_000);
  expect(existsSync(home("expired"))).toBe(false);
  for (const id of ["live", "resume", "owned"]) expect(existsSync(home(id))).toBe(true);
  stopAgyWorkerMaintenance(owner);
  ledger.clear();
  vi.advanceTimersByTime(2 * 86_400_000);
  expect(existsSync(home("resume"))).toBe(true);
});

it("requires a fresh confirmation after a worker starts again", () => {
  const config = folder("restart"), brain = artifact("restart");
  const adapter = new AgyAcpAdapter({ command: "", cwd: data, acpHome: profile, sessionId: "test", resume: false },
    () => ({ start() {}, send() {}, answer() {}, async terminate() { return { killed: [], forced: false, alive: true }; } }));
  adapter.start(ended("restart"), "again", fake<RunHandle>({ run: 1, emit() {} }));
  start();
  vi.setSystemTime(Date.now() + AGY_WORKER_RETENTION_MS + 1);
  vi.advanceTimersByTime(120_000);
  expect(existsSync(config)).toBe(true);
  expect(existsSync(brain)).toBe(true);
});

it("checks the references again on the worker tick and leaves legacy journals alone", () => {
  folder("again");
  start();
  vi.setSystemTime(Date.now() + AGY_WORKER_RETENTION_MS + 1);
  vi.advanceTimersToNextTimer();
  ledger.set("again", ended("again"));
  vi.advanceTimersToNextTimer();
  expect(existsSync(home("again"))).toBe(true);
  ledger.clear();
  writeFileSync(join(profile, "workers.json"), "{}");
  vi.advanceTimersByTime(86_500_000);
  expect(existsSync(home("again"))).toBe(true);
});

it("sweeps only confirmed ended WALs and preserves historical usage and sign-in when pruning", () => {
  const a = wal(home("history")), b = wal(home("pending")), c = wal(home("unconfirmed")), d = wal(home("running"));
  const acp = dirname(dirname(a.file)), token = join(acp, "acp_token.json");
  writeFileSync(token, "fixture");
  mkdirSync(join(acp, "cache"));
  ledger.set("history", ended("history"));
  ledger.set("pending", { ...ended("pending"), cleanup: "pending" });
  ledger.set("unconfirmed", { ...ended("unconfirmed"), recovery: "required" });
  ledger.set("running", { ...ended("running"), status: "running" });
  start();
  vi.advanceTimersByTime(120_000);
  expect(a.size()).toBe(0);
  for (const item of [b, c, d]) expect(item.size()).toBeGreaterThan(0);
  ledger.clear();
  vi.setSystemTime(Date.now() + AGY_WORKER_RETENTION_MS);
  vi.advanceTimersByTime(86_400_000);
  expect(existsSync(join(acp, "cache"))).toBe(false);
  expect(readFileSync(token, "utf8")).toBe("fixture");
  expect(agyWorkerUsage(data, "history")?.total.input).toBe(123);
});

it.each(["agy-acp", "project", "workers", "escape", "antigravity-acp", "conversations", "session.db"])("refuses redirected %s", part => {
  const config = folder("escape");
  const item = wal(home("escape"));
  const original = item.file.slice(0, item.file.lastIndexOf(part) + part.length);
  const moved = join(data, "outside");
  renameSync(original, moved);
  symlinkSync(moved, original);
  agyWorkerExited(home("escape"), "escape");
  start();
  vi.setSystemTime(Date.now() + AGY_WORKER_RETENTION_MS + 1);
  vi.advanceTimersByTime(120_000);
  expect(item.size()).toBeGreaterThan(0);
  if (!["conversations", "session.db"].includes(part)) expect(existsSync(config)).toBe(true);
});

it.each(["-wal", "-shm"])("refuses a symlinked %s even if the main database is safe", suffix => {
  const a = wal(home("redirect"));
  const moved = join(data, "outside");
  renameSync(a.file + suffix, moved);
  symlinkSync(moved, a.file + suffix);
  agyWorkerExited(home("redirect"), "redirect");
  expect(a.size()).toBeGreaterThan(0);
});

it("refuses linked databases and sidecars and never descends through a cache link", () => {
  const a = wal(home("links")), b = wal(home("links"), "other");
  linkSync(a.file, join(data, "external"));
  symlinkSync(join(data, "missing"), b.file + "-journal");
  const cache = join(dirname(dirname(a.file)), "cache"), outside = join(data, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "keep");
  symlinkSync(outside, cache);
  agyWorkerExited(home("links"), "links");
  expect(a.size()).toBeGreaterThan(0);
  expect(b.size()).toBeGreaterThan(0);
  start();
  vi.setSystemTime(Date.now() + AGY_WORKER_RETENTION_MS + 1);
  vi.advanceTimersByTime(120_000);
  expect(existsSync(join(outside, "keep"))).toBe(true);
});

function artifact(id: string) {
  const path = join(home(id), "antigravity-acp", "brain", "session", "scratch", "draft");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "draft");
  return path;
}

function oldSweep() {
  vi.setSystemTime(Date.now() + AGY_WORKER_RETENTION_MS + 1);
  vi.advanceTimersByTime(120_000);
}

it("retires old unmarked trees, including brain, only after the newest nested file expires", () => {
  const first = artifact("orphan"), recent = artifact("recent"), kept = artifact("known"), live = artifact("active");
  const acp = join(home("orphan"), "antigravity-acp");
  const preserved = ["acp_token.json", "conversations/metadata", "conversations/file.db", "conversations/file.db-wal",
    "conversations/file.db-shm", "conversations/file.db-journal"];
  mkdirSync(join(acp, "conversations"));
  for (const path of preserved) writeFileSync(join(acp, path), "keep");
  const tomorrow = new Date(Date.now() + 86_400_000);
  utimesSync(recent, tomorrow, tomorrow);
  ledger.set("known", ended("known"));
  ledger.set("active", { ...ended("active"), status: "running" });
  const log = start();
  vi.advanceTimersByTime(120_000);
  expect(existsSync(first)).toBe(true);
  vi.setSystemTime(Date.now() + AGY_WORKER_RETENTION_MS - 86_400_000);
  vi.advanceTimersByTime(86_400_000);
  expect(existsSync(first)).toBe(false);
  for (const file of [recent, kept, live]) expect(existsSync(file)).toBe(true);
  for (const path of preserved) expect(readFileSync(join(acp, path), "utf8")).toBe("keep");
  expect(log).toHaveBeenCalledTimes(2);
  expect(log).toHaveBeenLastCalledWith(expect.stringContaining("retired=1"));
});

it("checks inactive partner and primary ledgers even after the bot has gone", () => {
  const dir = join(data, "projects", "project");
  mkdirSync(join(dir, "partner-codex"), { recursive: true });
  const primary = artifact("primary"), partner = artifact("partner"), orphan = artifact("free"), owned = artifact("owned");
  for (const [path, id] of [[dir, "primary"], [join(dir, "partner-codex"), "partner"]]) {
    writeFileSync(join(path, "worker-ledger.json"), JSON.stringify({ version: 3, records: [ended(id)] }));
  }
  start(() => undefined);
  oldSweep();
  expect(existsSync(orphan)).toBe(false);
  for (const path of [primary, partner, owned]) expect(existsSync(path)).toBe(true);
});

it("defers retirement for unreadable ledgers or another core's live process registration", () => {
  const dir = join(data, "projects", "project");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "worker-ledger.json");
  writeFileSync(path, "{");
  const brain = artifact("blocked");
  const log = start(() => undefined);
  oldSweep();
  expect(log).toHaveBeenCalledWith(expect.stringContaining("skipped_unsafe=1"));
  expect(existsSync(brain)).toBe(true);
  rmSync(path);
  writeFileSync(join(data, "children.json"), JSON.stringify([{ core: process.pid + 1, pgid: process.pid, started: "fixture" }]));
  vi.advanceTimersByTime(86_400_000);
  expect(existsSync(brain)).toBe(true);
  rmSync(join(data, "children.json"));
  vi.advanceTimersByTime(86_400_000);
  expect(existsSync(brain)).toBe(false);
});

it("rechecks age of the home, not only its contents, and never unlinks SQLite files in caches", () => {
  const config = folder("cache");
  const saved = ["x.db", "x.db-wal", "x.db-shm", "x.db-journal"];
  for (const name of saved) writeFileSync(join(config, name), "keep");
  const fresh = folder("changed");
  const tomorrow = new Date(Date.now() + 86_400_000);
  utimesSync(home("changed"), tomorrow, tomorrow);
  start();
  oldSweep();
  expect(existsSync(fresh)).toBe(true);
  expect(existsSync(join(config, "hooks.json"))).toBe(false);
  for (const name of saved) expect(existsSync(join(config, name))).toBe(true);
});

it("requires endedAt and an ended ACP worker in every member book", () => {
  const missing = wal(home("missing")), other = wal(home("other")), mixed = wal(home("mixed"));
  ledger.set("missing", { ...ended("missing"), endedAt: null });
  ledger.set("other", { ...ended("other"), adapter: "codex-thread" });
  ledger.set("mixed", ended("mixed"));
  const second = new Map<string, WorkerLedgerRecord>([["mixed", { ...ended("mixed"), status: "running" }]]);
  start(() => [ledger, second]);
  vi.advanceTimersByTime(120_000);
  for (const db of [missing, other, mixed]) expect(db.size()).toBeGreaterThan(0);
});

it("defers a WAL at the exit threshold until the sweep", () => {
  const a = wal(home("large"));
  truncateSync(a.file + "-wal", AGY_EXIT_WAL_LIMIT);
  agyWorkerExited(home("large"), "large");
  expect(a.size()).toBe(AGY_EXIT_WAL_LIMIT);
  ledger.set("large", ended("large"));
  const log = start();
  vi.advanceTimersByTime(120_000);
  expect(a.size()).toBe(0);
  expect(agyWorkerUsage(data, "large")?.total.input).toBe(123);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("checkpointed=1"));
});

it("reports one sweep summary, skipping missing and empty WALs and counting busy and unsafe databases", () => {
  const busy = wal(home("many"), "busy"), linked = wal(home("many"), "linked"), good = wal(home("many"), "good");
  busy.db.exec("BEGIN IMMEDIATE");
  linkSync(linked.file + "-wal", join(data, "duplicate"));
  const dir = dirname(good.file);
  for (const name of ["empty.db", "missing.db"]) mkdirSync(join(dir, name));
  writeFileSync(join(dir, "empty.db-wal"), "");
  ledger.set("many", ended("many"));
  const log = start();
  vi.advanceTimersByTime(120_000);
  busy.db.exec("ROLLBACK");
  expect(busy.size()).toBeGreaterThan(0);
  expect(linked.size()).toBeGreaterThan(0);
  expect(good.size()).toBe(0);
  expect(log).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("checkpointed=1 skipped_busy=1 skipped_unsafe=1 retired=0"));
});

it("refuses to checkpoint a run replaced while waiting for group exit", async () => {
  const item = wal(home("same"));
  const adapter = new AgyAcpAdapter({ command: "", cwd: data, acpHome: profile, sessionId: "owner", resume: false },
    () => ({ start() {}, send() {}, answer() {}, async terminate() { return { killed: [], forced: false }; } }));
  const record = ended("same");
  adapter.start(record, "first", fake<RunHandle>({ run: 1, emit() {} }));
  const first = adapter.cleanup(record);
  const second = { ...record, run: 2 };
  adapter.start(second, "second", fake<RunHandle>({ run: 2, emit() {} }));
  expect(await first).toEqual({ cleaned: false });
  expect(item.size()).toBeGreaterThan(0);
  expect(await adapter.cleanup(second)).toEqual({ cleaned: true });
  expect(item.size()).toBe(0);
});

it("keeps the unconfirmed head on close and releases it only after confirmation", async () => {
  let alive = true;
  const item = wal(home("retained"));
  const adapter = new AgyAcpAdapter({ command: "", cwd: data, acpHome: profile, sessionId: "owner", resume: false },
    () => ({ start() {}, send() {}, answer() {}, async terminate() { return { killed: [], forced: true, alive }; } }));
  const record = ended("retained");
  adapter.start(record, "work", fake<RunHandle>({ run: 1, emit() {} }));
  await expect(adapter.close()).rejects.toThrow("cleanup incomplete");
  expect(adapter.holds(record.id)).toBe(true);
  expect(item.size()).toBeGreaterThan(0);
  alive = false;
  await adapter.close();
  expect(item.size()).toBe(0);
});

it("never checkpoints on an empty cleanup or for a non-ACP engine", async () => {
  const adapter = new AgyAcpAdapter({ command: "", cwd: data, acpHome: profile, sessionId: "owner", resume: false },
    () => ({ start() {}, send() {}, answer() {}, async terminate() { return { killed: [], forced: false }; } }));
  const item = wal(home("nothing"));
  await adapter.cleanup(ended("nothing"));
  expect(item.size()).toBeGreaterThan(0);
  const other = { ...ended("nothing"), engine: "codex" as const };
  adapter.start(other, "work", fake<RunHandle>({ run: 1, emit() {} }));
  await adapter.cleanup(other);
  expect(item.size()).toBeGreaterThan(0);
});

it("replaces the previous scheduler and stops the active one on Core shutdown", async () => {
  const { Core } = await import("../../src/core/server");
  const core: InstanceType<typeof Core> = Object.assign(Object.create(Core.prototype), {
    options: { dataDir: data }, bots: new Map(), plugins: { shutdown: async () => {} },
  });
  const item = wal(home("shutdown"));
  ledger.set("shutdown", ended("shutdown"));
  vi.useFakeTimers();
  const index = { books: () => [ledger], registered: () => false, log: vi.fn() };
  startAgyWorkerMaintenance(core, data, index);
  startAgyWorkerMaintenance(core, data, index);
  await core.shutdown();
  vi.advanceTimersByTime(120_000);
  expect(index.log).not.toHaveBeenCalled();
  expect(item.size()).toBeGreaterThan(0);
});

it.each(["workers", "database", "cache"])("refuses a redirected real path at point of use: %s", part => {
  const a = wal(home("guard"));
  const config = folder("discard"), file = join(config, "hooks.json");
  ledger.set("guard", ended("guard"));
  const native = realpathSync.native;
  start();
  vi.setSystemTime(Date.now() + AGY_WORKER_RETENTION_MS + 1);
  vi.advanceTimersToNextTimer();
  const blocked = native(part === "workers" ? join(profile, "workers") : part === "database" ? a.file : file);
  vi.spyOn(realpathSync, "native").mockImplementation(path => path === blocked ? join(data, "redirected") : native(path));
  vi.advanceTimersByTime(120_000);
  if (part === "cache") expect(existsSync(file)).toBe(true);
  else expect(a.size()).toBeGreaterThan(0);
});
