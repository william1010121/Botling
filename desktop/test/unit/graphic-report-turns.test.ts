// Graphic mode on worker-report turns: Codex and Antigravity start their own report turns, which never pass
// `Delivery.compose`, so the per-turn GRAPHIC_REPLY_RULE has to come from the head itself (`graphicRule` hook in the
// head config, read as the turn goes out) and the bot marks that turn's reply like a normal graphic turn.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const gate = vi.hoisted(() => ({ workers: true }));
vi.mock("../../src/core/agent/agy-capabilities", () => ({ agyWorkerRuntimeEnabled: () => gate.workers }));
import { AgyAcpHead, AGY_REPLY_REMINDER } from "../../src/core/agent/agy-acp-head";
import { CodexHead, CodexSession, CodexThreads, type CodexConfig, type CodexOutput, type HeadItem } from "../../src/core/agent/codex";
import { GRAPHIC_REPLY_RULE } from "../../src/core/prompt-arch/words";
import { ruleAsNote } from "../../src/core/prompt-arch/notes";
import { Bot } from "../../src/core/bot";
import { mainProfile } from "../../src/core/store/workspace";
import { botPrompts } from "../../src/core/prompts";
import { ticketsOf } from "../../src/core/bot/tickets";
import type { AgentHead } from "../../src/core/bot/types";
import type { ProcessLedger } from "../../src/core/process/ledger";
import { tempDir } from "../helpers";
import { fake, foreign } from "../helpers/typed-fakes";

const RULE = ruleAsNote(GRAPHIC_REPLY_RULE);
const tick = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
/** The private parts of an Antigravity head these tests set by hand. */
type AgyInner = { workers: unknown; protocol: unknown; queue: unknown[]; drain(): Promise<void> };
const inner = (head: AgyAcpHead) => head as unknown as AgyInner;
/** The heads' hook as the bot gives it: the rule as a note while `on()`, else null. */
const ruleWhen = (on: () => boolean) => () => (on() ? RULE : null);
/** A JSON-RPC frame Codex is sent, as far as these tests read it. */
type Wire = { method?: string; id: number; params: { input?: unknown; toolOutput: { output: string } } };
const isWire = (value: Record<string, unknown>): value is Wire => typeof value.params === "object" && value.params !== null;

