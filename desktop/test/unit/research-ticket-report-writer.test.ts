// The research tickets' report writer: an app_handoff in REPORT_WRITER_GROUP runs on the writer's own choice (a bot's:
// DEFAULT_REPORT_WRITER), and
// while the project's last writer was at work within REPORT_WRITER_KEEP_MS on the engine, model and effort that choice
// resolves to now, the handoff is that writer's next run (user decision 2026-12-15: a different choice starts a new writer).
import { expect, it } from "vitest";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { DEFAULT_REPORT_WRITER, REPORT_WRITER_GROUP, REPORT_WRITER_KEEP_MS } from "../../src/contract/research-tickets";
import { WorkerCore, type CoordinatorPort, type RunHandle, type WorkerCoreOptions, type WorkerAdapter, type WorkerAdapterKind, type WorkerCoreFactory, type WorkerLedgerRecord } from "../../src/core/worker-core";
import { Bot } from "../../src/core/bot";
import { AgyWorkers } from "../../src/core/agent/agy-workers";
import { ClaudeWorkers } from "../../src/core/agent/claude-workers";
import { CodexSession, type CodexOutput } from "../../src/core/agent/codex";
import { mainProfile } from "../../src/core/store/workspace";
import { ProcessLedger } from "../../src/core/process/ledger";
import { tempDir, until } from "../helpers";

type Engine = "claude" | "codex" | "agy";
const KINDS = { claude: "claude-process", codex: "codex-thread", agy: "agy-acp" } as const;

class Adapter implements WorkerAdapter {
  readonly steersRunning = true;
  runs: { id: string; run: number; words: string; model: unknown; effort: unknown }[] = [];
  steered: string[] = [];
  handles = new Map<string, RunHandle>();
  /** While set, a run's start is still under way (the core holds the worker busy). */
  gate: Promise<void> | null = null;
  constructor(readonly engine: Engine, readonly kind: WorkerAdapterKind = KINDS[engine]) {}
  prepare = (request: { model: string | null; args: { effort?: unknown } }) => ({ engineData: { model: request.model, effort: request.args.effort } });
  start(record: Readonly<WorkerLedgerRecord>, words: string, run: RunHandle) {
    this.runs.push({ id: record.id, run: run.run, words, model: record.engineData.model, effort: record.engineData.effort });
    this.handles.set(record.id, run);
    return this.gate ?? undefined;
  }
  steer(_record: Readonly<WorkerLedgerRecord>, words: string) { this.steered.push(words); return true; }
  stop() { return { cleaned: true }; }
  answer() {}
  recover() { return { state: "clean" as const }; }
  async close() {}
  end(id: string) { this.handles.get(id)!.emit({ type: "end", end: { how: "normal", finalText: "report", error: null, detail: "success" } }); }
}

function setup(writer: { engine: Engine; model: string | null; effort?: string | null } | undefined, ack: "none" | "checkpoint" = "none", answer: "taken" | "busy" = "taken",
  more: Partial<WorkerCoreOptions> = {}) {
  let time = 1_000_000;
  const adapters = { claude: new Adapter("claude"), agy: new Adapter("agy") };
  const port: CoordinatorPort = { ack, deliver: () => answer };
  let n = 0;
  const core = new WorkerCore({
    store: { load: () => [], save() {} }, port, sink: { item() {} }, adapters: [adapters.claude, adapters.agy],
    ownerSessionId: () => "owner", log() {}, now: () => time, newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    processStartTime: () => "t", reportWriter: () => writer, ...more,
  });
  const handoff = async (args: Record<string, unknown>) => { const route = core.route(args); return core.handoff(route.kind, route.args); };
  return { core, adapters, handoff, later: (ms: number) => { time += ms; } };
}

const writerJob = (words: string, more: Record<string, unknown> = {}) => ({ instructions: words, group: REPORT_WRITER_GROUP, ...more });

