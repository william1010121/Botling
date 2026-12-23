// Owner routing in the core (A2, through WorkerHost and the registry only), the same scenarios for a worker hosted by a Codex,
// an Antigravity and a Claude bot (a fake WorkerHost): the host learns the new owner before the commit, reports and approvals go to
// the owner, the host's turns do not hear of it, an undelivered report is handed over again after a restart.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Core } from "../../src/core/server";
import { Bot } from "../../src/core/bot";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { foreign } from "../helpers/typed-fakes";
import { coreAgentsInternals } from "../helpers/typed-fakes-a";
import { fixture, messages, notices, OTHER, PROJECT, relays, rows, stubTurns, turns, W1, W2 } from "../agent-owner-fake";

const opened: Core[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const core of opened.splice(0)) await core.shutdown(); });

describe.each(["codex", "agy", "claude"] as const)("a worker hosted by a %s bot, moved to another bot", (engine) => {
  const open = () => { stubTurns(); const f = fixture(engine); opened.push(f.core); return f; };

  it("its host learns the owner before the commit; its report reaches the owner (not the host) and is delivered once its turn starts", async () => {
    const f = open();
    const moved = await f.core.moveAgent(PROJECT, W1, { kind: "bot", botId: OTHER });
    expect(f.host.owners.get(W1)).toEqual({ botId: OTHER, name: "Helper", agentId: moved.agentId });
    const hostBot = f.bots.get(PROJECT)!;
    hostBot.workers.workerReported({ kind: "workerReport", id: W1, run: 1, engine, status: "completed", report: "Found 3 endpoints." });
    expect(messages.filter((m) => m.id === PROJECT)).toEqual([]);
    const [note] = messages.filter((m) => m.id === OTHER);
    expect(note!.text).toContain("Found 3 endpoints.");
    expect(note!.text).toContain(`<agent-message to="${moved.agentId}">`);
    expect(note!.text).toContain(`<agent-stop to="${moved.agentId}"/>`);
    // A duplicate of the same run is not told twice.
    hostBot.workers.workerReported({ kind: "workerReport", id: W1, run: 1, engine, status: "completed", report: "Found 3 endpoints." });
    expect(messages.filter((m) => m.id === OTHER)).toHaveLength(1);
    expect(f.registry.get(moved.agentId)!.relay.report).toEqual({ run: 1, delivered: false });
    f.core.event({ type: "turn.started", botId: OTHER, turnId: `turn-${turns}`, messageId: "m", head: "claude" });
    expect(f.registry.get(moved.agentId)!.relay.report).toEqual({ run: 1, delivered: true });
  });

  it("a report whose turn starts at once (an idle owner) is delivered, so no restart hands it over again", async () => {
    const f = open();
    const moved = await f.core.moveAgent(PROJECT, W1, { kind: "bot", botId: OTHER });
    // As the real Bot does when it is free: its turn begins (turn.started) inside appMessage, before the turn id comes back.
    vi.spyOn(Bot.prototype, "appMessage").mockImplementation(function (this: Bot, text: string) {
      messages.push({ id: this.id, text });
      const turnId = `turn-now-${messages.length}`;
      f.core.event({ type: "turn.started", botId: this.id, turnId, messageId: "m", head: "claude" });
      return turnId;
    });
    f.bots.get(PROJECT)!.workers.workerReported({ kind: "workerReport", id: W1, run: 1, engine, status: "completed", report: "Done once." });
    expect(messages.filter((m) => m.id === OTHER)).toHaveLength(1);
    expect(f.registry.get(moved.agentId)!.relay.report).toEqual({ run: 1, delivered: true });
    await f.core.shutdown(); opened.pop();
    messages.length = 0;
    const again = new Core({ dataDir: f.dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true, routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    opened.push(again);
    coreAgentsInternals(again).reconcileAgents(true);
    expect(messages.filter((m) => m.id === OTHER)).toEqual([]);
  });

  it("the owner's turn for that report is marked as a report turn", async () => {
    const f = open();
    await f.core.moveAgent(PROJECT, W1, { kind: "bot", botId: OTHER });
    const marks: unknown[] = [];
    vi.spyOn(Bot.prototype, "appMessage").mockImplementation((_text: string, _engine?: string | null, report?: true) => { marks.push(report); return "turn-report"; });
    f.bots.get(PROJECT)!.workers.workerReported({ kind: "workerReport", id: W1, run: 1, engine, status: "completed", report: "Found it." });
    expect(marks).toEqual([true]);
  });

  it("an undelivered report is handed to the owner again after a restart, once", async () => {
    const f = open();
    const moved = await f.core.moveAgent(PROJECT, W1, { kind: "bot", botId: OTHER });
    f.bots.get(PROJECT)!.workers.workerReported({ kind: "workerReport", id: W1, run: 1, engine, status: "failed", report: "Broke." });
    await f.core.shutdown(); opened.pop();
    messages.length = 0;
    const again = new Core({ dataDir: f.dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true, routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    opened.push(again);
    coreAgentsInternals(again).reconcileAgents(true);
    coreAgentsInternals(again).reconcileAgents(true);
    expect(messages.filter((m) => m.id === OTHER)).toHaveLength(1);
    expect(messages[0]!.text).toContain("Broke.");
    expect(messages[0]!.text).toContain(moved.agentId);
  });

  it("the host's turns do not hear of it ending, and its approvals are asked in the owner's chat", async () => {
    const f = open();
    await f.core.moveAgent(PROJECT, W1, { kind: "bot", botId: OTHER });
    const hostBot = f.bots.get(PROJECT)!;
    const answers: unknown[][] = [];
    const head = { running: true, answer: (...args: unknown[]) => answers.push(args) };
    expect(hostBot.routeWorkerApproval(head, { kind: "permission", requestId: `worker:${W1}:1:r1`, tool: "Bash", summary: "rm -rf build", input: { command: "rm -rf build" }, workerId: W1 })).toBe(true);
    expect(hostBot.approvals.size).toBe(0);
    const owner = f.bots.get(OTHER)!;
    const card = owner.records.findLast((r) => r.permissionTool === "Bash")!;
    expect(card.text).toContain("rm -rf build");
    expect(owner.choose(card.id, 0).accepted).toBe(true);
    expect(answers).toEqual([[`worker:${W1}:1:r1`, true, { command: "rm -rf build" }, undefined]]);
    // Its own worker (not moved) still asks in the host's chat.
    expect(hostBot.routeWorkerApproval(head, { kind: "permission", requestId: `worker:${W2}:1:r2`, tool: "Bash", summary: "ls", input: { command: "ls" }, workerId: W2 })).toBe(false);
    // Ending: nothing for the host's next turn to report.
    hostBot.subagents.get(W1)!.status = "completed";
    hostBot.subagentEnded(W1);
    expect(hostBot.pendingEnded).not.toContain(W1);
  });

  it("a host that refuses the owner change leaves the move undone", async () => {
    const f = open();
    f.host.refuseOwner.add(W1);
    await expect(f.core.moveAgent(PROJECT, W1, { kind: "bot", botId: OTHER })).rejects.toThrow(/being handed over/);
    expect(f.registry.byNative(PROJECT, engine, W1)!.owner.botId).toBe(PROJECT);
    expect(f.registry.pendingMoves).toEqual([]);
  });

});

describe("a moved worker's report and notes reach the owner's head of its engine, else the owner's main head", () => {
  // The owner was created on codex; the user made claude its main head (the user, 2026-12-15: 「早就換人了」).
  async function heard(engine: "codex" | "agy" | "claude", answerWith: "claude" | null, engines: ("codex" | "agy" | "claude")[] = ["codex", "claude"]) {
    const f = fixture(engine, { engines, answerWith });
    opened.push(f.core);
    const owner = f.bots.get(OTHER)!;
    expect(owner.engine).toBe("codex");
    const heads: string[] = [];
    vi.spyOn(Bot.prototype, "deliverTo").mockImplementation(function (this: Bot, head) {
      heads.push(`${this.id === OTHER ? "owner" : this.id}:${head}`);
      return foreign<ReturnType<Bot["deliverTo"]>>({ id: `turn-${heads.length}`, messageId: "m", open: false, done: new Promise(() => {}) });
    });
    await f.core.moveAgent(PROJECT, W1, { kind: "bot", botId: OTHER });
    const host = f.bots.get(PROJECT)!;
    host.workers.workerReported({ kind: "workerReport", id: W1, run: 1, engine, status: "completed", report: "Found 3 endpoints." });
    host.workers.workerNoted({ kind: "workerNote", id: W1, run: 1, engine, noteKind: "question", name: "Research the API", message: "Which version?", files: [] });
    return heads;
  }

  it("an Antigravity worker, into a bot created on codex whose main head is claude: claude hears both", async () => {
    expect(await heard("agy", "claude")).toEqual(["owner:claude", "owner:claude"]);
  });

  it("a Codex worker: the owner's codex head hears both (its own engine's head)", async () => {
    expect(await heard("codex", "claude")).toEqual(["owner:codex", "owner:codex"]);
  });

  // No main head chosen: `resolvePrimary` (the app's default, else the first engine in ENGINES order). Heads codex and
  // antigravity: codex, as before this change, for a worker of an engine it lacks (claude). (With codex and claude heads the
  // first engine is claude: the report already went there since route-right-head; only the note went to codex.)
  it("no main head chosen: as before, codex (the first of codex and antigravity) hears a Claude worker", async () => {
    expect(await heard("claude", null, ["codex", "agy"])).toEqual(["owner:codex", "owner:codex"]);
  });
});
