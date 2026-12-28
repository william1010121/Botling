// An Antigravity bot's workers over an explicit restart: each run the restart cut goes on as the same run in its own ACP
// conversation (session/load), told that its last tool call may or may not have happened; one that cannot go on ends as
// interrupted and its coordinator is told with its task id; a finished report still owed is given once; and the restart is
// not blocked for having them. Nothing is launched but idle node children; the ACP peer is a replay.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgyConfig } from "../../src/core/agent/agy";
import { AgyAcpHead } from "../../src/core/agent/agy-acp-head";
import { AgyAcpProtocol } from "../../src/core/agent/agy-acp-protocol";
import { AGY_CONVERSATION_GONE } from "../../src/core/agent/agy-acp-wire";
import { AgyWorkers, type AgyWorkerHead } from "../../src/core/agent/agy-workers";
import type { HeadItem } from "../../src/core/agent/codex";
import type { HeadHandlers } from "../../src/core/agent/head";
import { Bot } from "../../src/core/bot";
import { processStartTime } from "../../src/core/process/kill-tree";
import { processTreeAdapter, type ManagedProcess } from "../../src/core/process/tree";
import { NOTE_RESTART, NOTE_RESTART_LAST_TOOL, neverFinishedNote } from "../../src/core/prompt-arch/notes";
import {
  INTERRUPTED_REPORT, WorkerCore, WorkerLedger, type RecoverResult, type RunHandle, type WorkerAdapter, type WorkerCoreFactory, type WorkerLedgerRecord, type WorkerReport,
} from "../../src/core/worker-core";
import { tempDir } from "../helpers";
import { foreign } from "../helpers/typed-fakes";

// Only the coordinator's head below starts its workers through the router; the others get their factory from the test.
const router = vi.hoisted(() => ({ started: [] as { sessionId: string; resume: boolean }[] }));
vi.mock("../../src/core/agent/agy-capabilities", () => ({ agyWorkerRuntimeEnabled: () => true }));
vi.mock("../../src/core/agent/agy-worker-router", () => ({
  createAgyWorkerHead: (config: AgyConfig, handlers: HeadHandlers): AgyWorkerHead => {
    router.started.push({ sessionId: config.sessionId, resume: config.resume });
    return { start() { handlers.onItem({ kind: "init", sessionId: config.sessionId }); }, send() {}, answer() {}, async terminate() { return { killed: [], forced: false }; } };
  },
}));

const TASK = "13571234-1234-4234-8234-123456789012";
const SESSION = "12345678-1234-4123-8456-123456789012";
const SINCE = 5_000;
/** No process has it, so its old group is confirmed gone. */
const GONE = { pid: 2147483646, started: "fixture" };

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const clean of cleanups.splice(0).reverse()) await clean(); });

const record = (over: Partial<WorkerLedgerRecord> = {}): WorkerLedgerRecord => ({
  v: 3, id: TASK, engine: "agy", adapter: "agy-acp", name: "Table", instructions: "Write the table", type: null, ownerSessionId: "owner", run: 2,
  status: "interrupted", interruptedBy: "restart", recovery: "required", report: { state: "none", attempts: 0, status: "interrupted", text: INTERRUPTED_REPORT.restart },
  conversationId: SESSION, processes: [GONE], createdAt: 1_000, runStartedAt: 1_000, endedAt: SINCE + 1, engineData: {}, ...over,
});

/** The member's ledger on disk, and each app's life over it. */
function member(records: WorkerLedgerRecord[] = []) {
  const home = tempDir("agy-restart-workers");
  const file = join(home, "worker-ledger.json");
  if (records.length) writeFileSync(file, JSON.stringify({ version: 3, imported: [], records }));
  const life = (factory: (config: AgyConfig, handlers: HeadHandlers) => AgyWorkerHead, options: { restartedAt?: number; closeReason?: "quit" | "restart"; session?: string } = {}) => {
    const items: HeadItem[] = [], reports: { id: string; text: string; run: number }[] = [];
    const core: WorkerCoreFactory = (given) => new WorkerCore({ ...given, store: new WorkerLedger(file), closeReason: () => options.closeReason ?? "quit" });
    const workers = new AgyWorkers({ command: "replay", cwd: home, acpHome: join(home, "acp"), sessionId: options.session ?? "owner", resume: true },
      (item) => items.push(item), (id, text, run) => reports.push({ id, text, run }), factory, core, options.restartedAt);
    cleanups.push(() => workers.close().catch(() => undefined));
    return { workers, items, reports };
  };
  const ledger = (id = TASK) => (JSON.parse(readFileSync(file, "utf8")) as { records: WorkerLedgerRecord[] }).records.find((r) => r.id === id)!;
  return { home, life, ledger };
}