it("runs the report writer on its own choice, whatever the coordinator named", async () => {
  const { adapters, handoff } = setup({ engine: "agy", model: "gemini-pro", effort: "high" });
  await handoff(writerJob("T-01 Q1", { engine: "claude", model: "opus", effort: "low" }));
  expect(adapters.claude.runs).toEqual([]);
  expect(adapters.agy.runs).toMatchObject([{ run: 1, words: "T-01 Q1", model: "gemini-pro", effort: "high" }]);
  // Another group, or none, is any other handoff.
  await handoff({ instructions: "research", group: "T-01", engine: "claude", model: "opus" });
  expect(adapters.claude.runs).toMatchObject([{ model: "opus" }]);
  // Null model and effort: the engine's own worker default.
  const plain = setup({ engine: "agy", model: null, effort: null });
  await plain.handoff(writerJob("T-02 Q1", { model: "named" }));
  expect(plain.adapters.agy.runs).toMatchObject([{ model: null, effort: undefined }]);
});

it("runs a bot's writer on Neon Low, on a named Neon variant for one handoff, and on Neon Low for any other name (user decision 2026-12-16)", async () => {
  const s = setup({ ...DEFAULT_REPORT_WRITER });
  const low = await s.handoff(writerJob("T-01 Q1"));
  expect(s.adapters.agy.runs.at(-1)).toMatchObject({ id: low.task_id, model: "gemini-4-neon-low", effort: undefined });
  s.adapters.agy.end(low.task_id);
  // The user asks for a better redo: the coordinator names High; a different choice, so a new writer at once.
  const high = await s.handoff(writerJob("T-01 Q1 redo", { model: " gemini-4-neon-high ", effort: "low" }));
  expect(high.task_id).not.toBe(low.task_id);
  expect(high.continued).toBeUndefined();
  expect(s.adapters.agy.runs.at(-1)).toMatchObject({ id: high.task_id, run: 1, model: "gemini-4-neon-high", effort: undefined });
  s.adapters.agy.end(high.task_id);
  // High again within the hour: the same writer goes on.
  expect(await s.handoff(writerJob("T-01 Q2", { model: "gemini-4-neon-high" }))).toMatchObject({ task_id: high.task_id, run: 2, continued: true });
  s.adapters.agy.end(high.task_id);
  // Another engine or model falls back to Neon Low on Antigravity (fail closed, not passed through): a new writer again.
  const other = await s.handoff(writerJob("T-02 Q1", { engine: "claude", model: "opus" }));
  expect(other.task_id).not.toBe(high.task_id);
  expect(s.adapters.claude.runs).toEqual([]);
  expect(s.adapters.agy.runs.at(-1)).toMatchObject({ id: other.task_id, run: 1, model: "gemini-4-neon-low" });
  s.adapters.agy.end(other.task_id);
  // Naming Low is the default: the Low writer goes on.
  expect(await s.handoff(writerJob("T-02 Q2", { model: "gemini-4-neon-low" }))).toMatchObject({ task_id: other.task_id, run: 2, continued: true });
});

it("continues the project's writer within the hour, and starts a new one after it", async () => {
  const { adapters, handoff, later } = setup({ engine: "agy", model: null });
  const first = await handoff(writerJob("T-01 Q1"));
  expect(first.continued).toBeUndefined();
  adapters.agy.end(first.task_id);
  later(REPORT_WRITER_KEEP_MS - 60_000);
  const again = await handoff(writerJob("T-02 Q1"));
  expect(again).toMatchObject({ task_id: first.task_id, run: 2, continued: true });
  expect(adapters.agy.runs.map(run => [run.id, run.run, run.words])).toEqual([[first.task_id, 1, "T-01 Q1"], [first.task_id, 2, "T-02 Q1"]]);
  // At work: the new job joins its run.
  const steered = await handoff(writerJob("T-02 Q2"));
  expect(steered).toMatchObject({ task_id: first.task_id, run: 2, continued: true });
  expect(adapters.agy.steered).toEqual(["T-02 Q2"]);
  adapters.agy.end(first.task_id);
  later(REPORT_WRITER_KEEP_MS + 1);
  const fresh = await handoff(writerJob("T-03 Q1"));
  expect(fresh.task_id).not.toBe(first.task_id);
  expect(fresh.continued).toBeUndefined();
});

