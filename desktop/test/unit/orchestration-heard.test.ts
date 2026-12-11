// M7-O04 (the O03a review's F6, G1, G2, R7 and the Maintainer decision): a plugin that is not shipped cannot get a worker without the checks
// of `workers.start` (declared and granted permission, quota, the user's card for a plugin a bot wrote, a worker with fewer rights) by
// sending a bot a message (`bots.send`, `bots.wake`) or by adding a routine (`routines.add`); a bot-written plugin is asked again for a new
// instruction (`workers.send`), works only on bots it made, has one card open at a time; Maintainer is a target only for design-duel (2026-11-18), no other plugin; and
// "the user granted `orchestrate`" is false in the real core unless `pluginCapability` says so. Two layers: `PluginWorkers` alone, and the real core.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Core as RealCore } from "../../src/core/server";
import { randomUUID } from "node:crypto";
import { TICKETS_PLUGIN } from "../../src/core/plugins/catalog";
import { mainProfile } from "../../src/core/store/workspace";
import { coreProcessOptions } from "../../src/core/core-process";
import { CodexHead, type CodexOutput } from "../../src/core/agent/codex";
import { ADMITTED, PluginWorkers, type OrchestrationWorld, type PluginFacts, type WorkerPort } from "../../src/core/orchestration/plugin-workers";
import type { Core } from "../../src/core/server";
import type { AppAnswer, AppQuestion } from "../../src/core/plugins";
import { tempDir } from "../helpers";
import { foreign } from "../helpers/typed-fakes";
import { botWorkerAdmit, coreOrchestration, pluginRequest, pluginWorkersWorld } from "../helpers/typed-fakes-d";
import { drainMicrotasks } from "../helpers/wait-c";
import { claudeHarness } from "../claude-workers-fake";

const ALL = ["orchestrate", "exec", "files", "bots"];
type Handoff = { task_id: string; run: number };

/** `PluginWorkers` over fakes. `written`: the plugin is one a bot wrote; `made`: the bots it made. */
function book(options: { written?: boolean; installed?: boolean; made?: string[]; granted?: boolean; atOnce?: number; ask?: (q: AppQuestion) => Promise<AppAnswer | null>; permissions?: string[] } = {}) {
  const log = { started: [] as Record<string, unknown>[], sent: [] as string[], cards: [] as string[], warns: [] as string[] };
  const port: WorkerPort = {
    id: "b1",
    start: async (args) => { log.started.push(args); return { task_id: `T${log.started.length}`, run: 1 }; },
    send: async (_id, text) => { log.sent.push(text); return { ok: true, how: "steered", run: 1 }; },
    stop: async () => true,
  };
  const world: OrchestrationWorld = {
    granted: () => options.granted ?? true,
    ...(options.installed === undefined ? {} : { installed: () => options.installed === true }),
    workers: (bot) => (bot === "b1" ? port : "No such bot."),
    made: (_plugin, bot) => (options.made ?? ["b1"]).includes(bot),
    quota: () => ({ atOnce: options.atOnce ?? 4 }),
  };
  const facts = (): PluginFacts => ({ name: "p", identity: "a".repeat(64), permissions: options.permissions ?? ALL, botWritten: options.written ?? false });
  const workers = new PluginWorkers({
    world, facts,
    ask: options.ask ?? (async (question) => { log.cards.push(question.text); return { index: 0 }; }),
    tell: () => {},
    warn: (_plugin, text) => { log.warns.push(text); },
  });
  return { workers, log };
}

/** What a bot's own `app_handoff` does once a plugin's message is in its turn: `run` is the handoff (the count says whether it ran). */
function handoff(book: PluginWorkers, args: Record<string, unknown>, kind = "claude-process", bot = "b1") {
  const ran = { n: 0, args: undefined as Record<string, unknown> | undefined };
  const run = async (): Promise<Handoff> => { ran.n += 1; ran.args = { ...args }; return { task_id: `H${ran.n}`, run: 1 }; };
  return { ran, result: book.admitHeard("p", bot, kind, args, run) };
}

