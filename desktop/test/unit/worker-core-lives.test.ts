import { join } from "node:path";
import { tempDir } from "../helpers";
// M7-S83: characterization of the run life-cycle half of WorkerCore (launch, begin, ended, the queued start, the
// slot limit, the report port callbacks). Written on the base commit, before the half moved to worker-core/lives.ts;
// it reads only the shared output (items, saved records, adapter and port calls), so it holds on both sides of the move.
import { describe, expect, it, vi } from "vitest";
import type { HeadItem } from "../../src/core/agent/codex";
import {
  WorkerCore, WorkerLedger, type CoordinatorPort, type RecoverResult, type RunHandle, type WorkerAdapter, type WorkerAdapterKind, type WorkerCoreOptions, type WorkerEvent,
  type WorkerLedgerRecord, type WorkerReport, type WorkerStore,
} from "../../src/core/worker-core";

const normal = (finalText: string | null = null): WorkerEvent => ({ type: "end", end: { how: "normal", finalText, error: null, detail: "success" } });

class MemoryStore implements WorkerStore {
  records: WorkerLedgerRecord[] = [];
  load() { return structuredClone(this.records); }
  save(records: readonly WorkerLedgerRecord[]) { this.records = structuredClone([...records]); }
  get(id: string) { return this.records.find((r) => r.id === id)!; }
}

class FakeAdapter implements WorkerAdapter {
  handles = new Map<string, RunHandle>();
  started: { id: string; run: number; words: string }[] = [];
  failStart: string | null = null;
  recovery: RecoverResult = { state: "clean" };
  onStart?: (handle: RunHandle, record: Readonly<WorkerLedgerRecord>) => void | Promise<void>;
  constructor(readonly kind: WorkerAdapterKind = "claude-process", readonly engine: "claude" | "codex" | "agy" = "claude", readonly steersRunning = true) {}
  start(record: Readonly<WorkerLedgerRecord>, words: string, run: RunHandle) {
    if (this.failStart) throw new Error(this.failStart);
    this.started.push({ id: record.id, run: run.run, words });
    this.handles.set(record.id, run);
    return this.onStart?.(run, record);
  }
  steer() { return true; }
  async stop() { return { cleaned: true }; }
  answer() {}
  recover() { return this.recovery; }
  async close() {}
  emit(id: string, ...events: WorkerEvent[]) { for (const event of events) this.handles.get(id)!.emit(event); }
}

class FakePort implements CoordinatorPort {
  delivered: { report: WorkerReport; text: string }[] = [];
  answer: "taken" | "queued" | "busy" = "taken";
  constructor(readonly ack: "none" | "checkpoint" = "none") {}
  deliver(report: WorkerReport, text: string) { this.delivered.push({ report, text }); return this.answer; }
}

let n = 0;
function setup(over: Partial<WorkerCoreOptions> & { adapter?: FakeAdapter; port?: FakePort } = {}) {
  const adapter = over.adapter ?? new FakeAdapter();
  const port = over.port ?? new FakePort();
  const store = new MemoryStore();
  const items: HeadItem[] = [];
  const core = new WorkerCore({
    store, port, sink: { item: (item) => items.push(item) }, adapters: [adapter], ownerSessionId: () => "coord-session", log: () => {},
    newId: () => `1000000${n % 10}-0000-4000-8000-${String(++n).padStart(12, "0")}`, now: () => 1000, processStartTime: () => "start-time",
    ...over,
  });
  return { core, adapter, port, store, items };
}
const texts = (items: HeadItem[], parent: string) => items.filter((i) => i.kind === "subagentText" && i.parent === parent).map((i: any) => i.text as string);

