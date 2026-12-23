// app_wait: a worker hands a long job to the app and ends its run; the app checks it (the wait-routine machinery,
// with no model call) and resumes that worker in its own session. Run here end to end: the real WorkerCore, the real
// BotRoutines and BotWorkers sides of a wait, the real routine store and a real check command.
import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, until } from "../helpers";
import { BotContext } from "../../src/core/bot/context";
import { BotRoutines, type RoutinesHost } from "../../src/core/bot/bot-routines";
import { BotWorkers } from "../../src/core/bot/workers";
import { ScheduledRoutineStore } from "../../src/core/routines";
import {
  parseWaitArgs, WorkerCore,
  type CoordinatorPort, type RunHandle, type WorkerAdapter, type WorkerEvent, type WorkerLedgerRecord, type WorkerStore,
} from "../../src/core/worker-core";

const MINUTE = 60_000;
const done = (finalText: string): WorkerEvent => ({ type: "end", end: { how: "normal", finalText, error: null, detail: "success" } });
const crashed: WorkerEvent = { type: "end", end: { how: "exited", finalText: null, error: "No conversation found", detail: "" } };

class MemoryStore implements WorkerStore {
  records: WorkerLedgerRecord[] = [];
  load() { return structuredClone(this.records); }
  save(records: readonly WorkerLedgerRecord[]) { this.records = structuredClone([...records]); }
}

class Adapter implements WorkerAdapter {
  readonly kind = "claude-process" as const;
  readonly engine = "claude" as const;
  readonly steersRunning = true;
  handles = new Map<string, RunHandle>();
  starts: { words: string; session: unknown; run: number }[] = [];
  refuse: string | null = null;
  start(record: Readonly<WorkerLedgerRecord>, words: string, run: RunHandle) {
    if (this.refuse) throw new Error(this.refuse);
    this.handles.set(record.id, run);
    this.starts.push({ words, session: record.engineData.session, run: run.run });
  }
  steer() { return true; }
  async stop() { return { cleaned: true }; }
  answer() {}
  recover() { return { state: "clean" as const }; }
  async close() {}
}