describe("the plugin's name reaches the world's workers() check", () => {
  it("start, admitHeard, send and cancel each ask the world about the plugin that asked", async () => {
    const asked: Array<[string, string | undefined]> = [];
    const port: WorkerPort = { id: "b1", start: async () => ({ task_id: "T1", run: 1 }), send: async () => ({ ok: true, how: "steered", run: 1 }), stop: async () => true };
    const world: OrchestrationWorld = { granted: () => true, workers: (bot, plugin) => { asked.push([bot, plugin]); return bot === "b1" ? port : "No such bot."; }, made: () => true, quota: () => ({ atOnce: 4 }) };
    const workers = new PluginWorkers({ world, facts: () => ({ name: "p", identity: "a".repeat(64), permissions: ALL, botWritten: false }), ask: async () => ({ index: 0 }), tell: () => {}, warn: () => {} });
    const started = await workers.start("p", { bot: "b1", instructions: "x" });
    await workers.send("p", started.taskId, "more");
    await workers.cancel("p", started.taskId);
    await handoff(workers, { instructions: "y" }).result;
    expect(asked.length).toBeGreaterThanOrEqual(4);
    expect(asked.every(([, plugin]) => plugin === "p")).toBe(true);
  });
});

describe("pickUp asks the world about the plugin that started the worker", () => {
  it("a worker that is still open is looked up with its own plugin name (review: mutant M5 survived without this)", async () => {
    const asked: Array<[string, string | undefined]> = [];
    const port: WorkerPort = { id: "b1", start: async () => ({ task_id: "T1", run: 1 }), send: async () => ({ ok: true, how: "steered", run: 1 }), stop: async () => true, look: () => ({ run: 1, running: true, status: "running", report: "" }) };
    const world: OrchestrationWorld = { granted: () => true, workers: (bot, plugin) => { asked.push([bot, plugin]); return port; }, made: () => true, quota: () => ({ atOnce: 4 }) };
    const workers = new PluginWorkers({ world, facts: () => ({ name: "p", identity: "a".repeat(64), permissions: ALL, botWritten: false }), ask: async () => ({ index: 0 }), tell: () => {}, warn: () => {} });
    await workers.start("p", { bot: "b1", instructions: "x" });
    asked.length = 0;
    workers.pickUp();
    expect(asked).toEqual([["b1", "p"]]);
  });
});

