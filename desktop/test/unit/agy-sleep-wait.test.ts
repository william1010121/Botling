// An Antigravity bot tidies its notes through a worker (its coordinator has no file tools). The idle sleep, an engine
// switch and a quit wait for that worker and its report turn, within the tidy's time (2026-12-29: 49 of 79 such workers
// were cut off within seconds, by the sleep itself). A real Bot, head, tool bridge and worker core; the ACP protocol and
// the workers' own heads are scripted. No process starts.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgyConfig } from "../../src/core/agent/agy";
import type { AgyAcpHead } from "../../src/core/agent/agy-acp-head";
import type { AgyWorkerHead } from "../../src/core/agent/agy-workers";
import type { HeadItem } from "../../src/core/agent/codex";
import type { HeadHandlers } from "../../src/core/agent/head";
import type { StreamItem } from "../../src/core/agent/stream";
import type { AgentHead } from "../../src/core/bot/types";

/** What the scripts reach in the real Antigravity head. */
interface Inside {
  running: boolean;
  handlers: HeadHandlers;
  config: AgyConfig;
  protocol: unknown;
  bridge: { grant(name: string, args: object): void; invoke(name: string, args: object): Promise<{ task_id: string }> };
  connectTools(cwd: string, home: string): Promise<unknown>;
  protocolItem(item: HeadItem): void;
  exitedResolve(): void;
}
interface AgyScript { inside: Inside; prompts: string[]; end: ((done: boolean) => void) | null }
interface OtherScript { sent: string[]; handlers: HeadHandlers; running: boolean }
interface CodexHandlers { onItem(item: HeadItem): void; onExit: HeadHandlers["onExit"] }
interface CodexScript { sent: string[]; handlers: CodexHandlers; config: { workerSink?(item: HeadItem): void } }
const fixture = vi.hoisted(() => ({ agy: [] as AgyScript[], claude: [] as OtherScript[], codex: [] as CodexScript[], workers: [] as { handlers: HeadHandlers }[] }));