it("starts a new writer when the choice's engine changed or the last report is not settled", async () => {
  // The setting is read on every handoff: moved from agy to claude, the agy writer is not continued.
  const writer: { engine: Engine; model: string | null } = { engine: "agy", model: null };
  const moving = setup(writer);
  const a = await moving.handoff(writerJob("one"));
  moving.adapters.agy.end(a.task_id);
  writer.engine = "claude";
  const b = await moving.handoff(writerJob("two"));
  expect(b.task_id).not.toBe(a.task_id);
  expect(b.continued).toBeUndefined();
  expect(moving.adapters.claude.runs).toMatchObject([{ id: b.task_id, words: "two" }]);
  // Under the checkpoint policy a report the coordinator was not shown yet keeps that writer as it is (one it was shown is
  // settled by the same-task follow-up, as app_send_message's is).
  const shown = setup({ engine: "agy", model: null }, "checkpoint");
  const e = await shown.handoff(writerJob("one"));
  shown.adapters.agy.end(e.task_id);
  expect(await shown.handoff(writerJob("two"))).toMatchObject({ task_id: e.task_id, continued: true });
  const held = setup({ engine: "agy", model: null }, "checkpoint", "busy");
  const c = await held.handoff(writerJob("one"));
  held.adapters.agy.end(c.task_id);
  const d = await held.handoff(writerJob("two"));
  expect(d.task_id).not.toBe(c.task_id);
});

it("starts a new writer at once when the model or effort changes; Default and the model it resolves to are one choice", async () => {
  const writer: { engine: Engine; model: string | null; effort: string | null } = { engine: "agy", model: null, effort: null };
  const s = setup(writer, "none", "taken", { workerPreset: () => ({ model: "gemini-pro", effort: "medium" }) });
  const a = await s.handoff(writerJob("one"));
  s.adapters.agy.end(a.task_id);
  // Antigravity's worker default is gemini-pro at medium: naming them is no change.
  Object.assign(writer, { model: "gemini-pro", effort: "medium" });
  expect(await s.handoff(writerJob("two"))).toMatchObject({ task_id: a.task_id, run: 2, continued: true });
  s.adapters.agy.end(a.task_id);
  writer.model = "gemini-flash";
  const b = await s.handoff(writerJob("three"));
  expect(b.task_id).not.toBe(a.task_id);
  expect(b.continued).toBeUndefined();
  s.adapters.agy.end(b.task_id);
  writer.effort = "high";
  const c = await s.handoff(writerJob("four"));
  expect(c.task_id).not.toBe(b.task_id);
  expect(s.adapters.agy.runs.at(-1)).toMatchObject({ id: c.task_id, run: 1, model: "gemini-flash", effort: "high" });
  s.adapters.agy.end(c.task_id);
  // Unchanged since: the newest writer goes on.
  expect(await s.handoff(writerJob("five"))).toMatchObject({ task_id: c.task_id, run: 2, continued: true });
});

it("counts the hour from the writer's last job, not from when it was made", async () => {
  const { adapters, handoff, later } = setup({ engine: "agy", model: null });
  const first = await handoff(writerJob("a long job"));
  later(50 * 60_000);
  adapters.agy.end(first.task_id);
  // 80 minutes after it was made, 30 after its job ended.
  later(30 * 60_000);
  expect(await handoff(writerJob("next"))).toMatchObject({ task_id: first.task_id, run: 2, continued: true });
});

it("starts a new writer when the last one was moved to another bot", async () => {
  const { core, adapters, handoff } = setup({ engine: "agy", model: null });
  const first = await handoff(writerJob("one"));
  adapters.agy.end(first.task_id);
  expect(core.setWorkerOwner(first.task_id, { botId: "OTHER", name: "Other bot", agentId: "agent" })).toEqual({ ok: true });
  const next = await handoff(writerJob("two"));
  expect(next.task_id).not.toBe(first.task_id);
  expect(next.continued).toBeUndefined();
  expect(adapters.agy.runs.map(run => [run.id, run.words])).toEqual([[first.task_id, "one"], [next.task_id, "two"]]);
});

it("starts a new writer when the last one cannot take the job now (its next run still starting)", async () => {
  const { adapters, handoff } = setup({ engine: "agy", model: null });
  const first = await handoff(writerJob("one"));
  adapters.agy.end(first.task_id);
  let open!: () => void;
  adapters.agy.gate = new Promise<void>(resolve => { open = resolve; });
  // Two jobs at once: the first becomes its next run; while that run starts the writer is busy, so the second gets a new writer.
  const both = Promise.all([handoff(writerJob("two")), handoff(writerJob("three"))]);
  await Promise.resolve();
  open();
  const [two, three] = await both;
  expect(two).toMatchObject({ task_id: first.task_id, run: 2, continued: true });
  expect(three.task_id).not.toBe(first.task_id);
  expect(three.continued).toBeUndefined();
});