describe("F6: a worker the bot starts after a plugin's message goes through the checks of workers.start", () => {
  it("is refused without the permission (not declared, or not granted), and the handoff never runs", async () => {
    for (const options of [{ permissions: ["exec", "files", "bots"] }, { granted: false }]) {
      const { workers } = book(options);
      const h = handoff(workers, { instructions: "do it" });
      await expect(h.result).rejects.toThrow(/permission/);
      expect(h.ran.n).toBe(0);
    }
  });

  it("is refused when a kind is not a Claude-process worker", async () => {
    const { workers } = book();
    const other = handoff(workers, { instructions: "x" }, "codex-thread");
    await expect(other.result).rejects.toThrow(/Claude-process/);
    expect(other.ran.n).toBe(0);
  });

  it("takes only what workers.start takes: machine, subagent_type, isolated_git, role and another engine are refused", async () => {
    const { workers } = book();
    for (const extra of [{ machine: "m1" }, { subagent_type: "general" }, { isolated_git: true }, { role: "r" }, { engine: "codex" }]) {
      const h = handoff(workers, { instructions: "x", ...extra });
      await expect(h.result, JSON.stringify(extra)).rejects.toThrow(/not accepted/);
      expect(h.ran.n).toBe(0);
    }
  });

  it("runs with fewer rights (the pluginStarted mark); a place past the warning threshold is only warned about (once), never refused", async () => {
    const { workers, log } = book({ atOnce: 2 });
    const first = handoff(workers, { instructions: "one", name: "n", model: "sonnet", effort: "low", group: "g" });
    await expect(first.result).resolves.toMatchObject({ task_id: "H1" });
    expect(first.ran.args).toMatchObject({ instructions: "one", pluginStarted: true });
    await handoff(workers, { instructions: "two" }).result;
    expect(log.warns).toEqual([]);
    const third = handoff(workers, { instructions: "three" });
    await expect(third.result).resolves.toMatchObject({ task_id: "H1" });
    expect(third.ran.n).toBe(1);
    expect(log.warns).toHaveLength(1);
    expect(log.warns[0]).toMatch(/3 workers at work at once \(more than 2\)/);
    await expect(handoff(workers, { instructions: "four" }).result).resolves.toBeTruthy();
    expect(log.warns).toHaveLength(1);
  });

  it("gives the place back when the handoff fails", async () => {
    const { workers } = book({ atOnce: 1 });
    await expect(workers.admitHeard("p", "b1", "claude-process", { instructions: "x" }, async () => { throw new Error("no head"); })).rejects.toThrow("no head");
    await expect(handoff(workers, { instructions: "y" }).result).resolves.toBeTruthy();
  });

  it("a handoff this book already checked (ADMITTED, a symbol no model's JSON can carry) is not checked twice; the string 'ADMITTED' is not it", async () => {
    const { workers } = book({ granted: false });
    const ok = handoff(workers, { instructions: "x", [ADMITTED]: true } as Record<string, unknown>);
    await expect(ok.result).resolves.toBeTruthy();
    const forged = handoff(workers, { instructions: "x", ADMITTED: true });
    await expect(forged.result).rejects.toThrow();
    expect(forged.ran.n).toBe(0);
  });

  it("a plugin a bot wrote gets a card (with the instructions), and no handoff when the user refuses", async () => {
    const asked = book({ written: true });
    await handoff(asked.workers, { instructions: "the plan" }).result;
    expect(asked.log.cards).toHaveLength(1);
    expect(asked.log.cards[0]).toContain("the plan");
    const refused = book({ written: true, ask: async () => ({ index: 1 }) });
    const h = handoff(refused.workers, { instructions: "x" });
    await expect(h.result).rejects.toThrow(/did not allow/);
    expect(h.ran.n).toBe(0);
  });

});