describe("Antigravity report turn", () => {
  async function reportTurn(graphic: (() => boolean) | undefined) {
    const sent: string[] = [], events: HeadItem[] = [];
    const head = new AgyAcpHead({ command: "never-spawned", cwd: "/owned", sessionId: "s", resume: false, canStartReport: () => true, ...(graphic ? { graphicRule: ruleWhen(graphic) } : {}) },
      { onItem: i => events.push(i), onExit() {} });
    inner(head).workers = { list: () => [], beginReportBatch: () => [{ id: "task", run: 1, engine: "agy", status: "done", text: "Built." }], finishReport() {}, running: [], completionDependencies: [], hostedLive: [], async close() {} };
    inner(head).protocol = { send: async (text: string) => { sent.push(text); return true; }, close() {} };
    inner(head).queue.push({ text: "", uuid: "r", images: [], taskId: "task", taskRun: 1 });
    try { await inner(head).drain(); await tick(); } finally { await head.terminate(); }
    return { sent, turns: events.filter(i => i.kind === "backgroundTurn") };
  }

  it("graphic mode on: the rule goes ahead of the report and the turn is marked graphic", async () => {
    const { sent, turns } = await reportTurn(() => true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.startsWith(`${RULE}\n\n`)).toBe(true);
    expect(sent[0]).toContain("Built.");
    expect(turns).toEqual([{ kind: "backgroundTurn", taskId: "task", run: 1, graphicMode: true }]);
  });

  it("graphic mode off, or no hook: no rule, no mark", async () => {
    for (const hook of [() => false, undefined]) {
      const { sent, turns } = await reportTurn(hook);
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain(GRAPHIC_REPLY_RULE);
      expect(turns).toEqual([{ kind: "backgroundTurn", taskId: "task", run: 1 }]);
    }
  });

  it("the hook is read as the turn goes out, not when the report was queued", async () => {
    let on = false;
    const sent: string[] = [];
    const head = new AgyAcpHead({ command: "never-spawned", cwd: "/owned", sessionId: "s", resume: false, canStartReport: () => true, graphicRule: ruleWhen(() => on) }, { onItem() {}, onExit() {} });
    inner(head).workers = { list: () => [], beginReportBatch: () => [{ id: "task", run: 1, engine: "agy", status: "done", text: "Built." }], finishReport() {}, running: [], completionDependencies: [], hostedLive: [], async close() {} };
    inner(head).queue.push({ text: "", uuid: "r", images: [], taskId: "task", taskRun: 1 });
    on = true;
    inner(head).protocol = { send: async (text: string) => { sent.push(text); return true; }, close() {} };
    try { await inner(head).drain(); await tick(); } finally { await head.terminate(); }
    expect(sent[0]).toContain(GRAPHIC_REPLY_RULE);
  });

  it("what ticket mode has due goes ahead of the report", async () => {
    const sent: string[] = [];
    const head = new AgyAcpHead({ command: "never-spawned", cwd: "/owned", sessionId: "s", resume: false, canStartReport: () => true, dueNote: () => "DUE NOW" }, { onItem() {}, onExit() {} });
    inner(head).workers = { list: () => [], beginReportBatch: () => [{ id: "task", run: 1, engine: "agy", status: "done", text: "Built." }], finishReport() {}, running: [], completionDependencies: [], hostedLive: [], async close() {} };
    inner(head).protocol = { send: async (text: string) => { sent.push(text); return true; }, close() {} };
    inner(head).queue.push({ text: "", uuid: "r", images: [], taskId: "task", taskRun: 1 });
    try { await inner(head).drain(); await tick(); } finally { await head.terminate(); }
    expect(sent[0]!.startsWith("DUE NOW\n\n")).toBe(true);
    expect(sent[0]).toContain("Built.");
  });

  it("a user message keeps its own path (the rule comes from Delivery.compose, not added again by the head)", async () => {
    const sent: string[] = [];
    const head = new AgyAcpHead({ command: "never-spawned", cwd: "/owned", sessionId: "s", resume: false, graphicRule: ruleWhen(() => true) }, { onItem() {}, onExit() {} });
    inner(head).protocol = { send: async (text: string) => { sent.push(text); return true; }, close() {} };
    try { head.send("user message", "u"); await tick(); } finally { await head.terminate(); }
    expect(sent).toEqual([`${AGY_REPLY_REMINDER}\n\nuser message`]);
  });
});