/** One bot: its workers' core, its wait routines, and the two sides of a wait as bot.ts joins them. */
function app(folder = tempDir("worker-wait"), store = new MemoryStore()) {
  const adapter = new Adapter();
  const reports: string[] = [];
  const toBot: string[] = [];
  const events: unknown[] = [];
  const port: CoordinatorPort = { ack: "none", deliver: (_r, text) => { reports.push(text); return "taken"; } };
  let core!: WorkerCore;
  let routines!: BotRoutines;
  let n = 0;
  const bot = { engine: "claude" as const, subagents: { get: () => ({ type: "claude-worker" }) }, workerHostFor: () => core } as Record<string, unknown>;
  const ctx = (parts: Record<string, unknown>): BotContext =>
    Object.create(BotContext.prototype, Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, { value }])));
  const workers = new BotWorkers({} as never, ctx({ members: [bot], log: () => {} }));
  Object.defineProperty(workers, "workerViews", { get: () => new Map(core.all().map((record) => [record.id, record])) });
  bot.workers = workers;
  core = new WorkerCore({
    store, port, sink: { item: (item) => events.push(item) }, adapters: [adapter], ownerSessionId: () => "coord", log: () => {},
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, processStartTime: () => "t",
    waits: {
      create: (worker, request) => routines.createWorkerWait("claude", worker, request, folder),
      cancel: (routine) => routines.cancelWorkerWait(routine),
    },
  });
  const host: RoutinesHost = {
    readOnly: false, problem: null, shuttingDown: false, notice() {}, add() {},
    deliverTo: (_head, text) => { toBot.push(text); return undefined as never; },
    group: { prepareDelivery: (_head: unknown, text: string) => () => { toBot.push(text); } } as never,
    waitingWorker: (...args) => workers.waitingWorker(...args),
    waitingWorkers: () => workers.waitingWorkers(),
    wakeWorker: (...args) => workers.wakeWorker(...args),
    endWorkerWait: (engine, id, note, routine) => {
      const record = core.get(id);
      return !record?.wait || (routine && record.wait.routine !== routine) ? Promise.resolve(false) : core.stopWorker(id, note);
    },
    workerWaitChecked() {},
  };
  routines = new BotRoutines(host, ctx({
    options: { deferStartup: true, ledger: { record() {}, forget() {} } },
    store: { saveSetting() {}, loadSettings: () => ({}) },
    paths: { routines: "routines.cron" },
    engine: "claude",
    owner: { headsSettings: { engines: ["claude"], answerWith: null }, group: { appPrimary: () => null } },
    id: "bot-1",
    members: [bot],
    profile: { folder, role: "custom" },
    log: () => {},
  }));
  routines.routinesChanged = () => {};
  routines.setUpRoutines();
  const scheduled = () => new ScheduledRoutineStore(join(folder, "scheduled-routines.json")).load();
  let clock = Date.now();
  /** The clock's next look, six minutes on: a check every five is due. */
  const tick = async () => {
    clock += 6 * MINUTE;
    const before = JSON.stringify(scheduled());
    routines.checkRoutines(clock);
    await until(() => JSON.stringify(scheduled()) !== before && scheduled().every((job) => job.state !== "claimed" || job.dispatchedAt !== undefined));
    await new Promise((resolve) => setTimeout(resolve, 100));
  };
  /** A worker that started a job, asked the app to wait for it, and ended its run. */
  const waiting = async (args: Record<string, unknown> = {}) => {
    const { task_id } = await core.handoff("claude-process", { instructions: "Train", name: "Trainer" });
    adapter.handles.get(task_id)!.setEngineData({ session: "sess-1" });
    await core.registerWait(task_id, { label: "job 1234", command: "cat state.txt", every_minutes: 5, ...args });
    adapter.handles.get(task_id)!.emit(done("Job 1234 submitted."));
    await until(() => core.get(task_id)!.status === "done");
    return task_id;
  };
  writeFileSync(join(folder, "state.txt"), "epoch 3\n");
  return { core, routines, workers, adapter, events, reports, toBot, store, folder, scheduled, tick, waiting, state: (words: string) => writeFileSync(join(folder, "state.txt"), words) };
}