describe("launch and begin", () => {
  it("a handoff starts run 1 at once: the record is running, the adapter started, the opening items are out", async () => {
    const { core, adapter, store, items } = setup();
    const { task_id, run } = await core.handoff("claude-process", { instructions: "Go", name: "One" });
    expect(run).toBe(1);
    expect(adapter.started).toEqual([{ id: task_id, run: 1, words: "Go" }]);
    expect(store.get(task_id)).toMatchObject({ status: "running", run: 1, report: { state: "none", attempts: 0 } });
    expect(items.map((i) => i.kind)).toEqual(["toolUse", "subagentStarted", "subagentRuntime"]);
    expect(core.running).toEqual([task_id]);
  });

  it("publishes the next segment when recovering the same run after a restart", async () => {
    const { core, store } = setup();
    const { task_id } = await core.handoff("claude-process", { instructions: "Go" });
    const resumed = setup({ store, restarted: () => new Set([task_id]) });
    expect(store.get(task_id)).toMatchObject({ run: 1, status: "interrupted", interruptedBy: "restart" });

    expect(await resumed.core.resumeRun(task_id, "Continue")).toMatchObject({ ok: true, run: 1 });
    expect(store.get(task_id)).toMatchObject({ run: 1, segment: 1, status: "running" });
    expect(resumed.items.find((item) => item.kind === "subagentStarted")).toMatchObject({ id: task_id, execution: { run: 1, segment: 1 } });
  });

  it("a start the adapter refuses is undone: the new worker is forgotten, a follow-up goes back to its last state", async () => {
    const { core, adapter, store } = setup();
    adapter.failStart = "No start now.";
    await expect(core.handoff("claude-process", { instructions: "x" })).rejects.toThrow("No start now.");
    expect(store.records).toEqual([]);
    adapter.failStart = null;
    const { task_id } = await core.handoff("claude-process", { instructions: "y" });
    adapter.emit(task_id, normal("DONE"));
    const before = structuredClone(store.get(task_id));
    adapter.failStart = "Still no.";
    expect(await core.sendToWorker(task_id, "again")).toMatchObject({ ok: false, reason: "Still no." });
    expect(store.get(task_id)).toEqual(before);
  });

  it("events an asynchronous start emits meanwhile are held until it returns, after the opening items", async () => {
    const adapter = new FakeAdapter();
    let release!: () => void;
    adapter.onStart = (handle) => {
      handle.emit({ type: "textWhole", text: "early", phase: null });
      return new Promise<void>((resolve) => { release = resolve; });
    };
    const { core, items } = setup({ adapter });
    const pending = core.handoff("claude-process", { instructions: "Go" });
    await Promise.resolve();
    expect(items).toEqual([]);
    release();
    const { task_id } = await pending;
    expect(items.map((i) => i.kind)).toEqual(["toolUse", "subagentStarted", "subagentRuntime", "subagentText"]);
    expect(texts(items, task_id)).toEqual(["early"]);
  });

  it("a follow-up after the end is run 2, with the report cleared and the first run's events dropped", async () => {
    const { core, adapter, store } = setup();
    const { task_id } = await core.handoff("claude-process", { instructions: "Go" });
    adapter.emit(task_id, normal("first"));
    expect(store.get(task_id)).toMatchObject({ status: "done", run: 1 });
    expect(await core.sendToWorker(task_id, "next")).toEqual({ ok: true, how: "newRun", run: 2 });
    expect(adapter.started.map((s) => [s.run, s.words])).toEqual([[1, "Go"], [2, "next"]]);
    expect(store.get(task_id)).toMatchObject({ status: "running", run: 2, report: { state: "none", text: null } });
  });
});

describe("ended", () => {
  it("classifies the end once: status, report, subagentEnded, one delivery; later events are dropped", async () => {
    const { core, adapter, port, store, items } = setup();
    const { task_id } = await core.handoff("claude-process", { instructions: "Go" });
    adapter.emit(task_id, { type: "textWhole", text: "All done.", phase: null }, normal());
    adapter.emit(task_id, { type: "textWhole", text: "after the end", phase: null });
    expect(store.get(task_id)).toMatchObject({ status: "done", report: { state: "acknowledged", status: "done", attempts: 1 } });
    expect(items.filter((i) => i.kind === "subagentEnded")).toEqual([{ kind: "subagentEnded", id: task_id, status: "completed", summary: "All done." }]);
    expect(texts(items, task_id)).not.toContain("after the end");
    expect(port.delivered).toHaveLength(1);
    expect(port.delivered[0]!.report).toMatchObject({ id: task_id, run: 1, status: "done", text: "All done." });
  });

  it("an adapter cleanup holds the report back until it has finished", async () => {
    const adapter = new FakeAdapter();
    let finish!: () => void;
    (adapter as WorkerAdapter).cleanup = () => new Promise((resolve) => { finish = () => resolve({ cleaned: true }); });
    const { core, port, store } = setup({ adapter });
    const { task_id } = await core.handoff("claude-process", { instructions: "Go" });
    adapter.emit(task_id, normal("fin"));
    expect(store.get(task_id)).toMatchObject({ status: "done", cleanup: "pending" });
    expect(port.delivered).toEqual([]);
    finish();
    await vi.waitFor(() => { expect(store.get(task_id).cleanup).toBeUndefined(); expect(port.delivered).toHaveLength(1); }); // the cleanup ended and the report went out
    expect(store.get(task_id).cleanup).toBeUndefined();
    expect(port.delivered).toHaveLength(1);
  });
});