describe("Codex report turn", () => {
  const COORD = "coord-thread";
  function session(change: Partial<CodexConfig>) {
    const s = new CodexSession({ cwd: "/tmp/bot", instructions: "Coordinator", workerInstructions: "Worker", resumeThread: null, model: null, workerModel: null, effort: null, restoredWorkers: [], ownerSession: "owner-session", ...change });
    const all: CodexOutput[] = [];
    const take = (out: CodexOutput[]) => { all.push(...out); return out; };
    take(s.start());
    take(s.receive(JSON.stringify({ id: 1, result: {} })));
    take(s.receive(JSON.stringify({ id: 2, result: { thread: { id: COORD } } })));
    const writes = (out: CodexOutput[]) => out.filter(o => o.kind === "write").map(o => (o as { value: Record<string, unknown> }).value).filter(isWire);
    const items = (out: CodexOutput[]) => out.filter(o => o.kind === "item").map(o => (o as { item: HeadItem }).item);
    // A worker handed off while the coordinator is idle, then it fails: its report turn starts at once.
    const handed = take(s.receive(JSON.stringify({ method: "item/tool/call", id: 900, params: { threadId: COORD, turnId: "t0", callId: "c900", tool: "app_handoff", arguments: { instructions: "Job", name: "Job" } } })));
    const started = take(s.receive(JSON.stringify({ id: writes(handed).find(w => w.method === "thread/start")!.id, result: { thread: { id: "w1" } } })));
    take(s.receive(JSON.stringify({ id: writes(started).find(w => w.method === "turn/start")!.id, result: { turn: { id: "wt1" } } })));
    const ended = take(s.receive(JSON.stringify({ method: "turn/completed", params: { threadId: "w1", turn: { id: "wt1", status: "failed" } } })));
    const report = writes(ended).find(w => w.method === "turn/start" && w.params.toolOutput);
    return { report: report!, turns: items(ended).filter(i => i.kind === "backgroundTurn") };
  }

  it("graphic mode on: app_task_result carries the rule first, input stays empty, the turn is marked graphic", () => {
    const { report, turns } = session({ graphicRule: ruleWhen(() => true) });
    expect(report.params.input).toEqual([]);
    const output = JSON.parse(report.params.toolOutput.output);
    expect(Object.keys(output)[0]).toBe("reply_rule");
    expect(output.reply_rule).toBe(RULE);
    expect(output).toMatchObject({ status: "failed" });
    expect(turns).toEqual([expect.objectContaining({ kind: "backgroundTurn", graphicMode: true })]);
  });

  it("CodexHead hands the bot's hook to its session (the session reads it, not a copy taken at start)", () => {
    const hook = () => RULE;
    const head = new CodexHead({ command: "never-spawned", cwd: "/tmp/bot", sessionId: "s", resume: false, threads: new CodexThreads(tempDir("graphic-codex-threads")),
      instructions: "", workerInstructions: null, graphicRule: hook }, { onItem() {}, onExit() {} });
    expect(head.session.config.graphicRule).toBe(hook);
  });

  it("what ticket mode has due goes with the report", () => {
    const { report } = session({ dueNote: () => "DUE NOW" });
    expect(JSON.parse(report.params.toolOutput.output)).toMatchObject({ app_note: "DUE NOW" });
  });

  it("CodexHead hands the bot's due note to its session", () => {
    const dueNote = () => "DUE NOW";
    const head = new CodexHead({ command: "never-spawned", cwd: "/tmp/bot", sessionId: "s", resume: false, threads: new CodexThreads(tempDir("due-codex-threads")),
      instructions: "", workerInstructions: null, dueNote }, { onItem() {}, onExit() {} });
    expect(head.session.config.dueNote).toBe(dueNote);
  });

  it("graphic mode off, or no hook: the output is the plain report, no mark", () => {
    for (const hook of [() => false, undefined]) {
      const { report, turns } = session(hook ? { graphicRule: ruleWhen(hook) } : {});
      expect(report.params.toolOutput.output).not.toContain(GRAPHIC_REPLY_RULE);
      expect(JSON.parse(report.params.toolOutput.output)).not.toHaveProperty("reply_rule");
      expect(turns).toHaveLength(1);
      expect(turns[0]).not.toHaveProperty("graphicMode");
    }
  });
});

