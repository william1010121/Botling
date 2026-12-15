// The still-running note (the user, 2026-12-15: 「如果 45 分鐘還沒好，就會傳一個訊息給他跟他說還在跑吧」, for every app worker):
// a run at work STILL_RUNNING_MS without a report wakes the bot that owns it with one <app_worker_note from="app">, so the
// bot checks whether it is alive or stuck; again every STILL_RUNNING_MS while the same run goes on. It stops when the run
// ends or is stopped; the worker's own note starts the clock again; a worker moved to another bot notifies that owner.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HeadItem } from "../../src/core/agent/codex";
import { agentNoteTail } from "../../src/core/agent-relay";
import { Bot } from "../../src/core/bot";
import type { Core } from "../../src/core/server";
import { foreign } from "../helpers/typed-fakes";
import { fixture, OTHER, PROJECT, stubTurns, W1 } from "../agent-owner-fake";
import {
  STILL_RUNNING_MS, STILL_RUNNING_TAIL, stillRunningMessage, WorkerCore, workerNoteLine,
  type CoordinatorPort, type RunHandle, type WorkerAdapter, type WorkerLedgerRecord, type WorkerNote, type WorkerStore,
} from "../../src/core/worker-core";

class MemoryStore implements WorkerStore {
  records: WorkerLedgerRecord[] = [];
  load() { return structuredClone(this.records); }
  save(records: readonly WorkerLedgerRecord[]) { this.records = structuredClone([...records]); }
}

class FakeAdapter implements WorkerAdapter {
  readonly kind = "claude-process" as const;
  readonly engine = "claude" as const;
  readonly steersRunning = true;
  reattaches = false;
  handles = new Map<string, RunHandle>();
  start(record: Readonly<WorkerLedgerRecord>, _words: string, run: RunHandle) { this.handles.set(record.id, run); }
  steer() { return true; }
  async stop() { return { cleaned: true }; }
  answer() {}
  recover() { return { state: "clean" as const }; }
  async close() {}
}

const MIN = 60_000;

function setup(options: { take?: boolean; watchRuns?: boolean; maxRunning?: number; store?: MemoryStore; restart?: boolean; reattaches?: boolean } = {}) {
  const adapter = new FakeAdapter();
  adapter.reattaches = options.reattaches ?? false;
  const port: CoordinatorPort = { ack: "none", deliver: () => "taken" };
  const items: HeadItem[] = [];
  const notes: { note: WorkerNote; text: string }[] = [];
  const logs: string[] = [];
  let n = 0;
  const core = new WorkerCore({
    store: options.store ?? new MemoryStore(), port,
    ...(options.maxRunning ? { maxRunning: () => options.maxRunning! } : {}),
    ...(options.restart ? { closeReason: () => "restart" as const, restarted: () => new Set(options.store?.records.map((r) => r.id) ?? []) } : {}), sink: { item: (item) => items.push(item) }, adapters: [adapter], ownerSessionId: () => "coord", log: (line) => logs.push(line),
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, now: () => Date.now(), processStartTime: () => "t",
    note: (note, text) => { notes.push({ note, text }); return options.take ?? true; },
    ...(options.watchRuns === undefined ? {} : { watchRuns: options.watchRuns }),
  });
  return { core, adapter, items, notes, logs };
}

const stillNotes = (notes: { note: WorkerNote }[]) => notes.filter((n) => n.note.stillRunning);