vi.mock("../../src/core/agent/agy-acp-verify", () => ({ verifyAcpRuntime() {} }));
vi.mock("../../src/core/agent/agy-worker-router", () => ({
  createAgyWorkerHead: (config: AgyConfig, handlers: HeadHandlers): AgyWorkerHead => {
    fixture.workers.push({ handlers });
    return { start() { handlers.onItem({ kind: "init", sessionId: config.sessionId }); }, send() {}, answer() {}, async terminate() { return { killed: [], forced: false }; } };
  },
}));
vi.mock("../../src/core/agent/agy-acp-head", async (original) => {
  const real = await original<typeof import("../../src/core/agent/agy-acp-head")>();
  const { foreign } = await import("../helpers/typed-fakes");
  class AgyAcpHead extends real.AgyAcpHead {
    private script: AgyScript = { inside: foreign<Inside>(this), prompts: [], end: null };
    private exitTold = false;
    override start() {
      const { script } = this, { inside } = script;
      fixture.agy.push(script);
      mkdirSync(inside.config.acpHome!, { recursive: true });
      void inside.connectTools(inside.config.cwd, inside.config.acpHome!);
      inside.protocol = {
        initialized: true, fullPermissionActive: false, approving: false, close() {}, answer() {}, canApplySettings: () => false,
        interrupt() { endTurn(script, "", false); },
        send: (text: string) => { script.prompts.push(text); return new Promise<boolean>((resolve) => { script.end = resolve; }); },
      };
      inside.running = true;
      queueMicrotask(() => { if (!this.exitTold) inside.protocolItem({ kind: "init", sessionId: inside.config.sessionId }); });
    }
    override async terminate(graceMs?: number) {
      const ended = await super.terminate(graceMs);
      if (!this.exitTold) {
        this.exitTold = true;
        const { inside } = this.script;
        inside.running = false;
        inside.exitedResolve();
        inside.handlers.onExit({ code: 0, signal: null, stderr: "", expected: true, silent: true });
      }
      return ended;
    }
  }
  return { ...real, AgyAcpHead };
});
vi.mock("../../src/core/agent/head", async (original) => {
  const { HEAD_CAPABILITIES } = await import("../../src/core/agent/head-adapter");
  class ClaudeHead {
    readonly engine = "claude"; readonly capabilities = HEAD_CAPABILITIES.claude;
    running = false; pid = 0; exited = Promise.resolve(); completionDependencies = []; sent: string[] = [];
    constructor(readonly config: { sessionId: string }, readonly handlers: HeadHandlers) { fixture.claude.push(this); }
    get nativeConfig() { return this.config; }
    start() { this.running = true; queueMicrotask(() => this.handlers.onItem({ kind: "init", sessionId: this.config.sessionId })); }
    send(text: string) { this.sent.push(text); }
    steer() { return false; } offerInsert() { return false; } withdrawInsert() { return true; } interrupt() {} answer() {}
    finish() { this.running = false; this.handlers.onExit({ code: 0, signal: null, stderr: "", expected: true, silent: false }); }
    async terminate() { this.finish(); return { killed: [], forced: false }; }
  }
  return { ...await original<object>(), ClaudeHead };
});
vi.mock("../../src/core/agent/codex", async (original) => {
  const { HEAD_CAPABILITIES } = await import("../../src/core/agent/head-adapter");
  class CodexHead {
    readonly engine = "codex"; readonly capabilities = HEAD_CAPABILITIES.codex;
    running = false; pid = 0; exited = Promise.resolve(); completionDependencies = []; sent: string[] = [];
    constructor(readonly config: { sessionId: string; workerSink?(item: HeadItem): void }, readonly handlers: CodexHandlers) { fixture.codex.push(this); }
    start() { this.running = true; queueMicrotask(() => this.handlers.onItem({ kind: "init", sessionId: this.config.sessionId })); }
    send(text: string) { this.sent.push(text); }
    steer() { return false; } offerInsert() { return false; } withdrawInsert() { return true; } interrupt() {} answer() {}
    finish() { if (!this.running) return; this.running = false; this.handlers.onExit({ code: 0, signal: null, stderr: "", expected: true, silent: false }); }
    async terminate() { this.finish(); return { killed: [], forced: false }; }
  }
  return { ...await original<object>(), CodexHead };
});
import { Bot } from "../../src/core/bot";
import { CodexThreads } from "../../src/core/agent/codex";
import { botPrompts } from "../../src/core/prompts";
import { mainProfile } from "../../src/core/store/workspace";
import { fake, foreign } from "../helpers/typed-fakes";
import { tempDir, until } from "../helpers";

const result = (text: string, ok = true): StreamItem => ({ kind: "result", ok, how: ok ? "normal" : "cancelled", text, error: "", subtype: "end_turn" });
/** The coordinator's turn under way ends, saying `text`. */
function endTurn(script: AgyScript, text: string, ok = true) {
  const end = script.end; script.end = null;
  if (!end) return;
  if (text) script.inside.protocolItem({ kind: "assistantText", text } as HeadItem);
  script.inside.protocolItem(result(text, ok));
  end(ok);
}
/** The worker started last says it is done. */
const workerDone = (text = "memory.md is updated.") => fixture.workers.at(-1)!.handlers.onItem(result(text));

const bots: Bot[] = [];
afterEach(async () => {
  for (const bot of bots.splice(0)) await bot.shutdown({ tidy: false }).catch(() => {});
  fixture.agy.length = fixture.claude.length = fixture.codex.length = fixture.workers.length = 0;
  vi.restoreAllMocks();
});