describe("G1: a plugin a bot wrote is asked again for a new instruction, and works only on bots it made", () => {
  it("workers.send gives a card with the message; a refusal sends nothing; a plugin not written by a bot gets no card", async () => {
    const t = book({ written: true });
    const { taskId } = await t.workers.start("p", { bot: "b1", instructions: "first" });
    t.log.cards.length = 0;
    await t.workers.send("p", taskId, "NEW ORDER");
    expect(t.log.cards).toHaveLength(1);
    expect(t.log.cards[0]).toContain("NEW ORDER");
    expect(t.log.sent).toEqual(["NEW ORDER"]);

    let answers = 0;
    const no = book({ written: true, ask: async () => ({ index: answers++ === 0 ? 0 : 1 }) });
    const started = await no.workers.start("p", { bot: "b1", instructions: "first" });
    await expect(no.workers.send("p", started.taskId, "SWAPPED")).rejects.toThrow(/did not allow/);
    expect(no.log.sent).toEqual([]);

    const plain = book();
    const own = await plain.workers.start("p", { bot: "b1", instructions: "first" });
    await plain.workers.send("p", own.taskId, "more");
    expect(plain.log.cards).toEqual([]);
    expect(plain.log.sent).toEqual(["more"]);
  });

  it("a send's card answered after the grant was taken away sends nothing (authority at use, review)", async () => {
    const options: Parameters<typeof book>[0] & {} = { written: true };
    let cards = 0;
    options.ask = async () => { cards += 1; if (cards === 2) options.granted = false; return { index: 0 }; };
    const t = book(options);
    const { taskId } = await t.workers.start("p", { bot: "b1", instructions: "first" });
    await expect(t.workers.send("p", taskId, "NEW ORDER")).rejects.toThrow(/not been allowed/);
    expect(cards).toBe(2);
    expect(t.log.sent).toEqual([]);
  });

  it("a regrant while the send card waits does not give a handed-back worker to the plugin again", async () => {
    let hold = false;
    let answer: ((value: AppAnswer) => void) | undefined;
    const options = { written: true, granted: true, ask: async (): Promise<AppAnswer> =>
      hold ? new Promise(resolve => { answer = resolve; }) : { index: 0 } };
    const t = book(options);
    const start = () => t.workers.start("p", { bot: "b1", instructions: "preview" });
    const first = await start();
    hold = true;
    const waiting = t.workers.send("p", first.taskId, "old order");
    await vi.waitFor(() => expect(answer).toBeDefined());
    options.granted = false;
    t.workers.reconcile();
    options.granted = true;
    answer!({ index: 0 });
    await expect(waiting).rejects.toThrow("No such worker.");
    expect(t.log.sent).toEqual([]);

    hold = false;
    const second = await start();
    await expect(t.workers.send("p", second.taskId, "new order")).resolves.toMatchObject({ run: 1 });
    expect(t.log.sent).toEqual(["new order"]);
  });

  it("start refuses a bot the plugin did not make, for the bot's own model as well; a plugin not written by a bot is not restricted", async () => {
    const t = book({ written: true, made: [] });
    await expect(t.workers.start("p", { bot: "b1", instructions: "x" })).rejects.toThrow(/made itself/);
    const h = handoff(t.workers, { instructions: "x" });
    await expect(h.result).rejects.toThrow(/made itself/);
    expect(h.ran.n + t.log.started.length + t.log.cards.length).toBe(0);
    const open = book({ made: [] });
    await expect(open.workers.start("p", { bot: "b1", instructions: "x" })).resolves.toBeTruthy();
  });

  it("a worker started on a bot the plugin made can be sent to even after the world forgot the bot (the send is checked at use)", async () => {
    const t = book({ written: true });
    const { taskId } = await t.workers.start("p", { bot: "b1", instructions: "x" });
    pluginWorkersWorld(t.workers).made = () => false;
    await expect(t.workers.send("p", taskId, "more")).rejects.toThrow(/made itself/);
  });
});