describe("a worker's app_wait", () => {
  it("holds the run's report, checks without resuming anyone, and on DONE resumes that worker in its session", async () => {
    const h = app();
    const id = await h.waiting();
    expect(h.core.get(id)).toMatchObject({ status: "done", report: { state: "none" }, wait: { label: "job 1234" } });
    expect(h.reports).toEqual([]);
    await h.tick();
    expect(h.adapter.starts).toHaveLength(1);
    h.state("DONE: model saved\n");
    await h.tick();
    expect(h.adapter.starts).toHaveLength(2);
    expect(h.adapter.starts[1]).toMatchObject({ run: 2, session: "sess-1" });
    expect(h.adapter.starts[1]!.words).toContain("DONE: model saved");
    expect(h.scheduled()[0]!.state).toBe("fired");
    expect(h.core.get(id)!.wait).toBeUndefined();
    h.adapter.handles.get(id)!.emit(done("Accuracy 0.91."));
    await until(() => h.reports.length > 0);
    expect(h.reports.join()).toContain("Accuracy 0.91.");
    // The bot hears the worker's report only.
    expect(h.toBot).toEqual([]);
  });

  it("FAILED and a passed deadline resume it too, saying which", async () => {
    const failed = app();
    await failed.waiting();
    failed.state("FAILED out of memory\n");
    await failed.tick();
    expect(failed.adapter.starts[1]!.words).toContain("out of memory");

    const late = app();
    await late.waiting({ max_minutes: 1 });
    await late.tick();
    expect(late.adapter.starts[1]!.words).toContain("epoch 3");
    expect(late.adapter.starts[1]!.words).toContain("deadline");
    expect(late.scheduled()[0]!.state).toBe("fired");
  });

  it("a check broken three times resumes it and ends the wait", async () => {
    const h = app();
    await h.waiting({ command: "exit 3" });
    await h.tick();
    await h.tick();
    expect(h.adapter.starts).toHaveLength(1);
    await h.tick();
    expect(h.adapter.starts).toHaveLength(2);
    expect(h.adapter.starts[1]!.words).toContain("app_wait");
    expect(h.scheduled()[0]!.state).toBe("fired");
  });

  it("survives a restart: a new core and a new clock over the same files resume it", async () => {
    const before = app();
    const id = await before.waiting();
    const after = app(before.folder, before.store);
    expect(after.core.get(id)).toMatchObject({ status: "done", report: { state: "none" }, wait: { label: "job 1234" } });
    after.state("DONE\n");
    await after.tick();
    expect(after.adapter.starts).toEqual([expect.objectContaining({ run: 2, session: "sess-1" })]);
  });

  it("stopped by the user: no resume, the report it left goes to the bot, the routine is cancelled", async () => {
    const h = app();
    const id = await h.waiting();
    expect(await h.core.stopWorker(id)).toBe(true);
    await until(() => h.reports.length > 0);
    expect(h.reports.join()).toContain("The user stopped the wait");
    expect(h.reports.join()).toContain("Job 1234 submitted.");
    expect(h.scheduled()[0]!.state).toBe("cancelled");
    expect(h.adapter.starts).toHaveLength(1);
  });

  it("a routine cancelled from the routines panel releases the worker at the next look", async () => {
    const h = app();
    const id = await h.waiting();
    new ScheduledRoutineStore(join(h.folder, "scheduled-routines.json")).perform({ operation: "cancel", id: h.scheduled()[0]!.id });
    h.routines.checkRoutines(Date.now());
    await until(() => h.reports.length > 0);
    expect(h.reports.join()).toContain("cancelled");
    expect(h.core.get(id)!.wait).toBeUndefined();
  });

  it("a session that cannot be resumed wakes the bot with the hand-over, once", async () => {
    // Refused at the start of the run.
    const refused = app();
    await refused.waiting({ handover: "/work/handover.md" });
    refused.adapter.refuse = "session gone";
    refused.state("DONE\n");
    await refused.tick();
    await until(() => refused.reports.length > 0);
    expect(refused.reports).toHaveLength(1);
    expect(refused.reports[0]).toContain("/work/handover.md");
    expect(refused.reports[0]).toContain("Job 1234 submitted.");

    // Found gone only when the resumed run ends.
    const gone = app();
    const id = await gone.waiting();
    gone.state("DONE: weights\n");
    await gone.tick();
    gone.adapter.handles.get(id)!.emit(crashed);
    await until(() => gone.reports.length > 0);
    expect(gone.reports[0]).toContain("DONE: weights");
  });

  it("asks the user before an unapproved check, and refuses when denied", async () => {
    const h = app();
    const { task_id } = await h.core.handoff("claude-process", { instructions: "Train", name: "Trainer" });
    const asked = h.core.registerWait(task_id, { label: "job", command: "cat state.txt" }, { ask: true });
    const refusal = expect(asked).rejects.toThrow("did not approve");
    const card = await until(() => (h.events as { kind: string; requestId?: string }[]).find((item) => item.kind === "permission"));
    h.core.answer(card.requestId!, false, {});
    await refusal;
    expect(h.scheduled()).toEqual([]);
    expect(h.core.get(task_id)!.wait).toBeUndefined();
  });

  it("bounds what a worker may ask for", () => {
    const now = Date.parse("2026-12-24T00:00:00Z");
    expect(parseWaitArgs({ label: "job", command: "squeue -j 1" }, now)).toMatchObject({ cron: "*/5 * * * *", until: now + 1440 * MINUTE });
    for (const bad of [{ command: "x" }, { label: "a\nb", command: "x" }, { label: "a", command: "x\ny" }, { label: "a", command: "x", every_minutes: 0 }, { label: "a", command: "x", max_minutes: 100_000 }])
      expect(() => parseWaitArgs(bad, now)).toThrow();
  });
});