function rig(engine: "agy" | "claude" | "codex" = "agy", options: { quitTidyMs?: number; tidyTimeoutMs?: number } = {}) {
  const folder = tempDir("agy-sleep-wait"), profile = mainProfile(folder);
  mkdirSync(profile.storeDir, { recursive: true }); mkdirSync(profile.folder, { recursive: true });
  writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine, model: "m", agyModel: "m", heads: { engines: [engine], answerWith: engine } }));
  const bot = new Bot({ profile, deferStartup: true, ledger: fake<never>({ record() {}, forget() {} } as never),
    headConfig: (_p, c) => ({ ...c, command: "/never-spawn", cwd: folder, allowedTools: [] }),
    agyConfig: (_p, c) => ({ ...c, command: "/never-spawned", transport: "acp", acpHome: join(folder, "acp") }),
    codexConfig: (_p, c) => ({ command: "/never-spawn", cwd: folder, threads: new CodexThreads(join(folder, "threads")), sessionId: c.sessionId, resume: c.resume, model: c.codexModel, effort: c.effort,
      instructions: c.systemPrompt, workerInstructions: null }),
    prompts: (e, heads) => botPrompts({ profile, engine: e, heads }), emit() {}, log() {}, idleMs: 600_000, approvalTimeoutMs: 1_000, interruptGraceMs: 10, ...options });
  bots.push(bot);
  const wake = () => foreign<{ ensureHead(): AgentHead }>(bot).ensureHead();
  const status = (id: string) => bot.workers.workerViews.get(id)?.status;
  return { bot, wake, status };
}
/** The coordinator hands the memory update to a worker and ends its turn, as it does. */
async function handsOff(script: AgyScript, turn = 1): Promise<string> {
  await until(() => script.prompts.length >= turn && script.end, { what: `turn ${turn}` });
  const args = { name: "Update memory", instructions: "Update memory.md with what was decided." };
  script.inside.bridge.grant("botling_app_handoff", args);
  const { task_id } = await script.inside.bridge.invoke("app_handoff", args);
  endTurn(script, "A worker is updating memory.md.");
  return task_id;
}
/** The report turn: the coordinator checks the report off and says OK. */
async function readsReport(script: AgyScript, id: string, turn: number) {
  await until(() => script.prompts.length >= turn, { what: `the report turn (${turn})` });
  expect(script.prompts[turn - 1]).toContain(`task_id="${id}"`);
  const args = { task_id: id, run: 1, outcome: "complete", evidence: "memory.md is updated" };
  script.inside.bridge.grant("botling_app_task_checkpoint", args);
  await script.inside.bridge.invoke("app_task_checkpoint", args);
  endTurn(script, "OK");
}
/** Everything queued behind the last step has run (the old code cut the worker off in it). */
const settled = async () => { for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve)); };

describe("the idle sleep of an Antigravity bot", () => {
  it("waits for the worker its tidy started and for that worker's report turn, then sleeps; nothing of it shows in the chat", async () => {
    const { bot, wake, status } = rig(), head = wake(), slept = bot.sleep(), [script] = fixture.agy;
    const id = await handsOff(script!);
    await settled();
    expect(status(id)).toBe("running");
    expect(head.running).toBe(true); expect(bot.tidying).toBe(true);
    workerDone();
    await readsReport(script!, id, 2);
    await slept;
    expect(status(id)).toBe("done");
    expect(bot.workers.workerViews.get(id)!.report.state).toBe("acknowledged");
    expect(head.running).toBe(false); expect(bot.tidying).toBe(false);
    expect(bot.records.filter((record) => record.role === "bot")).toEqual([]);
    expect(fixture.workers).toHaveLength(1);
  });

  it("does not wait on when the worker was stopped: no report turn comes", async () => {
    const { bot, wake, status } = rig(), head = wake(), slept = bot.sleep(), [script] = fixture.agy;
    const id = await handsOff(script!);
    await settled();
    expect(await (head as AgentHead & Pick<AgyAcpHead, "workerHost">).workerHost.stopWorker(id)).toBe(true);
    await slept;
    expect(status(id)).toBe("stopped"); expect(head.running).toBe(false);
  });

  it("does not wait on when the head ends meanwhile", async () => {
    const { bot, wake } = rig(), head = wake(), slept = bot.sleep(), [script] = fixture.agy;
    await handsOff(script!);
    await settled();
    await head.terminate(0);
    await slept;
    expect(bot.tidying).toBe(false);
  });

  it("is put off when the time is over and the worker still works: nothing is cut off, and it sleeps later", async () => {
    const { bot, wake, status } = rig(), head = wake(), slept = bot.sleep({ tidyMs: 400 }), [script] = fixture.agy;
    const id = await handsOff(script!);
    await slept;
    expect(status(id)).toBe("running"); expect(head.running).toBe(true); expect(bot.tidying).toBe(false);
    expect(bot.headRun.idleTimer).toBeNull();
    workerDone();
    await readsReport(script!, id, 2);
    // Nothing is owed any more: the idle clock runs again.
    await until(() => bot.headRun.idleTimer, { what: "the idle clock" });
    expect(status(id)).toBe("done");
  });

  it("answers what you write while it waits at once, in the same conversation; the worker goes on", async () => {
    const { bot, wake, status } = rig(), head = wake(), slept = bot.sleep(), [script] = fixture.agy;
    const id = await handsOff(script!);
    await settled();
    bot.send("Are you there?");
    await slept;
    await until(() => script!.prompts.length === 2, { what: "your message" });
    expect(script!.prompts[1]).toContain("Are you there?");
    expect(script!.prompts[1]).not.toContain("<app_task_result");
    expect(status(id)).toBe("running"); expect(head.running).toBe(true); expect(fixture.agy).toHaveLength(1);
    endTurn(script!, "Yes.");
    await until(() => bot.records.some((record) => record.role === "bot" && record.text === "Yes."), { what: "the reply" });
  });
});