describe("queued start and the limit", () => {
  it("at the limit a second worker waits (shown at work with a line saying so) and starts when the first ends", async () => {
    const { core, adapter, store, items } = setup({ maxRunning: () => 1 });
    const { task_id: a } = await core.handoff("claude-process", { instructions: "A" });
    const { task_id: b } = await core.handoff("claude-process", { instructions: "B" });
    expect(adapter.started.map((s) => s.id)).toEqual([a]);
    expect(store.get(b)).toMatchObject({ status: "running", run: 1 });
    expect(texts(items, b)).toEqual(["Waiting for a free worker slot (1 at work at once); it starts when another worker finishes."]);
    expect(core.running).toEqual([a, b]);
    adapter.emit(a, normal("a done"));
    expect(adapter.started.map((s) => [s.id, s.words])).toEqual([[a, "A"], [b, "B"]]);
  });

  it("words sent to a waiting worker join the run it starts with", async () => {
    const { core, adapter } = setup({ maxRunning: () => 1 });
    const { task_id: a } = await core.handoff("claude-process", { instructions: "A" });
    const { task_id: b } = await core.handoff("claude-process", { instructions: "B" });
    expect(await core.sendToWorker(b, "and more")).toEqual({ ok: true, how: "steered", run: 1 });
    adapter.emit(a, normal());
    expect(adapter.started.at(-1)).toEqual({ id: b, run: 1, words: "B\n\nand more" });
  });

  it("raising the limit (slotsChanged) starts the waiting ones in order; a bad limit means no limit", async () => {
    let limit = 1;
    const { core, adapter } = setup({ maxRunning: () => limit });
    await core.handoff("claude-process", { instructions: "A" });
    const { task_id: b } = await core.handoff("claude-process", { instructions: "B" });
    const { task_id: c } = await core.handoff("claude-process", { instructions: "C" });
    expect(adapter.started).toHaveLength(1);
    limit = 2;
    core.slotsChanged();
    expect(adapter.started.map((s) => s.id).slice(1)).toEqual([b]);
    limit = Number.NaN;
    core.slotsChanged();
    expect(adapter.started.map((s) => s.id).slice(2)).toEqual([c]);
  });

  it("stopping a waiting worker never starts it", async () => {
    const { core, adapter, store } = setup({ maxRunning: () => 1 });
    const { task_id: a } = await core.handoff("claude-process", { instructions: "A" });
    const { task_id: b } = await core.handoff("claude-process", { instructions: "B" });
    expect(await core.stopWorker(b)).toBe(true);
    expect(store.get(b).status).toBe("stopped");
    adapter.emit(a, normal());
    expect(adapter.started.map((s) => s.id)).toEqual([a]);
  });
});