describe("the still-running note", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("after 45 min at work its owner gets one note with the facts, then again every 45 min of the same run", async () => {
    vi.useFakeTimers({ now: 0 });
    const { core, adapter, notes } = setup();
    const { task_id } = await core.handoff("claude-process", { instructions: "Build the importer", name: "Importer" });
    const run = adapter.handles.get(task_id)!;
    await vi.advanceTimersByTimeAsync(40 * MIN);
    run.emit({ type: "toolUse", id: "t1", tool: "Bash", title: "npm run build\nin desktop", detail: "", input: {} });
    await vi.advanceTimersByTimeAsync(5 * MIN - 1);
    expect(stillNotes(notes)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(notes).toHaveLength(1);
    const [first] = notes;
    expect(first!.note).toMatchObject({ id: task_id, run: 1, kind: "report", name: "Importer", files: [], stillRunning: true });
    expect(first!.note.message).toBe("Still running after 45 min, no report yet; last activity 5 min ago; last step: npm run build in desktop.");
    expect(first!.text).toBe(`<app_worker_note task_id="${task_id}" run="1" kind="report" from="app" name="Importer">\n${first!.note.message}\n</app_worker_note>\n${STILL_RUNNING_TAIL}`);
    expect(core.get(task_id)).toMatchObject({ status: "running", run: 1, report: { state: "none" } });
    await vi.advanceTimersByTimeAsync(45 * MIN);
    expect(notes).toHaveLength(2);
    expect(notes[1]!.note.message).toBe("Still running after 1 h 30 min, no report yet; last activity 50 min ago; last step: npm run build in desktop.");
  });

  for (let round = 0; round < 10; round++) {
    it(`a run that reports, or is stopped or cancelled, before 45 min is never noted (round ${round + 1})`, async () => {
      vi.useFakeTimers({ now: 0 });
      const { core, adapter, notes } = setup();
      const done = await core.handoff("claude-process", { instructions: "a", name: "A" });
      const stopped = await core.handoff("claude-process", { instructions: "b", name: "B" });
      const cancelled = await core.handoff("claude-process", { instructions: "c", name: "C" });
      await vi.advanceTimersByTimeAsync(44 * MIN);
      adapter.handles.get(done.task_id)!.emit({ type: "end", end: { how: "normal", finalText: "Done.", error: null, detail: "success" } });
      await core.stopWorker(stopped.task_id);
      await core.cancel(cancelled.task_id);
      await vi.advanceTimersByTimeAsync(5 * STILL_RUNNING_MS);
      expect(notes).toEqual([]);
    });
  }

  it("the worker's own note starts the clock again; a later run gets a clock of its own", async () => {
    vi.useFakeTimers({ now: 0 });
    const { core, adapter, notes } = setup();
    const { task_id } = await core.handoff("claude-process", { instructions: "Import", name: "Importer" });
    await vi.advanceTimersByTimeAsync(30 * MIN);
    core.notifyOwner(task_id, { kind: "report", message: "Half done" });
    await vi.advanceTimersByTimeAsync(44 * MIN);
    expect(stillNotes(notes)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1 * MIN);
    expect(stillNotes(notes).map((n) => n.note.message)).toEqual(["Still running after 1 h 15 min, no report yet; no activity seen since it started."]);
    adapter.handles.get(task_id)!.emit({ type: "end", end: { how: "normal", finalText: "Done.", error: null, detail: "success" } });
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await core.sendToWorker(task_id, "Next part");
    await vi.advanceTimersByTimeAsync(45 * MIN);
    expect(stillNotes(notes).map((n) => [n.note.run, n.note.message])).toEqual([
      [1, "Still running after 1 h 15 min, no report yet; no activity seen since it started."],
      [2, "Still running after 45 min, no report yet; no activity seen since it started."],
    ]);
  });

  it("a worker another bot owns: the note goes to the app for that owner (marked), never to the coordinator", async () => {
    vi.useFakeTimers({ now: 0 });
    const { core, notes, items } = setup();
    const { task_id } = await core.handoff("claude-process", { instructions: "Import", name: "Importer" });
    expect(core.setWorkerOwner(task_id, { botId: "sub-bot", name: "DAFAWU", agentId: "agent-1" })).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(STILL_RUNNING_MS);
    expect(notes).toEqual([]);
    expect(items.filter((item) => item.kind === "workerNote")).toEqual([{
      kind: "workerNote", id: task_id, run: 1, engine: "claude", noteKind: "report", name: "Importer",
      message: "Still running after 45 min, no report yet; no activity seen since it started.", files: [], stillRunning: true,
    }]);
  });

  it("an owner that cannot take it now: logged, and the clock goes on; a satellite's own core keeps no clock", async () => {
    vi.useFakeTimers({ now: 0 });
    const busy = setup({ take: false });
    const { task_id } = await busy.core.handoff("claude-process", { instructions: "Import", name: "Importer" });
    await vi.advanceTimersByTimeAsync(2 * STILL_RUNNING_MS);
    expect(busy.notes).toHaveLength(2);
    expect(busy.logs.filter((line) => line.includes("still-running note not taken"))).toEqual([
      `worker ${task_id} run 1: still-running note not taken by its owner`, `worker ${task_id} run 1: still-running note not taken by its owner`,
    ]);
    const satellite = setup({ watchRuns: false });
    await satellite.core.handoff("claude-process", { instructions: "Import", name: "Importer" });
    await vi.advanceTimersByTimeAsync(3 * STILL_RUNNING_MS);
    expect(satellite.notes).toEqual([]);
  });

  it("an approval card waiting for the user is named; the app's and the link's events are not the worker's activity", async () => {
    vi.useFakeTimers({ now: 0 });
    const { core, adapter, notes } = setup();
    const { task_id } = await core.handoff("claude-process", { instructions: "Deploy", name: "Deployer" });
    const run = adapter.handles.get(task_id)!;
    await vi.advanceTimersByTimeAsync(10 * MIN);
    run.emit({ type: "toolUse", id: "t1", tool: "Bash", title: "git push", detail: "", input: {} });
    await vi.advanceTimersByTimeAsync(23 * MIN);
    run.emit({ type: "permission", nativeId: "p1", tool: "Bash", summary: "git push", input: {} });
    await vi.advanceTimersByTimeAsync(5 * MIN);
    run.emit({ type: "permission", nativeId: "p2", tool: "Bash", summary: "git tag", input: {} });
    run.emit({ type: "permissionCancelled", nativeId: "p2" });
    run.emit({ type: "connectionLost" });
    run.emit({ type: "usage", tokens: { input: 1, output: 1, cacheWrite: 0, cacheRead: 0 }, cost: 0.01 });
    run.emit({ type: "rateLimits", engine: "claude", limits: {} });
    await core.message({ task_id, message: "Go on" });
    await vi.advanceTimersByTimeAsync(7 * MIN);
    expect(notes.map((n) => n.note.message)).toEqual(["Still running after 45 min, no report yet; waiting for the user's approval for 12 min; last activity 7 min ago; last step: git push."]);
    // Answered: the next note names no approval.
    expect(core.answer(`worker:${task_id}:1:p1`, true, {})).toBe(true);
    await vi.advanceTimersByTimeAsync(45 * MIN);
    expect(notes[1]!.note.message).toBe("Still running after 1 h 30 min, no report yet; last activity 52 min ago; last step: git push.");
  });

  it("the owner's words (app_send_message, or the host's own) do not start the clock again", async () => {
    vi.useFakeTimers({ now: 0 });
    const { core, notes } = setup();
    const { task_id } = await core.handoff("claude-process", { instructions: "Import", name: "Importer" });
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(await core.message({ task_id, message: "Use SQLite" })).toMatchObject({ status: "steered", run: 1 });
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(await core.sendToWorker(task_id, "And Postgres later")).toMatchObject({ ok: true, how: "steered", run: 1 });
    await vi.advanceTimersByTimeAsync(15 * MIN);
    expect(notes.map((n) => n.note.message)).toEqual(["Still running after 45 min, no report yet; no activity seen since it started."]);
  });

  it("time spent waiting for a worker slot does not count: the clock starts when the run does", async () => {
    vi.useFakeTimers({ now: 0 });
    const { core, adapter, notes } = setup({ maxRunning: 1 });
    const first = await core.handoff("claude-process", { instructions: "a", name: "First" });
    const second = await core.handoff("claude-process", { instructions: "b", name: "Second" });
    expect(adapter.handles.has(second.task_id)).toBe(false);
    await vi.advanceTimersByTimeAsync(STILL_RUNNING_MS);
    expect(notes.map((n) => n.note.name)).toEqual(["First"]);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    adapter.handles.get(first.task_id)!.emit({ type: "end", end: { how: "normal", finalText: "Done.", error: null, detail: "success" } });
    // The freed slot starts the waiting run at once (its gate is free: no await in between).
    expect(adapter.handles.has(second.task_id)).toBe(true);
    await vi.advanceTimersByTimeAsync(STILL_RUNNING_MS - 1);
    expect(notes.map((n) => n.note.name)).toEqual(["First"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(notes.map((n) => [n.note.name, n.note.message])).toEqual([
      ["First", "Still running after 45 min, no report yet; no activity seen since it started."],
      ["Second", "Still running after 45 min, no report yet; no activity seen since it started."],
    ]);
  });

  it("a run taken up again after a restart (reattach) is watched as the same run", async () => {
    vi.useFakeTimers({ now: 0 });
    const store = new MemoryStore();
    const before = setup({ store, restart: true, reattaches: true });
    const { task_id } = await before.core.handoff("claude-process", { instructions: "Import", name: "Importer" });
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await before.core.close();
    const after = setup({ store, restart: true, reattaches: true });
    expect(after.core.get(task_id)).toMatchObject({ status: "interrupted", run: 1 });
    expect(await after.core.reattach(task_id)).toMatchObject({ ok: true, run: 1 });
    await vi.advanceTimersByTimeAsync(STILL_RUNNING_MS);
    expect(before.notes).toEqual([]);
    expect(after.notes.map((n) => [n.note.run, n.note.message])).toEqual([[1, "Still running after 45 min, no report yet; no activity seen since it started."]]);
  });

  it("a closed core notes nothing more", async () => {
    vi.useFakeTimers({ now: 0 });
    const { core, notes } = setup();
    await core.handoff("claude-process", { instructions: "Import", name: "Importer" });
    await core.close();
    await vi.advanceTimersByTimeAsync(3 * STILL_RUNNING_MS);
    expect(notes).toEqual([]);
  });

  it("its words: one clean line, hours shown past an hour; the chat line and the moved owner's tail", () => {
    expect(stillRunningMessage({ elapsedMs: 135 * MIN, idleMs: 0, step: "a\u0007b c" })).toBe("Still running after 2 h 15 min, no report yet; last activity 0 min ago; last step: a b c.");
    expect(stillRunningMessage({ elapsedMs: 120 * MIN, idleMs: null, step: null })).toBe("Still running after 2 h, no report yet; no activity seen since it started.");
    expect(stillRunningMessage({ elapsedMs: 50 * MIN, idleMs: 3 * MIN, step: null, approvalMs: 3 * MIN })).toBe("Still running after 50 min, no report yet; waiting for the user's approval for 3 min; last activity 3 min ago.");
    expect(workerNoteLine({ kind: "report", name: "Importer", message: "Still running after 45 min.", files: [], stillRunning: true })).toBe('Worker "Importer": Still running after 45 min.');
    const tail = agentNoteTail({ kind: "report", host: "Main", agentId: "agent-1", stillRunning: true });
    expect(tail).toContain("The app sent this, not the agent you own (it runs on Main)");
    expect(tail).toContain("<no-reply/>");
    expect(tail).toContain('<agent-message to="agent-1">');
  });
});

describe("a moved worker's still-running note reaches its current owner", () => {
  const opened: Core[] = [];
  afterEach(async () => { vi.restoreAllMocks(); for (const core of opened.splice(0)) await core.shutdown(); });

  it.each(["codex", "agy", "claude"] as const)("a worker hosted by a %s bot: the owner's head hears the app's note with the agent tags; plugins do not", async (engine) => {
    stubTurns();
    const f = fixture(engine);
    opened.push(f.core);
    const delivered: { bot: string; text: string }[] = [];
    vi.spyOn(Bot.prototype, "deliverTo").mockImplementation(function (this: Bot, _head, text) {
      delivered.push({ bot: this.id, text });
      return foreign<ReturnType<Bot["deliverTo"]>>({ id: `turn-${delivered.length}`, messageId: "m", open: false, done: new Promise(() => {}) });
    });
    const owner = f.bots.get(OTHER)!;
    const plugins = vi.fn();
    owner.options.workerNoted = plugins;
    const moved = await f.core.moveAgent(PROJECT, W1, { kind: "bot", botId: OTHER });
    f.bots.get(PROJECT)!.workers.workerNoted({ kind: "workerNote", id: W1, run: 1, engine, noteKind: "report", name: "Research the API", message: "Still running after 45 min, no report yet; last activity 2 min ago.", files: [], stillRunning: true });
    expect(delivered.map((d) => d.bot)).toEqual([OTHER]);
    expect(delivered[0]!.text).toMatch(new RegExp(`^<app_worker_note task_id="${moved.agentId}" run="1" kind="report" from="app" name="[^"]+">\\nStill running after 45 min, no report yet; last activity 2 min ago.\\n</app_worker_note>\\nThe app sent this, not the agent you own`));
    expect(delivered[0]!.text).toContain(`<agent-message to="${moved.agentId}">`);
    expect(plugins).not.toHaveBeenCalled();
  });
});