/** You ask for something; the coordinator hands it to an ordinary worker and ends its turn. */
async function ordinary(bot: Bot): Promise<{ id: string; done(text: string): void }> {
  bot.send("Build the sales report");
  await until(() => fixture.agy[0]?.end, { what: "your turn" });
  const { inside } = fixture.agy[0]!, args = { name: "Sales report", instructions: "Build the sales report." };
  inside.bridge.grant("botling_app_handoff", args);
  const { task_id } = await inside.bridge.invoke("app_handoff", args);
  endTurn(fixture.agy[0]!, "A worker is on it.");
  await settled();
  const worker = fixture.workers.at(-1)!;
  return { id: task_id, done: (text) => worker.handlers.onItem(result(text)) };
}
/** The coordinator's turn `turn` shows run `run` of worker `id`; it checks the report off and says `words`. */
async function answers(id: string, turn: number, run: number, words: string) {
  const [script] = fixture.agy;
  await until(() => script!.prompts.length >= turn && script!.end, { what: `the report turn (${turn})` });
  expect(script!.prompts[turn - 1]).toContain(`task_id="${id}" run="${run}"`);
  const args = { task_id: id, run, outcome: "complete", evidence: "done" };
  script!.inside.bridge.grant("botling_app_task_checkpoint", args);
  await script!.inside.bridge.invoke("app_task_checkpoint", args);
  endTurn(script!, words);
  await settled();
}
const reportOf = (bot: Bot, id: string) => bot.workers.workerViews.get(id)?.report.state;
const shown = (bot: Bot) => bot.records.filter((record) => record.role === "bot").map((record) => record.text);