describe("Bot side", () => {
  const bots: Bot[] = [];
  afterEach(async () => { for (const b of bots.splice(0)) await b.shutdown({ tidy: false }).catch(() => {}); });
  function make(engine: "codex" | "agy" = "codex") {
    const folder = tempDir("graphic-report-turns"), profile = mainProfile(folder); mkdirSync(profile.storeDir, { recursive: true });
    writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine, model: "m", heads: { engines: [engine], answerWith: engine } }));
    const b = new Bot({ profile, deferStartup: true, ledger: fake<ProcessLedger>({ record() {}, forget() {} }),
      headConfig(_p, c) { return { ...c, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
      prompts: (e, heads) => botPrompts({ profile, engine: e, heads }),
      emit() {}, log() {}, idleMs: 600000, approvalTimeoutMs: 1000, interruptGraceMs: 10 });
    bots.push(b);
    vi.spyOn(b.workers, "relayIfCallInWork").mockImplementation(() => {});
    return b;
  }

  it("a report turn the head marked graphic is graphic, and its reply line carries the mark", () => {
    const b = make();
    const head = fake<AgentHead>({ running: true });
    b.headRun.head = head;
    b.onItem(head, { kind: "backgroundTurn", taskId: "t1", graphicMode: true });
    const turn = b.turns.turn!;
    expect(turn.graphicMode).toBe(true);
    expect(b.headRun.place(turn).graphicMode).toBe(true);
  });

  it("an unmarked report turn is not graphic", () => {
    const b = make();
    const head = fake<AgentHead>({ running: true });
    b.headRun.head = head;
    b.onItem(head, { kind: "backgroundTurn", taskId: "t1" });
    const turn = b.turns.turn!;
    expect(turn.graphicMode).toBeFalsy();
    expect(b.headRun.place(turn)).not.toHaveProperty("graphicMode");
  });

  it("a report turn the head opens takes what its note told of, under the report's worker", () => {
    const b = make();
    const head = fake<AgentHead>({ running: true });
    b.headRun.head = head;
    const running = ticketsOf(b).running;
    const headNote = vi.spyOn(running, "headNote").mockReturnValue("DUE NOW");
    const began = vi.spyOn(running, "began");
    expect(b.headRun.dueNote()).toBe("DUE NOW");
    expect(headNote).toHaveBeenCalledOnce();
    b.onItem(head, { kind: "backgroundTurn", taskId: "t1" });
    expect(began).toHaveBeenCalledWith(b.turns.turn);
    expect(b.turns.turn!.reportOf).toBe("t1");
  });

  it("app_tickets is given the asking head's turn", async () => {
    const b = make();
    const head = fake<AgentHead>({ running: true });
    b.headRun.head = head;
    b.onItem(head, { kind: "backgroundTurn", taskId: "t1" });
    const tool = vi.spyOn(ticketsOf(b), "tool").mockResolvedValue({});
    await b.workers.botTool("app_tickets", { action: "run" });
    expect(tool).toHaveBeenCalledWith({ action: "run" }, "coordinator", "codex", b.turns.turn);
  });

  it("the app's retry of a turn takes the steps it carried", () => {
    const b = make();
    const head = foreign<AgentHead>({ running: true, finish() {}, exited: Promise.resolve() });
    b.headRun.head = head;
    b.onItem(head, { kind: "backgroundTurn", taskId: "t1" });
    const cut = b.turns.turn!;
    cut.carries = [{ matter: "g:spdim", title: "SPDIM", at: 1 }];
    const routed = vi.spyOn(b, "route").mockImplementation(turn => turn);
    vi.spyOn(foreign<{ requireEngineRoute(): void }>(b.group), "requireEngineRoute").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      expect(b.progress.retryApiLater(cut)).toBe(true);
      vi.runAllTimers();
    } finally { vi.useRealTimers(); }
    expect(routed.mock.calls[0]![0]).toMatchObject({ automaticRecovery: true, carries: cut.carries });
  });

  it("the heads' hook: graphic mode on and the head can render HTML", () => {
    const b = make();
    expect(b.headRun.graphicReplies).toBe(false);
    expect(b.headRun.graphicRule()).toBeNull();
    b.settings.graphicMode = true;
    expect(b.headRun.graphicReplies).toBe(b.headRun.canRenderHtml);
    expect(b.headRun.canRenderHtml).toBe(true);
    // The text the heads put ahead of a report turn comes from the bot (core/agent does not import prompt-arch).
    expect(b.headRun.graphicRule()).toBe(RULE);
    // While tidying the report turn is the tidy's: no graphic rule, as Delivery.compose gives a tidy turn none.
    b.headRun.tidyStart();
    expect(b.headRun.graphicReplies).toBe(false);
    b.headRun.tidyEnd();
    expect(b.headRun.graphicReplies).toBe(true);
    vi.spyOn(b.headRun, "canRenderHtml", "get").mockReturnValue(false);
    expect(b.headRun.graphicReplies).toBe(false);
    expect(b.headRun.graphicRule()).toBeNull();
  });
});