describe("report port callbacks", () => {
  it("a queued report is not handed over again by redeliver until its turn begins; two turns without a decision leave it unresolved", async () => {
    const port = new FakePort("checkpoint");
    port.answer = "queued";
    const { core, adapter, store, items } = setup({ port });
    const { task_id: id } = await core.handoff("claude-process", { instructions: "Go" });
    adapter.emit(id, normal("fin"));
    expect(port.delivered).toHaveLength(1);
    core.redeliver();
    expect(port.delivered).toHaveLength(1);
    expect(core.hostedLive).toEqual([id]);
    expect(core.beginReport(id, 1)).toBe(true);
    expect(store.get(id).report.state).toBe("dispatching");
    expect(core.beginReport(id, 1)).toBe(false);
    port.answer = "busy";
    core.finishReport(id, 1, true);
    expect(store.get(id).report).toMatchObject({ state: "pending", attempts: 1 });
    expect(core.beginReport(id, 1)).toBe(true);
    core.finishReport(id, 1, true);
    expect(store.get(id).report).toMatchObject({ state: "unresolved", attempts: 2 });
    expect(items.filter((i) => i.kind === "subagentEnded").at(-1)).toMatchObject({ id, status: "failed" });
    expect(core.hostedLive).toEqual([]);
  });

  it("a report turn that did not complete leaves the hand-over uncertain; retryUncertain counts it as an attempt", async () => {
    const port = new FakePort("checkpoint");
    port.answer = "queued";
    const { core, adapter, store } = setup({ port });
    const { task_id: id } = await core.handoff("claude-process", { instructions: "Go" });
    adapter.emit(id, normal("fin"));
    expect(core.beginReport(id, 1)).toBe(true);
    core.finishReport(id, 1, false);
    expect(store.get(id).report).toMatchObject({ state: "dispatching", attempts: 0 });
    expect(core.retryUncertain(id, 1)).toBe(true);
    expect(store.get(id).report).toMatchObject({ state: "pending", attempts: 1 });
    expect(core.retryUncertain(id, 1)).toBe(false);
  });

  it("completionDependencies lists a run under way and a report not yet shown, nothing once it is decided", async () => {
    const port = new FakePort("checkpoint");
    port.answer = "queued";
    const { core, adapter } = setup({ port });
    const { task_id: id } = await core.handoff("claude-process", { instructions: "Go" });
    expect(core.completionDependencies).toMatchObject([{ id, run: 1, state: "running" }]);
    adapter.emit(id, normal("fin"));
    expect(core.completionDependencies).toMatchObject([{ id, run: 1, state: "reportQueued", outcome: "completed" }]);
    core.beginReport(id, 1);
    core.checkpoint({ task_id: id, run: 1, outcome: "complete", evidence: "seen" });
    expect(core.completionDependencies).toEqual([]);
  });
});

it("holds the report through a synchronous reentrant delivery and records it once", async () => {
  const { core, adapter, port, store } = setup();
  const { task_id, run } = await core.handoff("claude-process", { instructions: "Go" });
  const take = port.deliver.bind(port);
  port.deliver = (report, text) => {
    const taken = take(report, text);
    if (port.delivered.length === 1) {
      core.redeliver();
      expect(core.setWorkerOwner(task_id, { botId: "moved", name: "Moved", agentId: "moved-agent" })).toMatchObject({ ok: false });
    }
    return taken;
  };
  adapter.emit(task_id, normal("one report"), normal("duplicate end"));
  core.redeliver();
  expect(port.delivered.map(({ report }) => report)).toEqual([
    { id: task_id, run, engine: "claude", status: "done", text: "one report" },
  ]);
  expect(store.get(task_id).report).toMatchObject({ state: "acknowledged", attempts: 1 });
});

describe("report disposition after a reentrant port call", () => {
  it("counts a report attempt once when its turn also finishes inside deliver", async () => {
    const port = new FakePort("checkpoint");
    const { core, adapter, store } = setup({ port });
    const { task_id, run } = await core.handoff("claude-process", { instructions: "Go" });
    const take = port.deliver.bind(port);
    let began = false;
    port.deliver = (report, text) => {
      const disposition = take(report, text);
      began = core.beginReport(task_id, run);
      core.finishReport(task_id, run, true);
      return disposition;
    };

    adapter.emit(task_id, normal("completed in the port"));
    expect(began).toBe(true);
    expect(port.delivered).toHaveLength(1);
    expect(store.get(task_id).report).toMatchObject({ state: "pending", attempts: 1 });
  });

  it("does not write a late receipt after the port begins closing the core", async () => {
    const { core, adapter, port, store } = setup();
    const { task_id } = await core.handoff("claude-process", { instructions: "Go" });
    const take = port.deliver.bind(port);
    let closing: Promise<void> | undefined;
    port.deliver = (report, text) => {
      const result = take(report, text);
      closing = core.close();
      return result;
    };

    adapter.emit(task_id, normal("awaiting receipt"));
    expect(closing).toBeDefined();
    await closing;
    expect(port.delivered).toHaveLength(1);
    expect(store.get(task_id).report).toMatchObject({ state: "pending", attempts: 0 });
  });

  it("does not mark a new run queued when an old delivery advances the task", async () => {
    const { core, adapter, port, store } = setup();
    const { task_id, run } = await core.handoff("claude-process", { instructions: "Go" });
    port.answer = "busy";
    adapter.emit(task_id, normal("old report"));
    const take = port.deliver.bind(port);
    let sent: ReturnType<WorkerCore["sendToWorker"]> | undefined;
    port.deliver = (report, text) => {
      if (report.run !== run) return take(report, text);
      sent = core.sendToWorker(task_id, "new run");
      return "queued";
    };

    core.redeliver();
    expect(sent).toEqual({ ok: true, how: "newRun", run: run + 1 });
    port.answer = "taken";
    adapter.emit(task_id, normal("new report"));
    expect(port.delivered.at(-1)?.report).toMatchObject({ id: task_id, run: run + 1, text: "new report" });
    expect(store.get(task_id).report).toMatchObject({ state: "acknowledged", attempts: 1 });
  });
});