it("runs a bot's writer on Antigravity, Gemini 4 Neon Low unless a Neon variant is named (no setting, user decisions 2026-12-15, 2026-12-16)", () => {
  expect(DEFAULT_REPORT_WRITER).toEqual({ engine: "agy", model: "gemini-4-neon-low", effort: null,
    models: ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh"] });
});

// A Codex coordinator's own Codex workers are made in its session (a task id chosen there); the writer goes through the core.
const PAIRS = [["claude", "agy"], ["codex", "agy"], ["agy", "agy"], ["codex", "codex"]] as const;
for (const [coordinator, writerEngine] of PAIRS) it(`a ${coordinator} coordinator's app_handoff reaches the same ${writerEngine} writer`, async () => {
  const profile = mainProfile(tempDir("writer-owner"));
  mkdirSync(profile.storeDir, { recursive: true });
  const bot = new Bot({ profile, deferStartup: true, ledger: new ProcessLedger(join(profile.storeDir, "ledger.json")),
    headConfig() { throw Error("unexpected spawn"); },
    prompts: () => ({ system: "", codexWorkerSystem: "", headsRule: "", wake: "", tidy: "", handoff: "", resume: "" }), emit() {}, log() {},
    approvalTimeoutMs: 100, idleMs: 60000, interruptGraceMs: 10 });
  const engines = [coordinator, ...(["claude", "codex", "agy"] as const).filter(engine => engine !== coordinator)];
  const adapters = engines.map(engine => new Adapter(engine));
  const writer = adapters.find(adapter => adapter.engine === writerEngine)!;
  let core!: WorkerCore;
  const workerCore: WorkerCoreFactory = options => core = new WorkerCore({ ...options, adapters, store: { load: () => [], save() {} },
    maxRunning: () => 100, reportWriter: () => ({ engine: writerEngine, model: "chosen", effort: null }) });
  const home = tempDir("writer-entry");
  let call: (args: Record<string, unknown>) => Promise<{ task_id: string; continued?: boolean }>;
  if (coordinator === "agy") {
    const workers = new AgyWorkers({ cwd: home, acpHome: home, sessionId: "owner", resume: false, command: "unused" },
      () => {}, () => {}, () => { throw Error("unexpected spawn"); }, workerCore);
    call = args => workers.tool("app_handoff", args);
  } else if (coordinator === "claude") {
    const workers = new ClaudeWorkers({ file: join(home, "workers.json"), ownerSessionId: () => "owner", cwd: () => home,
      subagentModel: () => null, base: () => null, core: workerCore }, () => {}, () => true, () => { throw Error("unexpected spawn"); });
    call = args => workers.tool("app_handoff", args) as Promise<{ task_id: string }>;
  } else {
    const out: CodexOutput[] = [];
    const session = new CodexSession({ cwd: home, instructions: "test", workerInstructions: "worker", model: null,
      effort: null, workerModel: null, resumeThread: null, restoredWorkers: [], workerModels: () => null, ownerSession: "owner",
      workerCore: options => workerCore(options, {}), asyncOutput: items => out.push(...items) });
    session.start();
    session.receive(JSON.stringify({ id: 1, result: {} }));
    session.receive(JSON.stringify({ id: 2, result: { thread: { id: "coordinator" } } }));
    let sequence = 100;
    call = async args => {
      const id = ++sequence;
      out.push(...session.receive(JSON.stringify({ id, method: "item/tool/call", params: { threadId: "coordinator", turnId: "turn", callId: String(id), tool: "app_handoff", arguments: args } })));
      const received = await until(() => out.find(item => item.kind === "write" && item.value.id === id));
      const result = received.kind === "write" ? received.value.result as { success: boolean; contentItems: { text: string }[] } : null;
      expect(result?.success).toBe(true);
      return JSON.parse(result!.contentItems[0]!.text);
    };
  }
  const first = await call(writerJob("T-01 Q1", { engine: coordinator }));
  expect(writer.runs).toMatchObject([{ id: first.task_id, run: 1, model: "chosen" }]);
  const again = await call(writerJob("T-01 Q2"));
  expect(again).toMatchObject({ task_id: first.task_id, continued: true });
  expect(writer.steered).toEqual(["T-01 Q2"]);
  await core.close();
  await bot.shutdown({ tidy: false });
});