// 2026-12-29 (review of 9c7d8b69c): an ordinary worker's report went out as the tidy's hidden turn too:
// "The sales report is ready: 42." was acknowledged and never shown.
describe("a worker the tidy did not start", () => {
  /** A quit with that worker at work, its tidy turn under way. */
  async function quitting(quitTidyMs: number) {
    const { bot, status } = rig("agy", { quitTidyMs }), worker = await ordinary(bot), quit = bot.shutdown(), script = fixture.agy[0]!;
    await until(() => script.prompts.length === 2 && script.end, { what: "the tidy" });
    return { bot, status, worker, quit, script };
  }

  it("does not hold up a quit", async () => {
    const { status, worker, quit, script } = await quitting(2_500), from = Date.now();
    endTurn(script, "OK");
    await quit;
    expect(Date.now() - from).toBeLessThan(1_500);
    expect(status(worker.id)).toBe("interrupted");
  });

  it("that ends right after a quit's tidy turn is not reported to nobody", async () => {
    const { bot, worker, quit, script } = await quitting(1_500);
    endTurn(script, "OK");
    await settled();
    worker.done("SALES RESULT: 42");
    await quit;
    expect(script.prompts).toHaveLength(2);
    expect(["none", "pending"]).toContain(reportOf(bot, worker.id));
  });

  it("that ends during a quit's tidy turn keeps its report for the next start", async () => {
    const { bot, worker, quit, script } = await quitting(1_500);
    worker.done("SALES RESULT: 42");
    await settled();
    endTurn(script, "OK");
    await quit;
    expect(script.prompts).toHaveLength(2);
    expect(reportOf(bot, worker.id)).toBe("pending");
  });

  it("does not come along with the memory worker's report, nor keep it back", async () => {
    const { bot, worker, quit, script } = await quitting(1_500);
    worker.done("SALES RESULT: 42");
    const id = await handsOff(script, 2);
    await settled();
    expect(script.prompts).toHaveLength(2);
    workerDone();
    await until(() => script.prompts.length === 3, { what: "the memory worker's report" });
    expect(script.prompts[2]).not.toContain("SALES RESULT");
    await readsReport(script, id, 3);
    await quit;
    expect(reportOf(bot, id)).toBe("acknowledged");
    expect(reportOf(bot, worker.id)).toBe("pending");
  });

  it.each(["while the tidy waits", "during the tidy turn"])("answers your follow-up %s: the sleep is put off and the answer shows", async (when) => {
    const { bot } = rig("agy", { tidyTimeoutMs: 3_000 }), worker = await ordinary(bot), script = fixture.agy[0]!;
    worker.done("SALES RESULT: 42");
    await answers(worker.id, 2, 1, "Ready: 42.");
    const slept = bot.sleep();
    await until(() => script.prompts.length === 3 && script.end, { what: "the tidy" });
    const ask = () => bot.workers.commandWorker(worker.id, { kind: "message", text: "Add the March numbers" });
    if (when === "during the tidy turn") {
      expect(await ask()).toMatchObject({ ok: true });
      endTurn(script, "OK");
    } else {
      await handsOff(script, 3);
      await settled();
      expect(await ask()).toMatchObject({ ok: true });
    }
    const followUp = fixture.workers.at(-1)!;
    await settled();
    followUp.handlers.onItem(result("MARCH RESULT: 7"));
    await answers(worker.id, 4, 2, "March added: 7.");
    await slept;
    expect(script.inside.running).toBe(true); expect(bot.tidying).toBe(false);
    expect(shown(bot)).toContain("March added: 7.");
    expect(reportOf(bot, worker.id)).toBe("acknowledged");
  });

  it("shows on a Codex bot too, whose head starts the report turn itself", async () => {
    const { bot, wake } = rig("codex", { quitTidyMs: 1_500 });
    wake();
    const [head] = fixture.codex, tell = (item: HeadItem) => head!.handlers.onItem(item);
    bot.send("Build the sales report");
    await until(() => head!.sent.length === 1, { what: "your turn" });
    const id = "13571234-1234-4234-8234-123456789012";
    head!.config.workerSink!({ kind: "subagentStarted", id, description: "Sales report", type: "codex-worker", prompt: "Build it", background: true });
    tell({ kind: "managedPending", pending: true });
    tell({ kind: "assistantText", text: "A worker is on it." } as HeadItem);
    tell(result("A worker is on it."));
    const quit = bot.shutdown();
    await until(() => head!.sent.length === 2, { what: "the tidy" });
    tell(result("OK"));
    tell({ kind: "backgroundTurn", taskId: id, run: 1 });
    tell({ kind: "assistantText", text: "The sales report is ready: 42." } as HeadItem);
    tell(result("The sales report is ready: 42."));
    tell({ kind: "managedPending", pending: false });
    await quit;
    expect(shown(bot)).toContain("The sales report is ready: 42.");
  });
});

