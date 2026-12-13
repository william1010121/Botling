import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgyAcpAdapter, AgyWorkers } from "../../src/core/agent/agy-workers";
import { AGY_WORKER_RETENTION_MS, agyWorkerExited, startAgyWorkerMaintenance, stopAgyWorkerMaintenance } from "../../src/core/agent/agy-worker-storage";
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

function start() {
  vi.useFakeTimers();
  startAgyWorkerMaintenance(owner, data, { books: () => [new Map(), ledger], registered: (_, id) => id === "owned" });
}

function folder(id: string) {
  const config = join(home(id), "config");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "hooks.json"), "{}");
  agyWorkerExited(home(id), id);
  return config;
}

it("retains young, unknown, live, ledger-resumable and registry workers across daily sweeps", () => {
  for (const id of ["young", "live", "resume", "owned", "expired"]) folder(id);
  mkdirSync(home("unknown"));
  ledger.set("resume", ended("resume"));
  ledger.set("live", { ...ended("live"), status: "running" });
  start();
  vi.advanceTimersByTime(120_000);
  expect(existsSync(home("young"))).toBe(true);
  vi.setSystemTime(Date.now() + AGY_WORKER_RETENTION_MS);
  vi.advanceTimersByTime(86_400_000);
  expect(existsSync(home("expired"))).toBe(false);
  for (const id of ["live", "resume", "owned", "unknown"]) expect(existsSync(home(id))).toBe(true);
  stopAgyWorkerMaintenance(owner);
  ledger.clear();
  vi.advanceTimersByTime(2 * 86_400_000);
  expect(existsSync(home("resume"))).toBe(true);
});

it("requires a fresh confirmation after a worker starts again", () => {
  const config = folder("restart");
  const adapter = new AgyAcpAdapter({ command: "", cwd: data, acpHome: profile, sessionId: "test", resume: false },
    () => ({ start() {}, send() {}, answer() {}, async terminate() { return { killed: [], forced: false, alive: true }; } }));
  adapter.start(ended("restart"), "again", fake<RunHandle>({ run: 1, emit() {} }));
  start();
  vi.setSystemTime(Date.now() + AGY_WORKER_RETENTION_MS + 1);
  vi.advanceTimersByTime(120_000);
  expect(existsSync(config)).toBe(true);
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
