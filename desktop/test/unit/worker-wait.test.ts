// app_wait: a worker hands a long job to the app and ends its run; the app checks it (the wait-routine machinery,
// with no model call) and resumes that worker in its own session. Run here end to end: the real WorkerCore, the real
// BotRoutines and BotWorkers sides of a wait, the real routine store and a real check command.
import { describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, until } from "../helpers";
import { Bot } from "../../src/core/bot";
import { mainProfile } from "../../src/core/store/workspace";
import { botPrompts } from "../../src/core/prompts";
import type { ProcessLedger } from "../../src/core/process/ledger";
import { fake } from "../helpers/typed-fakes";
import { runWatch } from "../../src/core/routine-watch";
import { BotContext } from "../../src/core/bot/context";
import { BotRoutines, type RoutinesHost } from "../../src/core/bot/bot-routines";
import { BotWorkers } from "../../src/core/bot/workers";
import { SubagentBook } from "../../src/core/subagents";
import { ScheduledRoutineStore } from "../../src/core/routines";
import {
  parseWaitArgs, PROGRESS_EVERY_MS, PROGRESS_FIRST_MS, startProgressCheck, WorkerCore,
  type CoordinatorPort, type ProgressReading, type RunHandle, type WorkerAdapter, type WorkerEvent, type WorkerLedgerRecord, type WorkerStore,
} from "../../src/core/worker-core";
import { readWorkerWait } from "../../src/core/worker-core/wait";
import { drainMicrotasks } from "../helpers/wait-c";
import type { WatchResult } from "../../src/core/routine-watch";
import { coreWaits, routineWatches } from "../helpers/private-access";

const MINUTE = 60_000;
const done = (finalText: string): WorkerEvent => ({ type: "end", end: { how: "normal", finalText, error: null, detail: "success" } });
const crashed: WorkerEvent = { type: "end", end: { how: "exited", finalText: null, error: "No conversation found", detail: "" } };

/** Resolves once no waited-for job is being checked. */
const watchesOver = (routines: BotRoutines) => until(() => routineWatches(routines).size === 0);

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
function app(folder = tempDir("worker-wait"), store = new MemoryStore(), sessionScoped = false) {
  const adapter = new Adapter();
  const reports: string[] = [];
  const toBot: string[] = [];
  const events: unknown[] = [];
  /** What a test changes about the bot: the cache window, a coordinator too busy for reports, a host or a wake that fails. */
  const hooks: { session?: string; window?: number; queue?: boolean; creator?: "agy"; delivered?: string[]; wake?: RoutinesHost["wakeWorker"]; end?: RoutinesHost["endWorkerWait"] } = {};
  const port: CoordinatorPort = { ack: "none", deliver: (_r, text) => { if (hooks.queue) return "queued"; reports.push(text); return "taken"; } };
  let core!: WorkerCore;
  /** app_progress: the checks the app ran (each answered by the test) and what the pane was told. */
  const checks: { command: string; folder?: string; answer: (output: string, more?: Partial<WatchResult>) => Promise<void> }[] = [];
  const shown: [string, ProgressReading | null][] = [];
  const waitChecked: unknown[][] = [];
  let routines!: BotRoutines;
  let n = 0;
  // The real notes of a worker's row (what its check and its app_progress last said), on a stub row.
  const rows = new SubagentBook();
  const row = (id: string) => ({ id, type: "claude-worker", wait: { routine: core?.get(id)?.wait?.routine } });
  const bot = { engine: "claude" as const, subagents: { get: row, checked: rows.checked.bind(rows), progressed: rows.progressed.bind(rows), notesOf: rows.notesOf.bind(rows) }, workerHostFor: () => core, headRun: { workerFollowedUp() {} } } as Record<string, unknown>;
  const ctx = (parts: Record<string, unknown>): BotContext =>
    Object.create(BotContext.prototype, Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, { value }])));
  const workers = new BotWorkers({} as never, ctx({ members: [bot], log: () => {} }));
  Object.defineProperty(workers, "workerViews", { get: () => new Map(core.all().map((record) => [record.id, record])) });
  Object.defineProperty(workers, "workerHostFor", { value: () => core });
  // No chat to tell of a changed row here.
  Object.defineProperty(workers, "subagentChanged", { value: () => {} });
  bot.workers = workers;
  core = new WorkerCore({
    store, port, sink: { item: (item) => events.push(item) }, adapters: [adapter], ownerSessionId: () => hooks.session ?? "coord", sessionScoped, log: () => {},
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, processStartTime: () => "t",
    workerPreset: () => ({ model: "claude-test", effort: null }), cacheWindowMs: () => hooks.window ?? null,
    waits: {
      create: (worker, request) => routines.createWorkerWait(hooks.creator ?? "claude", worker, request, folder),
      cancel: (routine) => routines.cancelWorkerWait(routine),
      progress: {
        folder: () => folder,
        check: (command, _onPid, at) => new Promise<WatchResult>((resolve) => {
          checks.push({ command, ...(at ? { folder: at } : {}), answer: async (output, more = {}) => {
            resolve({ exit: 0, timedOut: false, output, ranAt: 5, ...more });
            await drainMicrotasks();
          } });
        }),
        shown: (id, reading) => { shown.push([id, reading]); },
      },
    },
  });
  const host: RoutinesHost = {
    readOnly: false, problem: null, shuttingDown: false, notice() {}, add() {},
    deliverTo: (head, text) => { hooks.delivered?.push(head); toBot.push(text); return undefined as never; },
    group: { prepareDelivery: (_head: unknown, text: string) => () => { toBot.push(text); } } as never,
    waitingWorker: (...args) => workers.waitingWorker(...args),
    waitingWorkers: () => workers.waitingWorkers(),
    waitingTask: (...args) => workers.waitingTask(...args),
    wakeWorker: (...args) => (hooks.wake ?? workers.wakeWorker.bind(workers))(...args),
    endWorkerWait: (...args) => (hooks.end ?? workers.endWorkerWait.bind(workers))(...args),
    workerWaitChecked: (...args) => { waitChecked.push(args); workers.workerWaitChecked(...args); },
    workers: { workerJobFull: (...args) => workers.workerJobFull(...args) },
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
    routines.checkRoutines(clock);
    // Every check it started is over, its wake included.
    await watchesOver(routines);
    await drainMicrotasks();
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
  return { checks, shown, waitChecked, hooks, core, routines, workers, adapter, events, reports, toBot, store, folder, scheduled, tick, waiting, state: (words: string) => writeFileSync(join(folder, "state.txt"), words) };
}