describe("the memory worker's own report", () => {
  it("stays hidden when it comes after your messages put the sleep off", async () => {
    const { bot, wake } = rig(), script = () => fixture.agy[0]!;
    wake();
    const slept = bot.sleep(), id = await handsOff(script());
    await settled();
    bot.send("Are you there?");
    await slept;
    await until(() => script().prompts.length === 2 && script().end, { what: "your message" });
    endTurn(script(), "Yes.");
    await settled();
    const before = bot.records.length;
    workerDone();
    await readsReport(script(), id, 3);
    await until(() => bot.headRun.idleTimer, { what: "the idle clock" });
    expect(reportOf(bot, id)).toBe("acknowledged");
    expect(bot.records).toHaveLength(before);
    expect(shown(bot)).toEqual(["Yes."]);
  });
});

describe("quitting an idle Antigravity bot", () => {
  it("waits for the memory worker and its report within the quit's time", async () => {
    const { bot, wake, status } = rig("agy", { quitTidyMs: 60_000 }), head = wake(), quit = bot.shutdown(), [script] = fixture.agy;
    const id = await handsOff(script!);
    await settled();
    expect(status(id)).toBe("running");
    workerDone();
    await readsReport(script!, id, 2);
    await quit;
    expect(status(id)).toBe("done"); expect(head.running).toBe(false);
  });

  it("ends a worker that never finishes when that time is over", async () => {
    const { bot, wake, status } = rig("agy", { quitTidyMs: 400 }), head = wake(), quit = bot.shutdown(), [script] = fixture.agy;
    const id = await handsOff(script!);
    await quit;
    expect(status(id)).toBe("interrupted"); expect(head.running).toBe(false);
  });
});

describe("an engine switch", () => {
  it("away from Antigravity waits for the worker that writes the handoff, with your message in line", async () => {
    const { bot, wake, status } = rig();
    wake();
    await bot.setHeads(["claude"]);
    bot.send("Go on");
    const [script] = fixture.agy, id = await handsOff(script!);
    await settled();
    expect(status(id)).toBe("running"); expect(fixture.claude).toHaveLength(0);
    workerDone();
    await readsReport(script!, id, 2);
    await until(() => fixture.claude.length === 1 && fixture.claude[0]!.sent.length === 1, { what: "the new head's first turn" });
    expect(status(id)).toBe("done"); expect(bot.engine).toBe("claude");
    fixture.claude[0]!.handlers.onItem(result("OK"));
    await until(() => fixture.claude[0]!.sent.some((text) => text.includes("Go on")), { what: "your message" });
  });

  it("away from Antigravity goes on when the time is over, the worker ended", async () => {
    const { bot, wake, status } = rig("agy", { tidyTimeoutMs: 400 });
    wake();
    await bot.setHeads(["claude"]);
    bot.send("Go on");
    const id = await handsOff(fixture.agy[0]!);
    await until(() => fixture.claude.length === 1, { what: "the new head" });
    expect(status(id)).toBe("interrupted"); expect(bot.engine).toBe("claude");
  });

  it("to Antigravity does not hold your message for a worker its first turn starts", async () => {
    const { bot, wake, status } = rig("claude");
    wake();
    await bot.setHeads(["agy"]);
    bot.send("Go on");
    await until(() => fixture.claude[0]!.sent.length === 1, { what: "the handoff turn" });
    fixture.claude[0]!.handlers.onItem(result("OK"));
    await until(() => fixture.agy.length === 1, { what: "the new head" });
    const id = await handsOff(fixture.agy[0]!);
    await until(() => fixture.agy[0]!.prompts.length === 2, { what: "your message" });
    expect(fixture.agy[0]!.prompts[1]).toContain("Go on"); expect(status(id)).toBe("running");
    // That worker goes on with your work: its report is an ordinary one.
    endTurn(fixture.agy[0]!, "Going on.");
    workerDone("The table is written.");
    await answers(id, 3, 1, "The table is ready.");
    expect(shown(bot)).toContain("The table is ready.");
  });
});