describe("report digests", () => {
  it("keeps the backlog on disk and persists every report when claiming and acknowledging the digest", async () => {
    const file = join(tempDir("worker-digest"), "worker-ledger.json");
    const store = new WorkerLedger(file);
    const { core, adapter, port } = setup({ store });
    port.answer = "busy";
    const tasks = await Promise.all(["First", "Second", "Third"].map(instructions => core.handoff("claude-process", { instructions })));
    for (const task of tasks) adapter.emit(task.task_id, normal(`Evidence for ${task.task_id}`));
    expect(store.load().map(record => record.report.state)).toEqual(["pending", "pending", "pending"]);

    const reopened = new WorkerLedger(file);
    const restored = setup({ store: reopened });
    restored.port.answer = "busy";
    restored.core.redeliver();
    const seed = restored.port.delivered[0]!.report;
    const reports = restored.core.beginReportBatch(seed);
    expect(reports).toMatchObject(tasks.map(({ task_id: id, run }) => ({ id, run, text: `Evidence for ${id}` })));
    expect(new WorkerLedger(file).load().map(record => record.report.state)).toEqual(["dispatching", "dispatching", "dispatching"]);
    expect(restored.core.beginReportBatch(seed)).toEqual([]);

    restored.core.settleAppReports(reports, true);
    const next = setup({ store: new WorkerLedger(file) });
    next.core.redeliver();
    expect(next.port.delivered).toEqual([]);
    expect(next.core.all().map(record => record.report)).toMatchObject(tasks.map(() => ({ state: "acknowledged", attempts: 1 })));
  });

  it("keeps reports with a return route separate and requeues only the dispatch attempt that was rejected", async () => {
    const routed = new Set<string>();
    const { core, adapter, port } = setup({ canBatchReport: ({ id }) => !routed.has(id) });
    port.answer = "busy";
    const special = await core.handoff("claude-process", { instructions: "Special" });
    routed.add(special.task_id);
    const normalTask = await core.handoff("claude-process", { instructions: "Regular" });
    for (const { task_id } of [special, normalTask]) adapter.emit(task_id, normal("Evidence"));
    const [first, second] = port.delivered.map(item => item.report);
    expect(core.beginReportBatch({ ...first!, run: 9 })).toEqual([]);
    expect(core.beginReportBatch(first!)).toEqual([first]);
    expect(core.beginReportBatch(second!)).toEqual([second]);
    core.settleAppReports([first!], false);
    core.settleAppReports([second!], true);
    port.delivered.length = 0;
    core.redeliver();
    expect(port.delivered.map(item => item.report)).toEqual([first]);
  });

  it("keeps cleanup, a different session and an old queue entry out of a digest", async () => {
    let ownerSessionId = "first";
    const adapter = new FakeAdapter() as FakeAdapter & Pick<WorkerAdapter, "cleanup">;
    const { core, port } = setup({ adapter, sessionScoped: true, ownerSessionId: () => ownerSessionId });
    port.answer = "busy";
    const foreign = await core.handoff("claude-process", { instructions: "Foreign" });
    adapter.emit(foreign.task_id, normal("Foreign evidence"));
    ownerSessionId = "second";
    const tasks = await Promise.all(["Seed", "Stale", "Other", "Cleanup"].map(instructions => core.handoff("claude-process", { instructions })));
    for (const task of tasks.slice(0, -1)) adapter.emit(task.task_id, normal("Evidence"));
    adapter.cleanup = () => new Promise(() => {});
    adapter.emit(tasks[3]!.task_id, normal("Cleaning up"));
    const refs = new Map(tasks.map(({ task_id, run }) => [task_id, run]));
    refs.set(foreign.task_id, foreign.run);
    refs.set(tasks[1]!.task_id, 0);
    const reports = core.beginReportBatch({ id: tasks[0]!.task_id, run: 1 }, refs);
    expect(reports.map(report => report.id)).toEqual([tasks[0]!.task_id, tasks[2]!.task_id]);
  });
});