describe("G2: one card at a time per plugin; a second ask waits its turn (2026-11-16, no longer refused)", () => {
  it("a second ask while a card waits queues behind it: one card is open, the second shows after the first is answered, both start", async () => {
    const answers: ((answer: AppAnswer) => void)[] = [];
    const cards: string[] = [];
    const t = book({ written: true, ask: (question) => { cards.push(question.text); return new Promise((resolve) => { answers.push(resolve); }); } });
    const first = t.workers.start("p", { bot: "b1", instructions: "one" });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    const second = t.workers.start("p", { bot: "b1", instructions: "two" });
    await drainMicrotasks(); // the second ask has had its turn and queued behind the open card
    expect(cards).toHaveLength(1);
    answers[0]!({ index: 0 });
    await expect(first).resolves.toBeTruthy();
    await vi.waitFor(() => expect(cards).toHaveLength(2));
    expect(cards[1]).toContain("two");
    answers[1]!({ index: 0 });
    await expect(second).resolves.toBeTruthy();
    expect(t.log.started).toHaveLength(2);
  });

  it("a card that is refused, or answered with an error, frees the place", async () => {
    let n = 0;
    const t = book({ written: true, ask: async () => { if (n++ === 0) throw new Error("page closed"); return { index: 0 }; } });
    await expect(t.workers.start("p", { bot: "b1", instructions: "one" })).rejects.toThrow(/did not allow/);
    await expect(t.workers.start("p", { bot: "b1", instructions: "two" })).resolves.toBeTruthy();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The real core: the wire from a plugin's request to the bot.
const running: Core[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const core of running.splice(0)) await core.shutdown(); });

function plugin(dir: string, name: string, permissions: string[], root: "plugins" | "builtin") {
  const folder = join(dir, root, name);
  mkdirSync(join(folder, "dist"), { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name, displayName: name, version: "1.0.0", engines: { ccb: "^2.0.0" }, ccb: { host: "dist/host.mjs", permissions } }));
  writeFileSync(join(folder, "dist", "host.mjs"), "export function activate() {}");
}

function realCore(options: { grant?: boolean | undefined; codex?: boolean; installedTickets?: boolean } = {}) {
  const dir = tempDir("o04-heard");
  plugin(dir, "shipped", ALL, "builtin");
  plugin(dir, "written", ALL, "plugins");
  plugin(dir, "plain", ["bots"], "plugins");
  if (options.installedTickets) plugin(dir, TICKETS_PLUGIN, ["bots"], "plugins");
  const fake = coreProcessOptions({ dataDir: dir, outDir: dir, emit() {}, log() {}, node: null, sealer: null, app: undefined as never,
    env: { BOTLING_AGENT: "fake", BOTLING_FAKE_CLI: join(__dirname, "../fixtures/fake-claude.mjs"), BOTLING_FAKE_CODEX: join(__dirname, "../fixtures/fake-codex.mjs") } });
  if (options.codex) {
    const home = mainProfile(dir).storeDir;
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "bot.json"), JSON.stringify({ engine: "codex" }));
    plugin(dir, "design-duel", ALL, "plugins");
  }
  const core = new RealCore({
    dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    ...(options.codex ? { headConfig: fake.headConfig, codexConfig: fake.codexConfig } : {}),
    plugins: { node: null, hostScript: "", sealer: null, builtIns: join(dir, "builtin") },
    ...(options.grant === undefined ? {} : { pluginCapability: () => options.grant === true }),
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0,
  });
  running.push(core);
  const bots = core.bots;
  const main = [...bots.values()].find((bot) => bot.profile.role === "main") ?? [...bots.values()][0]!;
  const sent = vi.spyOn(main, "send").mockReturnValue({ messageId: "m", turnId: null } as never);
  const routines = vi.spyOn(main, "addRoutine").mockReturnValue(true);
  const ask = (method: string, params: unknown) => pluginRequest(core.plugins, method, params);
  /** What the bot's `app_handoff` does in a turn that stems from `plugin` (none: the user's, or the bot's own). */
  const admit = (kind: string, args: Record<string, unknown>, plugin?: string) => {
    const ran = { n: 0 };
    const result = botWorkerAdmit(main)(kind, args, async () => { ran.n += 1; return { task_id: "H", run: 1 }; }, plugin);
    return { ran, result };
  };
  return { core, main, ask, admit, routines, sent };
}