describe("a worker's app_wait", () => {
  it("holds the run's report, checks without resuming anyone, and on DONE resumes that worker in its session", async () => {
    const h = app();
    const id = await h.waiting();
    expect(h.core.get(id)).toMatchObject({ status: "done", report: { state: "none" }, wait: { label: "job 1234" } });
    expect(h.reports).toEqual([]);
    await h.tick();
    expect(h.adapter.starts).toHaveLength(1);
    // What the check printed goes to the row.
    expect(h.waitChecked.at(-1)).toEqual(["claude", id, expect.any(String), expect.any(Number), false, "epoch 3\n", "cat state.txt"]);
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

// An Antigravity or Codex core lists only its conversation's workers, and an idle head starts a new conversation. A
// worker that waits outlives that: the 2026-12-25 one stayed on screen, ended but "waiting", and nothing could reach it.
describe("a waiting worker whose coordinator started a new conversation", () => {
  const moved = async () => {
    const h = app(tempDir("worker-wait"), new MemoryStore(), true);
    const id = await h.waiting();
    h.hooks.session = "coord-next";
    return { h, id };
  };

  it("is still resumed when its job is done, and its report reaches the bot", async () => {
    const { h, id } = await moved();
    h.state("DONE: model saved\n");
    await h.tick();
    expect(h.adapter.starts).toHaveLength(2);
    // The woken run is still this core's: counted as hosted, and listed.
    expect(h.core.hostedLive).toEqual([id]);
    expect(h.core.listWorkers()).toMatchObject([{ id }]);
    h.adapter.handles.get(id)!.emit(done("Accuracy 0.91."));
    await until(() => h.reports.length > 0);
    expect(h.reports.join()).toContain("Accuracy 0.91.");
    expect(h.core.get(id)!.wait).toBeUndefined();
  });

  it("can be stopped, and its report is still taken after the conversation's id changes again", async () => {
    const { h, id } = await moved();
    h.hooks.queue = true;
    expect(h.core.listWorkers()).toMatchObject([{ id }]);
    expect(await h.core.stopWorker(id)).toBe(true);
    expect(h.core.get(id)!.wait).toBeUndefined();
    // An ACP head names its conversation only once it has started.
    h.hooks.session = "coord-named";
    expect(h.core.beginReport(id, 1)).toBe(true);
  });

  it("takes the coordinator's cancel instead of an unknown task_id", async () => {
    const { h, id } = await moved();
    await expect(h.core.cancel(id, 1)).resolves.toEqual({ status: "done" });
    expect(h.core.get(id)!.wait).toBeUndefined();
    // Still listed, so a cleanup that is pending or failed can be seen and retried.
    expect(h.core.listWorkers()).toMatchObject([{ id }]);
  });

  it("is released when its wait routine is already gone", async () => {
    const { h, id } = await moved();
    new ScheduledRoutineStore(join(h.folder, "scheduled-routines.json")).perform({ operation: "cancel", id: h.scheduled()[0]!.id });
    h.routines.checkRoutines(Date.now());
    await until(() => h.reports.length > 0);
    expect(h.core.get(id)!.wait).toBeUndefined();
  });
});

// A job whose progress reads complete may still be in its last steps: its check runs every minute until it says so.
describe("a waiting worker whose progress reads complete", () => {
  /** The clock is the test's: the check's own times come from it too. */
  async function clocked(body: () => Promise<void>) {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-27T12:00:05Z") });
    try { await body(); } finally { vi.useRealTimers(); }
  }
  /** `seconds` on, the clock looks; says whether a check ran. */
  const after = async (h: App, seconds: number) => {
    const before = h.waitChecked.length;
    vi.setSystemTime(Date.now() + seconds * 1000);
    h.routines.checkRoutines(Date.now());
    await watchesOver(h.routines);
    await drainMicrotasks();
    return h.waitChecked.length > before;
  };
  /** Waiting every ten minutes, its first scheduled check done. */
  const parked = async (args: Record<string, unknown> = {}) => {
    const h = app();
    const id = await h.waiting({ every_minutes: 10, ...args });
    expect(await after(h, 10 * 60)).toBe(true);
    return { h, id };
  };
  const reading = (current: number, total = 2836): ProgressReading =>
    ({ label: "files", command: "count", progress: { current, total, percent: total ? 100 * current / total : 0 } });

  it("from app_progress: checked every minute, woken only when the check says done", () => clocked(async () => {
    const { h, id } = await parked();
    h.workers.workerProgress("claude", id, reading(2000));
    expect(await after(h, 75)).toBe(false);
    h.workers.workerProgress("claude", id, reading(2836));
    expect(await after(h, 1)).toBe(true);
    expect(await after(h, 45)).toBe(false);
    expect(await after(h, 15)).toBe(true);
    expect(h.adapter.starts).toHaveLength(1);
    h.state("DONE\n");
    expect(await after(h, 60)).toBe(true);
    expect(h.adapter.starts).toHaveLength(2);
    expect(h.scheduled()[0]!.state).toBe("fired");
  }));

  it("from the check's own output, and back to its interval when the reading falls", () => clocked(async () => {
    const h = app();
    h.state("2836/2836\n");
    await h.waiting({ every_minutes: 10 });
    expect(await after(h, 10 * 60)).toBe(true);
    expect(await after(h, 60)).toBe(true);
    h.state("10/2836\n");
    expect(await after(h, 60)).toBe(true);
    expect(await after(h, 75)).toBe(false);
    expect(await after(h, 10 * 60)).toBe(true);
    expect(h.adapter.starts).toHaveLength(1);
  }));

  it.each([
    { how: "not full", value: reading(2835) },
    { how: "a total of nothing", value: reading(0, 0) },
    { how: "unreadable", value: { label: "files", command: "count" } },
    { how: "cleared", value: null },
  ])("keeps its interval when the reading is $how", ({ value }) => clocked(async () => {
    const { h, id } = await parked();
    h.workers.workerProgress("claude", id, reading(2836));
    h.workers.workerProgress("claude", id, value);
    expect(await after(h, 75)).toBe(false);
  }));

  it("an early check that cannot run does not count: only the scheduled ones make the check broken", () => clocked(async () => {
    const { h, id } = await parked({ command: "exit 255" });
    h.workers.workerProgress("claude", id, reading(2836));
    for (let i = 0; i < 6; i++) expect(await after(h, 60)).toBe(true);
    expect(h.adapter.starts).toHaveLength(1);
    expect(h.scheduled()[0]!.wait).toMatchObject({ broken: 1, result: "broken" });
    // The schedule's own checks still do.
    await after(h, 10 * 60);
    expect(h.adapter.starts).toHaveLength(1);
    await after(h, 10 * 60);
    expect(h.adapter.starts).toHaveLength(2);
    expect(h.adapter.starts[1]!.words).toContain("app_wait");
  }));

  it("never runs a check beside one still under way", () => clocked(async () => {
    const { h, id } = await parked();
    h.workers.workerProgress("claude", id, reading(2836));
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    h.routines.checkRoutines(Date.now());
    h.routines.checkRoutines(Date.now() + 5 * MINUTE);
    const before = h.waitChecked.length;
    await watchesOver(h.routines);
    expect(h.waitChecked.length).toBe(before + 1);
  }));

  it("a hand-over that did not go through is tried again at the interval, not every minute", () => clocked(async () => {
    const { h, id } = await parked();
    h.hooks.wake = async () => "gone";
    h.hooks.end = async () => false;
    h.workers.workerProgress("claude", id, reading(2836));
    h.state("DONE\n");
    expect(await after(h, 60)).toBe(true);
    expect(await after(h, 75)).toBe(false);
  }));

  it("comes back after a restart with the next reading", () => clocked(async () => {
    const { h: before, id } = await parked();
    const h = app(before.folder, before.store);
    expect(await after(h, 75)).toBe(false);
    h.workers.workerProgress("claude", id, reading(2836));
    expect(await after(h, 1)).toBe(true);
  }));
});

const WINDOW = 50 * MINUTE;
type App = ReturnType<typeof app>;
const record = (h: App, id: string) => (h.core as unknown as { records: Map<string, WorkerLedgerRecord> }).records.get(id)!;
/** A look of the clock that may change nothing. */
const look = async (h: App, minutes = 6) => { h.routines.checkRoutines(Date.now() + minutes * MINUTE); await watchesOver(h.routines); await drainMicrotasks(); };
/** A later run of a waiting worker (its owner's message), ended with `end`. */
const followUp = async (h: App, id: string, end: WorkerEvent) => {
  await h.core.sendToWorker(id, "How is it going?");
  h.adapter.handles.get(id)!.emit(end);
  await until(() => h.core.get(id)!.status !== "running");
  await watchesOver(h.routines);
  await drainMicrotasks();
};
const running = async (h: App, args: Record<string, unknown> = {}) => {
  const { task_id } = await h.core.handoff("claude-process", { instructions: "Train", name: "Trainer" });
  h.adapter.handles.get(task_id)!.setEngineData({ session: "sess-1" });
  await h.core.registerWait(task_id, { label: "job 1234", command: "cat state.txt", ...args });
  return task_id;
};

describe("a wake past the cache window", () => {
  it.each([
    { how: "DONE", state: "DONE: saved\n", args: {}, says: "DONE: saved" },
    { how: "FAILED", state: "FAILED out of memory\n", args: {}, says: "out of memory" },
    { how: "overdue", state: "epoch 9\n", args: { max_minutes: 1 }, says: "deadline" },
  ])("$how: no new run, and the bot gets one message with everything a fresh worker needs", async ({ state, args, says }) => {
    const h = app();
    h.hooks.window = WINDOW;
    const instructions = `Train the model. ${"x".repeat(2_500)} END-OF-TASK`;
    const { task_id } = await h.core.handoff("claude-process", { instructions, name: "Trainer", group: "nightly" });
    await h.core.registerWait(task_id, { label: "job 1234", command: "cat state.txt", handover: "/work/handover.md", ...args });
    h.adapter.handles.get(task_id)!.emit(done("Job 1234 submitted."));
    await until(() => h.core.get(task_id)!.status === "done");
    record(h, task_id).endedAt = Date.now() - 2 * WINDOW;
    h.state(state);
    await h.tick();
    await until(() => h.reports.length > 0);
    expect(h.adapter.starts).toHaveLength(1);
    expect(h.reports).toHaveLength(1);
    expect(h.toBot).toEqual([]);
    expect(h.reports[0]).not.toContain("To continue this worker");
    for (const part of [says, "gone cold", `continues task ${task_id}`, '"Trainer"', '"nightly"', "/work/handover.md", "Train the model.", "clipped", "cat state.txt", "Job 1234 submitted."])
      expect(h.reports[0]).toContain(part);
    expect(h.reports[0]).not.toContain("END-OF-TASK");
    const file = /the whole task is in (.+?\.md)/.exec(h.reports[0]!)![1]!;
    expect(readFileSync(file, "utf8")).toBe(instructions);
    expect(h.scheduled()[0]!.state).toBe("fired");
    expect(h.core.get(task_id)!.wait).toBeUndefined();
  });

  it("inside the window the same session goes on", async () => {
    const h = app();
    h.hooks.window = WINDOW;
    await h.waiting({ handover: "/work/handover.md" });
    h.state("DONE\n");
    await h.tick();
    expect(h.adapter.starts[1]).toMatchObject({ session: "sess-1", run: 2 });
  });

  it("asks for a hand-over only when the deadline goes past the window", async () => {
    const h = app();
    h.hooks.window = WINDOW;
    await expect(running(h)).rejects.toThrow("handover is required");
    expect(h.scheduled()).toEqual([]);
    const short = app();
    short.hooks.window = WINDOW;
    await running(short, { max_minutes: 30 });
    expect(short.scheduled()).toHaveLength(1);
  });
});

describe("a cold wait of an engine this chat no longer reaches", () => {
  it("is delivered once, to the main head", async () => {
    const h = app();
    h.hooks.creator = "agy";
    h.hooks.delivered = [];
    await h.waiting();
    h.hooks.wake = async () => "cold";
    h.hooks.end = async () => false;
    h.state("DONE\n");
    // The core still holds the wait, so the hand-over is tried three times before the bot is told alone.
    await h.tick();
    await h.tick();
    expect(h.hooks.delivered).toEqual([]);
    await h.tick();
    await look(h);
    expect(h.hooks.delivered).toEqual(["claude"]);
    expect(h.toBot).toHaveLength(1);
    expect(h.scheduled()[0]).toMatchObject({ state: "fired", creatorEngine: "agy" });
  });
});

describe("a wait and the worker's other runs", () => {
  it("survives a message: that run reports as usual, and the check still resumes the worker", async () => {
    const h = app();
    const id = await h.waiting();
    await h.core.sendToWorker(id, "How is it going?");
    // Under way: nothing is checked, and the wait is not released from under it.
    h.state("DONE\n");
    await h.tick();
    expect(h.scheduled()[0]).toMatchObject({ state: "pending" });
    expect(h.scheduled()[0]!.wait!.checkedAt).toBeUndefined();
    expect(await h.core.stopWorker(id, "note")).toBe(false);
    expect(h.core.releaseWait(id, h.scheduled()[0]!.id, "note")).toBe(false);
    expect(h.core.get(id)).toMatchObject({ status: "running", wait: { label: "job 1234" } });
    h.adapter.handles.get(id)!.emit(done("Still running."));
    await until(() => h.reports.length > 0);
    expect(h.reports[0]).toContain("Still running.");
    expect(h.reports[0]).toContain('Still waiting on "job 1234"');
    expect(h.core.releaseWait(id, "another-routine", "note")).toBe(false);
    await h.tick();
    expect(h.adapter.starts).toHaveLength(3);
    expect(h.core.get(id)!.wait).toBeUndefined();
  });

  it("is kept when a later run fails, and dropped when the run that asked for it fails", async () => {
    const later = app();
    const id = await later.waiting();
    await followUp(later, id, crashed);
    expect(later.core.get(id)).toMatchObject({ status: "failed", wait: { label: "job 1234" } });
    expect(later.reports).toHaveLength(1);

    const first = app();
    const other = await running(first);
    // Still in the run that asked: the look leaves the routine alone.
    await look(first, 0);
    expect(first.scheduled()[0]!.state).toBe("pending");
    first.adapter.handles.get(other)!.emit(crashed);
    await until(() => first.reports.length > 0);
    expect(first.core.get(other)!.wait).toBeUndefined();
    expect(first.scheduled()[0]!.state).toBe("cancelled");
  });

  it("a new app_wait replaces the old one", async () => {
    const h = app();
    const id = await running(h);
    await h.core.registerWait(id, { label: "job 2", command: "cat state.txt" });
    expect(h.scheduled().map((job) => job.state)).toEqual(["cancelled", "pending"]);
    expect(h.core.get(id)!.wait!.label).toBe("job 2");
  });

  it("does not wake while a report is still on its way, and leaves one being handed over as it is", async () => {
    const h = app();
    const id = await h.waiting();
    h.hooks.queue = true;
    await followUp(h, id, done("Still running."));
    h.state("DONE\n");
    await look(h);
    expect(h.adapter.starts).toHaveLength(2);
    expect(h.core.get(id)!.report).toMatchObject({ state: "pending" });
    record(h, id).report.state = "dispatching";
    expect(await h.core.stopWorker(id, "note")).toBe(false);
    expect(h.core.get(id)!.wait).toBeDefined();
    expect(await h.core.stopWorker(id)).toBe(true);
    expect(h.core.get(id)).toMatchObject({ report: { state: "dispatching" } });
    expect(h.core.get(id)!.report.text).not.toContain("stopped the wait");
    expect(h.core.get(id)!.wait).toBeUndefined();
  });
});

describe("a wait and the app going away", () => {
  it.each(["quit", "crash"])("a %s before the asking run ends keeps the wait", async (how) => {
    const before = app();
    const id = await running(before);
    if (how === "quit") await before.core.close();
    const after = app(before.folder, before.store);
    await look(after, 0);
    expect(after.core.get(id)).toMatchObject({ status: "interrupted", wait: { label: "job 1234" } });
    expect(after.scheduled()[0]!.state).toBe("pending");
    // The cache's age counts from the run's last known activity, not from this load.
    if (how === "crash") expect(record(after, id).endedAt).toBe(record(after, id).runStartedAt);
    after.state("DONE\n");
    await after.tick();
    expect(after.adapter.starts).toHaveLength(1);
  });

  it("a wake cut off before it went through is checked again, and one that went through is not", async () => {
    const before = app();
    await before.waiting();
    const claim = (h: App) => {
      const job = h.scheduled()[0]!;
      new ScheduledRoutineStore(join(h.folder, "scheduled-routines.json")).recordCheck(job.id, { ...job.wait!, outcome: "done" }, true);
    };
    claim(before);
    const after = app(before.folder, before.store);
    await look(after, 0);
    expect(after.scheduled()[0]).toMatchObject({ state: "pending" });
    after.state("DONE: weights\n");
    await after.tick();
    expect(after.adapter.starts[0]!.words).toContain("DONE: weights");

    // The resumed run, cut short, still says what the check said.
    const id = after.core.all()[0]!.id;
    await after.core.close();
    expect(after.store.records.find((r) => r.id === id)!.report.text).toContain("DONE: weights");

    const gone = app();
    const other = await gone.waiting();
    claim(gone);
    delete record(gone, other).wait;
    await look(gone, 0);
    expect(gone.scheduled()[0]!.state).toBe("fired");
    expect(gone.reports).toEqual([]);
  });
});

describe("a wake that cannot go through now", () => {
  it("a busy worker is tried again, and the routine is as if it had not fired", async () => {
    const h = app();
    await h.waiting();
    h.hooks.wake = async () => "busy";
    h.state("DONE\n");
    await h.tick();
    expect(h.scheduled()[0]).toMatchObject({ state: "pending", wait: { told: false } });
    expect(h.scheduled()[0]!.wait!.outcome).toBeUndefined();
    delete h.hooks.wake;
    await h.tick();
    expect(h.adapter.starts).toHaveLength(2);
    // Unclaiming never revives a routine that is not claimed.
    const store = new ScheduledRoutineStore(join(h.folder, "scheduled-routines.json"));
    store.unclaim(h.scheduled()[0]!.id);
    expect(h.scheduled()[0]!.state).toBe("fired");
  });

  it("says where a worker stands, and a moved-on one is left in silence", async () => {
    const h = app();
    const id = await h.waiting();
    const routine = h.scheduled()[0]!.id;
    expect(await h.workers.wakeWorker("claude", id, "another-routine", "x")).toBe("dropped");
    h.hooks.wake = async () => "dropped";
    h.state("DONE\n");
    await h.tick();
    expect([h.toBot.length, h.reports.length, h.scheduled()[0]!.state]).toEqual([0, 0, "fired"]);
    record(h, id).status = "running";
    expect(await h.workers.wakeWorker("claude", id, routine, "x")).toBe("busy");
  });

  it("is left alone by the look while it is being woken", async () => {
    const h = app();
    const id = await h.waiting();
    let answer!: (sent: "busy") => void;
    h.hooks.wake = () => new Promise((resolve) => { answer = resolve; });
    h.state("DONE\n");
    h.routines.checkRoutines(Date.now() + 6 * MINUTE);
    await until(() => !!answer);
    h.routines.checkRoutines(Date.now() + 6 * MINUTE);
    await drainMicrotasks();
    // Still claimed: the look neither gave the check back to the schedule nor closed it under the wake.
    expect(h.scheduled()[0]!.state).toBe("claimed");
    expect(h.core.get(id)!.wait).toBeDefined();
    expect(h.reports).toEqual([]);
    answer("busy");
    await watchesOver(h.routines);
  });

  it("a host that is not there is tried a few times, then the bot is told once", async () => {
    const h = app();
    await h.waiting();
    h.hooks.wake = async () => "gone";
    h.hooks.end = async () => false;
    h.state("DONE\n");
    await h.tick();
    await h.tick();
    expect(h.toBot).toEqual([]);
    expect(h.scheduled()[0]!.state).toBe("pending");
    await h.tick();
    expect(h.toBot).toHaveLength(1);
    expect(h.scheduled()[0]!.state).toBe("fired");
    await look(h);
    expect(h.toBot).toHaveLength(1);

    const back = app();
    await back.waiting();
    back.hooks.wake = async () => "gone";
    back.hooks.end = async () => false;
    back.state("DONE\n");
    await back.tick();
    delete back.hooks.end;
    await back.tick();
    await until(() => back.reports.length > 0);
    expect([back.toBot.length, back.reports.length]).toEqual([0, 1]);
  });
});

describe("the check that runs", () => {
  it("is the approved command, whatever the label says", async () => {
    const h = app();
    await h.waiting({ label: "job: !echo DONE from-label", command: "cat state.txt" });
    await h.tick();
    expect(h.adapter.starts).toHaveLength(1);
    h.state("DONE from-file\n");
    await h.tick();
    expect(h.adapter.starts[1]!.words).toContain("DONE from-file");
  });

  it("is not saved when the run ends while the card is open, or for a plugin's worker", async () => {
    const h = app();
    const { task_id } = await h.core.handoff("claude-process", { instructions: "Train", name: "Trainer" });
    const asked = h.core.registerWait(task_id, { label: "job", command: "cat state.txt" }, { ask: true });
    const refusal = expect(asked).rejects.toThrow("not under way");
    const card = await until(() => (h.events as { kind: string; requestId?: string }[]).find((item) => item.kind === "permission"));
    h.core.answer(card.requestId!, true, {});
    h.adapter.handles.get(task_id)!.emit(done("ok"));
    await refusal;
    expect(h.scheduled()).toEqual([]);

    const plugin = app();
    const other = await plugin.core.handoff("claude-process", { instructions: "Train", name: "Trainer" });
    record(plugin, other.task_id).startedBy = { plugin: "p", hash: "h" };
    await expect(plugin.core.registerWait(other.task_id, { label: "job", command: "cat state.txt" })).rejects.toThrow("not available");
  });
});

describe("a worker's app_progress", () => {
  const ARGS = { label: "runs done", command: "ls done | wc -l" };
  const working = async () => {
    const h = app();
    const { task_id: id } = await h.core.handoff("claude-process", { instructions: "Sweep", name: "Sweeper" });
    const last = () => h.shown.at(-1)![1];
    return { h, id, last };
  };
  const later = () => vi.advanceTimersByTimeAsync(PROGRESS_EVERY_MS);

  async function timed(body: () => Promise<void>) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try { await body(); } finally { vi.useRealTimers(); }
  }

  it("runs at once and again a minute after each check ends, never two at a time", () => timed(async () => {
    const { h, id, last } = await working();
    await h.core.registerProgress(id, ARGS);
    expect(h.checks.map((each) => each.command)).toEqual([ARGS.command]);
    expect(last()).toEqual(ARGS);
    await vi.advanceTimersByTimeAsync(10 * PROGRESS_EVERY_MS);
    expect(h.checks).toHaveLength(1);
    await h.checks[0]!.answer("finished 55/144\n");
    expect(last()).toEqual({ ...ARGS, checkedAt: 5, line: "finished 55/144", progress: { current: 55, total: 144, percent: 38.2 } });
    await later();
    expect(h.checks).toHaveLength(2);
  }));

  it("a failed check keeps no old number, and only the third in a row says it could not be read", () => timed(async () => {
    const { h, id, last } = await working();
    await h.core.registerProgress(id, ARGS);
    await h.checks[0]!.answer("1/2\n");
    for (const [at, more] of [[1, { exit: 255 }], [2, { exit: null, timedOut: true }], [3, { exit: 1 }]] as const) {
      await later();
      await h.checks[at]!.answer("1/2\n", more);
      expect(last()).toEqual(at < 3 ? { ...ARGS, checkedAt: 5 } : { ...ARGS, checkedAt: 5, failed: true });
    }
    await later();
    await h.checks[4]!.answer("2/2\n");
    expect(last()).toMatchObject({ progress: { current: 2 } });
    await later();
    await h.checks[5]!.answer("", { exit: 1 });
    expect(last()).toEqual({ ...ARGS, checkedAt: 5 });
    // A command that never works is not tried every 15 seconds for the whole run.
    await h.core.registerProgress(id, ARGS);
    await drainMicrotasks();
    for (const at of [6, 7, 8]) {
      await h.checks[at]!.answer("", { exit: 1 });
      await vi.advanceTimersByTimeAsync(PROGRESS_FIRST_MS);
    }
    expect(h.checks).toHaveLength(9);
    await vi.advanceTimersByTimeAsync(PROGRESS_EVERY_MS - PROGRESS_FIRST_MS);
    expect(h.checks).toHaveLength(10);
  }));

  it("looks every 15 seconds until a first number is read, then every minute", () => timed(async () => {
    const { h, id } = await working();
    await h.core.registerProgress(id, ARGS);
    await h.checks[0]!.answer("", { exit: 1 });
    await vi.advanceTimersByTimeAsync(PROGRESS_FIRST_MS - 1);
    expect(h.checks).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await h.checks[1]!.answer("starting\n");
    await vi.advanceTimersByTimeAsync(PROGRESS_FIRST_MS);
    await h.checks[2]!.answer("55\n");
    await vi.advanceTimersByTimeAsync(PROGRESS_FIRST_MS);
    expect(h.checks).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(PROGRESS_EVERY_MS - PROGRESS_FIRST_MS);
    expect(h.checks).toHaveLength(4);
  }));

  /** A run that registered its progress, asked the app to wait, and ended. */
  const parked = async () => {
    const w = await working();
    const { h, id } = w;
    await h.core.registerProgress(id, ARGS);
    await h.checks[0]!.answer("55/144\n");
    await h.core.registerWait(id, { label: "job", command: "cat state.txt", every_minutes: 5 });
    h.adapter.handles.get(id)!.emit(done("Waiting."));
    await drainMicrotasks();
    return w;
  };

  /** The command is over: nothing on the row, and no further check. */
  const over = async (h: Awaited<ReturnType<typeof parked>>["h"]) => {
    const ran = h.checks.length;
    expect(h.shown.at(-1)![1]).toBeNull();
    await vi.advanceTimersByTimeAsync(3 * PROGRESS_EVERY_MS);
    expect(h.checks).toHaveLength(ran);
  };

  it("goes on while the app waits for the run's job, and stops once the woken run ends", () => timed(async () => {
    const { h, id, last } = await parked();
    expect(h.core.get(id)).toMatchObject({ status: "done", wait: { label: "job" } });
    expect(last()).toMatchObject({ progress: { current: 55 } });
    await later();
    await h.checks[1]!.answer("60/144\n");
    expect(last()).toMatchObject({ progress: { current: 60 } });
    // Woken: the resumed run carries it, as the job may still run.
    h.state("DONE\n");
    vi.useRealTimers();
    await h.tick();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect(h.adapter.starts).toHaveLength(2);
    expect(h.core.get(id)!.wait).toBeUndefined();
    expect(last()).toMatchObject({ progress: { current: 60 } });
    h.adapter.handles.get(id)!.emit(done("All done."));
    await drainMicrotasks();
    await over(h);
  }));

  it("the woken run can clear it", () => timed(async () => {
    const { h, id } = await parked();
    await h.core.sendToWorker(id, "How is it?", "coordinator");
    await h.core.registerProgress(id, {});
    await over(h);
  }));

  it("stays through a message's run that leaves the wait, and after that run ends", () => timed(async () => {
    const { h, id, last } = await parked();
    await h.core.sendToWorker(id, "How is it?", "coordinator");
    h.adapter.handles.get(id)!.emit(done("Still going."));
    await drainMicrotasks();
    expect(h.core.get(id)!.wait).toBeDefined();
    expect(last()).toMatchObject({ progress: { current: 55 } });
  }));

  it("stays when a message's run could not start", () => timed(async () => {
    const { h, id, last } = await parked();
    h.adapter.refuse = "no";
    await h.core.sendToWorker(id, "How is it?", "coordinator");
    await drainMicrotasks();
    expect(h.core.get(id)!.wait).toBeDefined();
    expect(last()).toMatchObject({ progress: { current: 55 } });
  }));

  it.each(["the user stops it", "it is cancelled", "its routine is cancelled", "the app closes"])("stops when the wait ends because %s", (how) => timed(async () => {
    const { h, id, last } = await parked();
    expect(last()).not.toBeNull();
    if (how === "the user stops it") await h.core.stopWorker(id);
    else if (how === "it is cancelled") await h.core.cancel(id);
    else if (how === "the app closes") await h.core.close();
    else {
      new ScheduledRoutineStore(join(h.folder, "scheduled-routines.json")).perform({ operation: "cancel", id: h.scheduled()[0]!.id });
      h.routines.checkRoutines(Date.now());
    }
    await drainMicrotasks();
    await over(h);
  }));

  it.each(["after the app closed", "after it went away without closing"])("comes back for a waiting worker %s, with no new registration", (how) => timed(async () => {
    const { h, id } = await parked();
    if (how === "after the app closed") await h.core.close();
    const after = app(h.folder, h.store);
    await drainMicrotasks();
    expect(after.checks.map((each) => [each.command, each.folder])).toEqual([[ARGS.command, h.folder]]);
    expect(after.shown.at(-1)).toEqual([id, ARGS]);
    await after.checks[0]!.answer("70/144\n");
    expect(after.shown.at(-1)![1]).toMatchObject({ progress: { current: 70 } });
    await later();
    expect(after.checks).toHaveLength(2);
    // It ends as before: with the wait.
    await after.core.stopWorker(id);
    await drainMicrotasks();
    expect(after.shown.at(-1)![1]).toBeNull();
    await vi.advanceTimersByTimeAsync(3 * PROGRESS_EVERY_MS);
    expect(after.checks).toHaveLength(2);
  }));

  it("a registration made after app_wait is kept too", () => timed(async () => {
    const { h, id } = await working();
    await h.core.registerWait(id, { label: "job", command: "cat state.txt" });
    await h.core.registerProgress(id, ARGS);
    h.adapter.handles.get(id)!.emit(done("Waiting."));
    await drainMicrotasks();
    await h.core.close();
    expect(app(h.folder, h.store).checks.map((each) => each.command)).toEqual([ARGS.command]);
  }));

  it.each(["the wait ended", "it was cleared"])("runs nothing after a restart when %s before it", (why) => timed(async () => {
    const { h, id } = await parked();
    if (why === "the wait ended") await h.core.stopWorker(id);
    else {
      await h.core.sendToWorker(id, "How is it?", "coordinator");
      await h.core.registerProgress(id, {});
      h.adapter.handles.get(id)!.emit(done("Still going."));
      await drainMicrotasks();
      expect(h.core.get(id)!.wait).toBeDefined();
    }
    await h.core.close();
    const after = app(h.folder, h.store);
    await drainMicrotasks();
    expect(after.checks).toEqual([]);
  }));

  it("a saved wait without the field, or with a broken one, still loads", () => {
    const wait = { routine: "r1", label: "job", until: 5, run: 1 };
    expect(readWorkerWait(wait)).toEqual(wait);
    expect(readWorkerWait({ ...wait, progress: { label: "x" }, later: 1 })).toEqual(wait);
    expect(readWorkerWait({ ...wait, progress: ARGS })).toEqual({ ...wait, progress: ARGS });
  });

  it("a Codex or Antigravity bot with no head yet runs it too, until its core is made", async () => {
    const folder = tempDir("progress-head"), shown: unknown[] = [];
    const workers = new BotWorkers({} as never, {} as never);
    const record = { id: "w1", status: "done", wait: { progress: { label: "runs", command: "echo 3/4", folder } } };
    Object.defineProperty(workers, "workerViews", { value: new Map([["w1", record]]) });
    Object.defineProperty(workers, "options", { value: { ledger: { record() {}, forget() {} } } });
    Object.defineProperty(workers, "engine", { value: "codex" });
    Object.defineProperty(workers, "workerProgress", { value: (_e: string, _id: string, reading: unknown) => { shown.push(reading); } });
    workers.restoreHeadProgress();
    await until(() => shown.length > 1);
    expect(shown.at(-1)).toMatchObject({ label: "runs", progress: { current: 3, total: 4 } });
    workers.stopHeadProgress();
    expect(shown.at(-1)).toBeNull();
  });

  it("stops when a run that asked to wait fails", () => timed(async () => {
    const { h, id } = await working();
    await h.core.registerProgress(id, ARGS);
    await h.core.registerWait(id, { label: "job", command: "cat state.txt" });
    h.adapter.handles.get(id)!.emit(crashed);
    await drainMicrotasks();
    expect(h.core.get(id)!.wait).toBeUndefined();
    await over(h);
  }));

  it("stopping it ends the check under way and its whole process group", async () => {
    let pid = 0;
    const stop = startProgressCheck({ label: "x", command: "sleep 30; echo 1/2" },
      (command, onPid) => runWatch(command, tempDir("progress-kill"), undefined, (each, alive) => { if (alive) pid = each; onPid(each, alive); }), () => {});
    await until(() => pid > 0);
    const from = Date.now();
    await stop();
    expect(Date.now() - from).toBeLessThan(3000);
    await until(() => { try { process.kill(-pid, 0); return false; } catch { return true; } });
  }, 10_000);

  it("refuses a plugin's worker", async () => {
    const h = app();
    const { task_id: id } = await h.core.handoff("claude-process", { instructions: "Sweep", name: "Sweeper" }, { plugin: "design-duel", hash: "0a1b2c3d4e5f" });
    await expect(h.core.registerProgress(id, ARGS)).rejects.toThrow("not available");
    expect(h.checks).toEqual([]);
  });

  it("the run stopped right after the user allows: refused, nothing checked", async () => {
    const { h, id } = await working();
    const refused = expect(h.core.registerProgress(id, ARGS, { ask: true })).rejects.toThrow("not under way");
    await drainMicrotasks();
    const card = (h.events as { kind?: string; requestId?: string }[]).find((each) => each.kind === "permission")!;
    h.core.answer(card.requestId!, true, {});
    const stopped = h.core.stopWorker(id);
    await refused;
    await stopped;
    expect(h.checks).toEqual([]);
  });

  it("a check's process group is on the ledger while it runs", async () => {
    const folder = tempDir("progress-ledger"), profile = mainProfile(folder);
    mkdirSync(profile.storeDir, { recursive: true });
    writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine: "claude" }));
    const recorded: number[] = [], forgotten: number[] = [];
    const bot = new Bot({ profile, deferStartup: true, ledger: fake<ProcessLedger>({ record: (pid) => { recorded.push(pid); }, forget: (pid) => { forgotten.push(pid); } }),
      headConfig(_p, config) { return { ...config, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
      prompts: (engine, heads) => botPrompts({ profile, engine, heads }),
      emit() {}, log() {}, idleMs: 600_000, approvalTimeoutMs: 1000, interruptGraceMs: 10 });
    try {
      const core = bot.workers.workerCore({ adapters: [new Adapter()], port: { ack: "none", deliver: () => "taken" }, sink: { item: () => {} },
        ownerSessionId: () => "coord", log: () => {} } as never, {});
      const seen: [number, boolean][] = [];
      await coreWaits(core).progress!.check("echo 1/2", (pid, alive) => { seen.push([pid, alive]); });
      expect(recorded).toEqual([seen[0]![0]]);
      expect(forgotten).toEqual(recorded);
    } finally {
      await bot.shutdown({ tidy: false }).catch(() => {});
    }
  });

  it("a Codex bot runs it from the ledger, one command across its heads' cores, never a plugin's, and shutdown leaves none", async () => {
    const folder = tempDir("progress-cores"), profile = mainProfile(folder);
    mkdirSync(profile.storeDir, { recursive: true });
    writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine: "codex" }));
    const saved = (n: number, more: object = {}) => ({ v: 3, id: `00000000-0000-4000-8000-00000000000${n}`,
      engine: "codex", adapter: "codex-thread", name: "Trainer", instructions: "Train", ownerSessionId: "coord", run: 1, status: "done",
      report: { state: "none", text: "", status: "done", attempts: 0 }, engineData: {},
      wait: { routine: `r${n}`, label: "job", until: Date.now() + MINUTE, run: 1, progress: { label: "runs", command: "sleep 30", folder } }, ...more });
    writeFileSync(join(profile.storeDir, "worker-ledger.json"), JSON.stringify({ version: 3, imported: [],
      records: [saved(1), saved(2, { startedBy: { plugin: "design-duel", hash: "0a1b2c3d4e5f" } })] }));
    const running = new Set<number>(), started: number[] = [];
    const bot = new Bot({ profile, deferStartup: true, ledger: fake<ProcessLedger>({ record: (pid) => { running.add(pid); started.push(pid); }, forget: (pid) => { running.delete(pid); } }),
      headConfig(_p, config) { return { ...config, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
      prompts: (engine, heads) => botPrompts({ profile, engine, heads }),
      emit() {}, log() {}, idleMs: 600_000, approvalTimeoutMs: 1000, interruptGraceMs: 10 });
    try {
      // No head yet.
      expect(started).toHaveLength(1);
      /** A Codex head's core: its sleeping head leaves it unclosed. */
      const head = () => bot.workers.workerCore({ adapters: [Object.assign(new Adapter(), { kind: "codex-thread", engine: "codex" })],
        port: { ack: "none", deliver: () => "taken" }, sink: { item: () => {} }, ownerSessionId: () => "coord", log: () => {} } as never, {});
      for (const nth of [2, 3]) {
        head();
        await until(() => started.length === nth && running.size === 1);
        expect([...running]).toEqual([started.at(-1)]);
      }
      await bot.shutdown({ tidy: false });
      await until(() => running.size === 0);
      expect(started).toHaveLength(3);
    } finally {
      await bot.shutdown({ tidy: false }).catch(() => {});
    }
  }, 10_000);

  it("a new one replaces it after its check has ended; no command clears it", () => timed(async () => {
    const { h, id, last } = await working();
    await h.core.registerProgress(id, ARGS);
    const other = { label: "epochs", command: "tail -1 log" };
    await h.core.registerProgress(id, other);
    expect(h.checks).toHaveLength(1);
    await h.checks[0]!.answer("9/9\n");
    expect(last()).toEqual(other);
    expect(h.checks.map((each) => each.command)).toEqual([ARGS.command, other.command]);
    await h.checks[1]!.answer("1/3\n");
    await h.core.registerProgress(id, {});
    expect(last()).toBeNull();
    await later();
    expect(h.checks).toHaveLength(2);
  }));

  it.each(["ends", "is stopped"])("is gone when the run %s", (how) => timed(async () => {
    const { h, id, last } = await working();
    await h.core.registerProgress(id, ARGS);
    await h.checks[0]!.answer("1/3\n");
    if (how === "ends") h.adapter.handles.get(id)!.emit(done("Done."));
    else await h.core.stopWorker(id);
    await drainMicrotasks();
    expect(last()).toBeNull();
    await later();
    expect(h.checks).toHaveLength(1);
    await expect(h.core.registerProgress(id, ARGS)).rejects.toThrow("not under way");
  }));

  it("where the app must ask, a denial runs nothing", () => timed(async () => {
    const { h, id } = await working();
    const refused = expect(h.core.registerProgress(id, ARGS, { ask: true })).rejects.toThrow("did not approve");
    await drainMicrotasks();
    const card = (h.events as { kind?: string; requestId?: string }[]).find((each) => each.kind === "permission")!;
    expect(card).toMatchObject({ tool: "Progress check" });
    h.core.answer(card.requestId!, false, {});
    await refused;
    expect(h.checks).toEqual([]);
    expect(h.shown).toEqual([]);
  }));
});