it("keeps a digest within the encoded byte budget without truncating the following report", async () => {
  const { core, adapter, port } = setup();
  port.answer = "busy";
  const large = "界".repeat(180_000);
  const refs = [];
  for (const instructions of ["First", "Second"]) {
    const { task_id: id, run } = await core.handoff("claude-process", { instructions });
    adapter.emit(id, normal(large));
    refs.push({ id, run });
  }
  const first = core.beginReportBatch(refs[0]!);
  expect(first.map(report => report.id)).toEqual([refs[0]!.id]);
  expect(core.get(refs[1]!.id)?.report).toMatchObject({ state: "pending", text: large });
  expect(core.beginReportBatch(refs[1]!)[0]?.text).toBe(large);
});

it("rejects a persisted pending report that already has an owner or has exhausted its attempts", async () => {
  const { core, adapter, port, store } = setup();
  port.answer = "busy";
  const { task_id: id, run } = await core.handoff("claude-process", { instructions: "Check the evidence" });
  adapter.emit(id, normal("Evidence"));
  const r = store.get(id);
  r.owner = { botId: "owner", name: "Next owner", agentId: "foreign" };
  expect(setup({ store }).core.beginReportBatch({ id, run })).toEqual([]);
  delete r.owner;
  r.report.attempts = 2;
  expect(setup({ store }).core.beginReportBatch({ id, run })).toEqual([]);
});

it("a receipt can only settle its active report, even if its task is still in the ledger", async () => {
  const { core, adapter, port, store } = setup();
  port.answer = "busy";
  const { task_id: id, run } = await core.handoff("claude-process", { instructions: "Check the evidence" });
  adapter.emit(id, normal("Evidence"));
  core.beginReportBatch({ id, run });
  // The persisted dispatch has no active receipt on the reopened core.
  const reopened = setup({ store }).core;
  reopened.settleAppReports([{ id, run }], true);
  expect(reopened.get(id)?.report).toMatchObject({ state: "dispatching", attempts: 0 });
  // Exercise a stale active marker with overwritten report state as a defensive consistency check.
  const records: Map<string, WorkerLedgerRecord> = Reflect.get(core, "records");
  records.get(id)!.report.state = "unresolved";
  core.settleAppReports([{ id, run }], true);
  expect(core.get(id)?.report.state).toBe("unresolved");
});

it("a delayed release from run 1 cannot release an offer for run 2", async () => {
  const { core, adapter, port } = setup();
  port.answer = "queued";
  const { task_id: id, run } = await core.handoff("claude-process", { instructions: "First run" });
  adapter.emit(id, normal("First evidence"));
  expect(await core.sendToWorker(id, "Second run")).toEqual({ ok: true, how: "newRun", run: run + 1 });
  adapter.emit(id, normal("Second evidence"));
  expect(port.delivered).toHaveLength(2);
  core.releaseQueuedReport({ id, run });
  core.redeliver();
  expect(port.delivered).toHaveLength(2);
  core.releaseQueuedReport({ id, run: run + 1 });
  core.redeliver();
  expect(port.delivered).toHaveLength(3);
});

it("leaves an interrupted checkpoint delivery for engine reconciliation", async () => {
  const { core, adapter, port, store } = setup({ port: new FakePort("checkpoint") });
  port.answer = "busy";
  const { task_id: id, run } = await core.handoff("claude-process", { instructions: "Check the evidence" });
  adapter.emit(id, normal("Evidence"));
  core.beginReportBatch({ id, run });

  const reopened = setup({ store, port: new FakePort("checkpoint") });
  reopened.core.redeliver();
  expect(reopened.port.delivered).toEqual([]);
  expect(reopened.core.get(id)?.report).toMatchObject({ state: "dispatching", attempts: 0 });
});