describe("F6 in the real core: a message from a plugin that is not shipped carries the plugin, and the turn that answers it is checked as that plugin's", () => {
  it("bots.send, as the plugin or as the user, and bots.wake send the message from the plugin; a shipped plugin's message carries none", async () => {
    const t = realCore();
    const from = () => (t.sent.mock.calls.at(-1)![1] as { from?: string }).from;
    await t.ask("bots.send", { plugin: "shipped", bot: "main", text: "hi" });
    expect(from()).toBeUndefined();
    await t.ask("bots.send", { plugin: "written", bot: "main", text: "hi" });
    expect(from()).toBe("written");
    await t.ask("bots.send", { plugin: "plain", bot: "main", text: "as me", as: "user" });
    expect(from()).toBe("plain");
    await t.ask("bots.wake", { plugin: "written", bot: "main", prompt: "wake" });
    expect(from()).toBe("written");
  });

  it("refuses an installed plugin using the shipped tickets name", async () => {
    const t = realCore({ installedTickets: true });
    expect(t.core.plugins.loaded(TICKETS_PLUGIN)?.builtIn).toBe(false);
    const deliver = vi.spyOn(t.core.plugins.options.world, "deliverTicket");
    await expect(t.ask("tickets.deliver", {
      plugin: TICKETS_PLUGIN, bot: "main", text: "走 A", context: "tab", requestId: randomUUID(), retry: false,
    })).rejects.toThrow(/Only the shipped research tickets plugin/);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("refuses the ticket delivery channel for other shipped and installed plugins", async () => {
    const t = realCore();
    const args = { bot: "main", text: "走 A", context: "tab", requestId: randomUUID(), retry: false };
    for (const plugin of ["plain", "shipped"]) {
      await expect(t.ask("tickets.deliver", { ...args, plugin })).rejects.toThrow(/Only the shipped research tickets plugin/);
      await expect(t.ask("bots.send", { plugin, bot: "main", text: "走 A", tabContext: "tab", as: "user" })).rejects.toThrow();
    }
    expect(t.sent).not.toHaveBeenCalled();
  });

  it("a turn that stems from a plugin cannot start a worker without the grant; a turn nobody's plugin made starts as before", async () => {
    const t = realCore();
    const free = t.admit("claude-process", { instructions: "mine" });
    await expect(free.result).resolves.toBeTruthy();
    expect(free.ran.n).toBe(1);
    const refused = t.admit("claude-process", { instructions: "from the plugin" }, "written");
    await expect(refused.result).rejects.toThrow(/permission/);
    expect(refused.ran.n).toBe(0);
  });

  it("routines.add: a shipped plugin adds one; a plugin that is not shipped never does, granted or not, written by a bot or not (decided)", async () => {
    const add = { bot: "main", cron: "0 9 * * *", task: "Check: do the thing" };
    const none = realCore();
    await expect(none.ask("routines.add", { plugin: "shipped", ...add })).resolves.toBeNull();
    expect(none.routines).toHaveBeenCalledTimes(1);
    const granted = realCore({ grant: true });
    for (const core of [none, granted]) for (const plugin of ["plain", "written"]) await expect(core.ask("routines.add", { plugin, ...add })).rejects.toThrow(/shipped with Botling/);
    expect(none.routines).toHaveBeenCalledTimes(1);
    expect(granted.routines).not.toHaveBeenCalled();
  });
});

describe("R7 and Maintainer in the real core", () => {
  it("nobody has orchestrate unless pluginCapability says so: unset refuses, false refuses, true allows", () => {
    const orchestration = (grant?: boolean) => coreOrchestration(realCore({ grant }).core);
    expect(orchestration(undefined).granted("written")).toBe(false);
    expect(orchestration(false).granted("written")).toBe(false);
    expect(orchestration(true).granted("written")).toBe(true);
    // The same for `installed` (no card per worker, review of bot/v3-duel-apis): unset or false is not installed.
    expect(orchestration(undefined).installed?.("written")).toBe(false);
    expect(orchestration(false).installed?.("written")).toBe(false);
    expect(orchestration(true).installed?.("written")).toBe(true);
  });

  it("with pluginCapability unset, workers.start is refused through the wire", async () => {
    const t = realCore();
    await expect(t.ask("workers.start", { plugin: "written", bot: "main", instructions: "x" })).rejects.toThrow(/has not been allowed to orchestrate/);
  });

  it("starts the designer requested through workers.start on a Codex main bot and routes the workerReport back", async () => {
    const t = realCore({ grant: true, codex: true });
    expect(t.main.engine).toBe("codex");
    const host = t.core.plugins.hostFor("design-duel");
    vi.spyOn(host, "runs").mockImplementation(name => name === "design-duel");
    const delivered = vi.spyOn(host, "deliver").mockReturnValue(true);
    const { taskId } = await t.ask("workers.start", { plugin: "design-duel", bot: "main", name: "設計師", instructions: "preview for match A", model: "sonnet" }) as { taskId: string };
    expect(t.main.workers.workerViews.get(taskId)).toMatchObject({ adapter: "claude-process", engineData: { model: "sonnet", pluginStarted: true }, startedBy: { plugin: "design-duel" } });
    await vi.waitFor(() => expect(delivered).toHaveBeenCalledWith("workerReport", expect.objectContaining({
      taskId, botId: t.main.id, run: 1, startedBy: "design-duel", report: expect.stringContaining("preview for match A"),
    })), { timeout: 5000 });
  });

  it("keeps the plugin on Codex note and report turns and refuses instructions to another plugin's worker", async () => {
    const t = realCore({ grant: true, codex: true });
    const start = async (plugin: string, instructions: string) =>
      (await t.ask("workers.start", { plugin, bot: "main", instructions }) as { taskId: string }).taskId;
    const dir = tempDir("designer-live-turns");
    const noteGate = join(dir, "finish-note"), reportGate = join(dir, "finish-report");
    vi.stubEnv("FAKE_CODEX_TURN_GATE", noteGate);
    vi.stubEnv("FAKE_CODEX_REPORT_GATE", reportGate);
    const other = await start("shipped", "/stubborn holding");
    const head = t.main.head;
    if (!(head instanceof CodexHead)) throw Error("Expected a Codex coordinator");
    const session = head.session;
    const designer = await start("design-duel", "/notify:report designer update");
    const responses: CodexOutput[] = [];
    const oldOutput = session.config.asyncOutput!;
    session.config.asyncOutput = items => {
      responses.push(...items);
      oldOutput(items.filter(item => item.kind !== "write" || !String(item.value.id).startsWith("probe-")));
    };
    let sequence = 0;
    const probe = async (tool: string, args: Record<string, unknown>, success: boolean, text: RegExp, turnId = session.turn?.id) => {
      expect(t.main.turn?.plugin).toBe("design-duel");
      const id = `probe-${++sequence}`;
      responses.push(...session.receive(JSON.stringify({ id, method: "item/tool/call",
        params: { threadId: session.threadId, turnId, callId: id, tool, arguments: args } })));
      await vi.waitFor(() => expect(responses.find(item => item.kind === "write" && item.value.id === id)).toMatchObject({
        value: { result: { success, contentItems: [{ text: expect.stringMatching(text) }] } },
      }));
    };
    const refuseForeign = async () => {
      await probe("app_send_message", { task_id: other, message: "foreign instruction" }, false, /plugin/i);
      await probe("app_handoff", { engine: "codex", instructions: "outside the plugin contract" }, false, /plugin/i);
    };
    try {
      await vi.waitFor(() => {
        expect(t.main.turn?.words).toContain("designer update");
        expect(session.turn?.id).toBeTruthy();
      });
      await refuseForeign();
      await t.ask("workers.send", { plugin: "design-duel", taskId: designer, message: "finish the preview" });
      writeFileSync(noteGate, "");
      await vi.waitFor(() => {
        expect(session.report).toEqual({ id: designer, run: 1 });
        expect(session.turn?.id).toBeTruthy();
        expect(t.main.turn?.ended).toContain(designer);
        expect(session.core.get(designer)?.report.state).toBe("dispatching");
      }, { timeout: 5000 });
      await refuseForeign();
      await expect(t.ask("workers.send", { plugin: "design-duel", taskId: designer, message: "from outside the turn" })).rejects.toThrow(/not taken/);
      await probe("app_send_message", { task_id: designer, message: "old turn" }, false, /not taken/, "stale-turn");
      await probe("app_send_message", { task_id: designer, run: 7, message: "wrong run" }, false, /stale run/i);
      const world = coreOrchestration(t.core);
      const grant = vi.spyOn(world, "granted").mockReturnValue(false);
      await probe("app_send_message", { task_id: designer, message: "after revocation" }, false, /plugin/i);
      grant.mockRestore();
      await probe("app_send_message", { task_id: designer, message: "next preview" }, true, /accepted/);
      expect(session.core.get(designer)?.run).toBe(2);
    } finally {
      writeFileSync(noteGate, "");
      writeFileSync(reportGate, "");
      vi.unstubAllEnvs();
      session.config.asyncOutput = oldOutput;
    }
  });

  it("Maintainer is a target only for design-duel, and a bot is 'made' by a plugin only when its profile says so", () => {
    const t = realCore({ grant: true });
    const world = coreOrchestration(t.core);
    const maintainer = t.core.maintainerId;
    expect(world.workers(maintainer)).toMatch(/Maintainer/);
    // Another plugin, a missing plugin name and a near-miss name are refused too; only design-duel (the user's decision of 2026-11-18) is a target.
    for (const plugin of ["written", "shipped", "design-duel2", "Design-Duel", "design-duel ", "", "constructor", "__proto__"]) expect(world.workers(maintainer, plugin)).toMatch(/may not start workers on Maintainer/);
    // Past the Maintainer rule it is the ordinary checks' answer (a port, or "does not run Claude-process workers" in a core with no agent), never the Maintainer refusal.
    const duel = world.workers(maintainer, "design-duel");
    expect(typeof duel === "string" ? duel : "port").not.toMatch(/may not start workers on Maintainer/);
    if (typeof duel !== "string") expect(duel.id).toBe(maintainer);
    // design-duel is let in only on Maintainer: the other checks (a bot that exists, one that runs Claude workers) are the same for it.
    expect(world.workers("no-such-bot", "design-duel")).toBe("No such bot.");
    // "main" names the main bot, but the port (and so each entry of the book) carries its real id, the one `botRemoved` names (review).
    const port = world.workers("main");
    expect(typeof port === "string" ? port : port.id).toBe(t.main.id);
    expect(world.made?.("written", t.main.id)).toBe(false);
    expect(world.made?.("written", "no-such-bot")).toBe(false);
  });
});

describe("the wire from the bot's own app_handoff to the book", () => {
  it("the bot's app_handoff, after a plugin's message, is refused through the real Claude workers of the bot (hook wired to WorkerCore); with no mark it goes on", async () => {
    const t = realCore();
    const workers = t.main.ensureClaudeWorkers();
    t.main.turn = { plugin: "written" } as never;
    await expect(workers.tool("app_handoff", { instructions: "from the plugin's message" })).rejects.toThrow(/permission/);
    // Not marked: the checks are not asked, the handoff goes on as before (and stops here only because this core has no agent).
    t.main.turn = null;
    await expect(workers.tool("app_handoff", { instructions: "mine" })).rejects.not.toThrow(/permission/);
  });

  it("a worker a plugin started does not inherit the bot's always-allow rules; the bot's own worker does", async () => {
    const base = { command: "claude", cwd: "/elsewhere", sessionId: "coordinator", resume: true, allowedTools: ["Read"], disallowedTools: [], model: "sonnet", effort: "low", allowRules: ["Bash(npm test)"] } as never;
    const h = claudeHarness(undefined, { base });
    try {
      await h.workers.startFor({ instructions: "from a plugin" });
      await h.workers.tool("app_handoff", { instructions: "from the bot" });
      const [fromPlugin, fromBot] = h.heads.map((head) => head.config);
      expect(fromPlugin).toMatchObject({ allowRules: [], askPermission: true });
      expect(fromBot).toMatchObject({ allowRules: ["Bash(npm test)"] });
    } finally { await h.workers.close(); }
  });

  it("startFor gives its handoff the ADMITTED symbol and the pluginStarted mark; a handoff of the bot's own has neither", async () => {
    const h = claudeHarness();
    try {
      const handoff = vi.spyOn(h.workers.core, "handoff");
      await h.workers.startFor({ instructions: "from a plugin" });
      await h.workers.tool("app_handoff", { instructions: "from the bot" });
      const [fromPlugin, fromBot] = handoff.mock.calls.map((call) => foreign<Record<string | symbol, unknown>>(call[1]));
      expect(fromPlugin![ADMITTED]).toBe(true);
      expect(fromPlugin!.pluginStarted).toBe(true);
      expect(fromBot![ADMITTED]).toBeUndefined();
      expect(fromBot!.pluginStarted).toBeUndefined();
    } finally { await h.workers.close(); }
  });
});