/** ACP over a replay peer that knows only the saved conversation (`known: false`: not even that one). */
function replay(known = true) {
  const frames: Record<string, any>[] = [];
  const factory = (config: AgyConfig, handlers: HeadHandlers): AgyWorkerHead => {
    const protocol: AgyAcpProtocol = new AgyAcpProtocol(config, (frame) => {
      frames.push(frame);
      queueMicrotask(() => {
        const answer = (result: unknown) => protocol.receive({ jsonrpc: "2.0", id: frame.id, result });
        if (frame.method === "initialize") return answer({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
        if (frame.id === undefined) return;
        if (!known || frame.params?.sessionId !== SESSION) return protocol.receive({ jsonrpc: "2.0", id: frame.id, error: { code: -32002, message: "not found" } });
        if (frame.method === "session/set_config_option") return answer({ configOptions: [{ id: "mode", currentValue: "default" }] });
        if (frame.method !== "session/prompt") return answer({});
        protocol.receive({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The table is written." } } } });
        answer({ stopReason: "end_turn" });
      });
    }, handlers.onItem, (error) => handlers.onExit({ code: 1, signal: null, stderr: error.message, expected: false, silent: true }));
    return { start() {}, send(words, id) { void protocol.send(words, id).catch(() => undefined); }, answer() {},
      async terminate() { protocol.close(); return { killed: [], forced: false }; } };
  };
  const sent = (method: string) => frames.filter((frame) => frame.method === method);
  return { factory, frames, sent };
}
const never = () => { throw new Error("No worker may start"); };
const idleChild = (cwd: string): ManagedProcess => {
  const child = processTreeAdapter().spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { cwd, env: { PATH: process.env.PATH } });
  cleanups.push(() => child.terminate({ graceMs: 50 }));
  return child;
};

describe("a worker the restart cut", () => {
  it("goes on in its own conversation as the same run, with the words it had not read, and reports once under its id", async () => {
    const at = Date.now(), m = member();
    let handlers!: HeadHandlers;
    const first = m.life((config, given) => {
      handlers = given;
      const child = idleChild(m.home);
      return { start() { config.processStarted?.(child.pid); given.onItem({ kind: "init", sessionId: SESSION }); }, send() {}, answer() {}, offerInsert: () => true,
        terminate: (graceMs) => child.terminate({ graceMs: graceMs ?? 50 }) };
    }, { closeReason: "restart" });
    const { task_id: id } = await first.workers.tool("app_handoff", { instructions: "Write the table", name: "Table" });
    handlers.onItem({ kind: "toolUse", id: "t1", tool: "other", title: "botling_run_command", detail: "make", input: {}, parent: null });
    await first.workers.tool("app_send_message", { task_id: id, run: 1, message: "Leave out the second column" });
    await first.workers.close();
    expect(m.ledger(id)).toMatchObject({ status: "interrupted", interruptedBy: "restart", conversationId: SESSION, engineData: { unread: ["Leave out the second column"] } });

    const acp = replay(), second = m.life(acp.factory, { restartedAt: at });
    // Not before the coordinator's own conversation is open.
    expect(acp.frames).toEqual([]);
    await second.workers.resumeRestarted();
    await vi.waitFor(() => expect(second.reports).toHaveLength(1));
    expect(acp.sent("session/new")).toEqual([]);
    expect(acp.sent("session/load")).toMatchObject([{ params: { sessionId: SESSION } }]);
    expect(acp.sent("session/prompt")).toHaveLength(1);
    const words = acp.sent("session/prompt")[0]!.params.prompt.map((part: { text?: string }) => part.text ?? "").join("");
    for (const part of [NOTE_RESTART, NOTE_RESTART_LAST_TOOL, "Write the table", "Leave out the second column"]) expect(words).toContain(part);
    expect(second.reports[0]).toMatchObject({ id, run: 1 });
    expect(second.reports[0]!.text).toContain(`task_id="${id}" run="1" engine="agy" status="completed"`);
    expect(second.reports[0]!.text).toContain("The table is written.");
    expect(m.ledger(id)).toMatchObject({ run: 1, segment: 1, status: "done", conversationId: SESSION });
    expect(m.ledger(id).engineData.unread).toBeUndefined();
    // Asked again, nothing goes twice.
    await second.workers.resumeRestarted();
    expect(acp.sent("session/prompt")).toHaveLength(1);
    expect(second.reports).toHaveLength(1);
  });

  it("is told what its background commands came to, not its coordinator", async () => {
    const lost = neverFinishedNote(["sleep 900"]);
    const m = member([record({ report: { state: "pending", attempts: 0, status: "interrupted", text: `make: exit 0\n${lost}\n\nIts last report:\n${INTERRUPTED_REPORT.restart}` } })]);
    const acp = replay(), second = m.life(acp.factory, { restartedAt: SINCE });
    expect(second.reports).toEqual([]);
    await second.workers.resumeRestarted();
    await vi.waitFor(() => expect(second.reports).toHaveLength(1));
    const words = JSON.stringify(acp.sent("session/prompt")[0]!.params.prompt);
    expect(words).toContain("make: exit 0"); expect(words).toContain("never finished"); expect(words).not.toContain("Its last report");
    expect(second.reports[0]!.text).toContain('status="completed"');
  });

  it("ends as interrupted when its conversation cannot be loaded, and the coordinator is told with its id; never a new session", async () => {
    const lost = neverFinishedNote(["sleep 900"]);
    const m = member([record({ report: { state: "none", attempts: 0, status: "interrupted", text: `${INTERRUPTED_REPORT.restart}\n\n${lost}` }, engineData: { unread: ["Leave out the second column"] } })]);
    const acp = replay(false), second = m.life(acp.factory, { restartedAt: SINCE });
    await second.workers.resumeRestarted();
    await vi.waitFor(() => expect(second.reports).toHaveLength(1));
    expect(acp.sent("session/load")).toHaveLength(1);
    expect(acp.sent("session/new")).toEqual([]); expect(acp.sent("session/prompt")).toEqual([]);
    expect(second.reports[0]!.text).toContain(`task_id="${TASK}" run="2" engine="agy" status="interrupted"`);
    expect(second.reports[0]!.text).toContain(AGY_CONVERSATION_GONE.replace(/\.$/, "")); expect(second.reports[0]!.text).toContain(lost);
    // The words it never read are still its own, for a follow-up.
    expect(m.ledger()).toMatchObject({ status: "interrupted", interruptedBy: "restart", engineData: { unread: ["Leave out the second column"] } });
    expect(second.workers.running).toEqual([]);
  });

  it("with no saved conversation is told as interrupted; nothing starts", async () => {
    const m = member([record({ conversationId: null })]), second = m.life(never, { restartedAt: SINCE });
    await second.workers.resumeRestarted();
    expect(second.reports).toMatchObject([{ id: TASK, run: 2, text: expect.stringContaining('status="interrupted"') }]);
    expect(second.reports[0]!.text).toContain("no saved conversation");
    // The coordinator reads it like other reports.
    expect(second.workers.beginReport(TASK, 2)).toBe(true);
  });

  it("does not start while its old process group may be alive (CS-15): told as interrupted, still to be recovered", async () => {
    const child = idleChild(tempDir("agy-restart-workers-old"));
    const m = member([record({ processes: [{ pid: child.pid, started: processStartTime(child.pid)! }] })]), second = m.life(never, { restartedAt: SINCE });
    await second.workers.resumeRestarted();
    expect(second.reports).toMatchObject([{ id: TASK, text: expect.stringContaining('status="interrupted"') }]);
    expect(second.reports[0]!.text).toContain("cleanup has not been verified");
    expect(m.ledger()).toMatchObject({ status: "interrupted", recovery: "required" });
  });

  it("of a conversation that was replaced is told to the one that follows it", async () => {
    const m = member([record()]), second = m.life(never, { restartedAt: SINCE, session: "newer" });
    await second.workers.resumeRestarted();
    expect(second.reports).toMatchObject([{ id: TASK, text: expect.stringContaining('status="interrupted"') }]);
  });
});

it("a finished report still owed is given once and never resumed over; older cuts, crashes and stopped workers stay as they are", async () => {
  const id = (n: number) => `0000000${n}-1234-4234-8234-123456789012`;
  const m = member([
    record({ id: id(1), status: "done", interruptedBy: undefined, recovery: undefined, report: { state: "pending", attempts: 0, status: "done", text: "Finished before the restart." } }),
    record({ id: id(2), endedAt: SINCE - 1 }), record({ id: id(3), interruptedBy: "crash" }), record({ id: id(4), engineData: { stopped: true } }),
  ]);
  const second = m.life(never, { restartedAt: SINCE });
  expect(second.reports).toEqual([]);
  await second.workers.resumeRestarted();
  await second.workers.resumeRestarted();
  expect(second.reports).toMatchObject([{ id: id(1), text: expect.stringContaining("Finished before the restart.") }]);
  for (const n of [2, 3, 4]) expect(m.ledger(id(n))).toMatchObject({ status: "interrupted", report: { state: "none" } });
});

describe("what changes while its old processes are being checked (CS-02)", () => {
  function setup() {
    let settle!: (result: RecoverResult) => void;
    const started: RunHandle[] = [], items: HeadItem[] = [], reports: WorkerReport[] = [];
    const adapter: WorkerAdapter = { kind: "agy-acp", engine: "agy", steersRunning: true, resumesAfterRestart: true, start: (_r, _words, run) => { started.push(run); },
      stop: () => ({ cleaned: true }), answer() {}, recover: () => new Promise((resolve) => { settle = resolve; }), async close() {} };
    const saved = [record()];
    const core = new WorkerCore({ store: { load: () => structuredClone(saved), save() {} }, port: { ack: "checkpoint", deliver: (report) => { reports.push(report); return "queued"; } },
      sink: { item: (item) => items.push(item) }, adapters: [adapter], ownerSessionId: () => "owner", log() {}, watchRuns: false });
    return { core, started, items, reports, settle: (result: RecoverResult) => settle(result) };
  }
  const blocked: RecoverResult = { state: "blocked", reason: "Still alive." };

  it("a worker moved to another bot meanwhile is reported to that bot, not to the coordinator", async () => {
    const h = setup(), done = h.core.resumeInterrupted(SINCE);
    expect(h.core.setWorkerOwner(TASK, { botId: "other", name: "Other", agentId: "other-agent" })).toEqual({ ok: true });
    h.settle(blocked);
    await done;
    expect(h.started).toEqual([]); expect(h.reports).toEqual([]);
    expect(h.items.filter((item) => item.kind === "workerReport")).toMatchObject([{ id: TASK, run: 2, status: "interrupted" }]);
  });

  it("an app that closes meanwhile starts nothing and says nothing", async () => {
    const h = setup(), done = h.core.resumeInterrupted(SINCE);
    await h.core.close();
    h.settle({ state: "clean" });
    await done;
    expect(h.started).toEqual([]); expect(h.reports).toEqual([]);
    expect(h.core.get(TASK)).toMatchObject({ status: "interrupted", report: { state: "none" } });
  });
});

describe("the coordinator's head", () => {
  /** What its protocol and tool bridge reach, without a process. */
  type Inside = { connectTools(cwd: string, home: string): Promise<unknown>; protocolItem(item: HeadItem): void; workers: AgyWorkers };
  async function setup(records: WorkerLedgerRecord[], since?: number) {
    router.started.length = 0;
    const m = member(records), cwd = join(m.home, "workspace"), acpHome = join(m.home, "acp"), order: string[] = [];
    mkdirSync(cwd); mkdirSync(acpHome);
    const core: WorkerCoreFactory = (given) => new WorkerCore({ ...given, store: new WorkerLedger(join(m.home, "worker-ledger.json")) });
    const head = new AgyAcpHead({ command: "/never-spawned", cwd, acpHome, sessionId: "owner", resume: true, canStartReport: () => false },
      { onItem: (item) => { if (item.kind === "init") order.push("init"); }, onExit() {} }, undefined,
      { core, ...(since === undefined ? {} : { restart: { since, taken: () => order.push("taken") } }) });
    cleanups.push(() => head.terminate());
    const inside = foreign<Inside>(head);
    await inside.connectTools(cwd, acpHome);
    return { m, head, inside, order };
  }

  it("takes the restart and resumes the workers once its own conversation is open, and only then", async () => {
    const h = await setup([record()], SINCE);
    expect(h.order).toEqual([]); expect(router.started).toEqual([]);
    h.inside.protocolItem({ kind: "init", sessionId: "owner" });
    expect(h.order).toEqual(["init", "taken"]);
    await vi.waitFor(() => expect(router.started).toEqual([{ sessionId: SESSION, resume: true }]));
    expect(h.m.ledger()).toMatchObject({ run: 2, segment: 1, status: "running" });
  });

  it("whose conversation is named only now: the worker follows it to the new name, then resumes", async () => {
    const h = await setup([record()], SINCE);
    h.inside.protocolItem({ kind: "init", sessionId: "named-now" });
    await vi.waitFor(() => expect(router.started).toEqual([{ sessionId: SESSION, resume: true }]));
    expect(h.m.ledger()).toMatchObject({ run: 2, segment: 1, status: "running", ownerSessionId: "named-now" });
  });

  it("without a restart behind it resumes nothing", async () => {
    const h = await setup([record()]);
    h.inside.protocolItem({ kind: "init", sessionId: "owner" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.order).toEqual(["init"]); expect(router.started).toEqual([]);
    expect(h.m.ledger()).toMatchObject({ status: "interrupted" });
  });

  it("blocks a restart only while a worker's report is being shown", async () => {
    const h = await setup([record({ status: "done", interruptedBy: undefined, recovery: undefined, report: { state: "pending", attempts: 0, status: "done", text: "Finished." } })]);
    expect(h.head.restartBlocker).toBeUndefined();
    expect(h.inside.workers.beginReport(TASK, 2)).toBe(true);
    expect(h.head.restartBlocker).toContain("report delivery is uncertain");
  });
});

describe("restartEntries", () => {
  const entryOf = (over: object) => {
    const bot = { owner: { id: "chat" }, engine: "agy", partner: null, peers: [], readOnly: false, turn: null, queue: [], approvals: new Map(), managedPending: true,
      head: { capabilities: { confirmsRestartTurn: false } }, subagents: { running: [{ id: TASK, type: "agy-worker", steps: [] }] }, session: { sessionId: "owner", started: true }, ...over };
    return Bot.prototype.restartEntries.call(foreign<Bot>(bot))[0]!;
  };

  it("an Antigravity bot with its workers at work is not blocked, its Codex workers neither", () => {
    expect(entryOf({}).blocked).toBeUndefined();
    expect(entryOf({}).restartedAt).toEqual(expect.any(Number));
    expect(entryOf({ subagents: { running: [{ id: TASK, type: "codex-worker", steps: [] }] } }).blocked).toBeUndefined();
  });

  it("the other blockers stay: a worker's open approval, a report being shown, a child that is no app worker", () => {
    expect(entryOf({ approvals: new Map([["card", { requestId: `worker:${TASK}:1:7` }]]) }).blocked).toContain("permission decision");
    expect(entryOf({ head: { capabilities: { confirmsRestartTurn: false }, restartBlocker: "Worker report delivery is uncertain." } }).blocked).toContain("uncertain");
    expect(entryOf({ subagents: { running: [{ id: "x", type: "general-purpose", steps: [] }] } }).blocked).toContain("no safe restart contract");
  });

  it("Codex answers as before: its head names its workers, and without them the child still blocks", () => {
    const codex = (restartWorkers: unknown[]) => entryOf({ engine: "codex", head: { capabilities: { confirmsRestartTurn: true }, restartWorkers }, subagents: { running: [{ id: TASK, type: "codex-worker", steps: [] }] } });
    expect(codex([{ id: TASK }]).blocked).toBeUndefined();
    expect(codex([]).blocked).toContain("no safe restart contract");
  });
});

