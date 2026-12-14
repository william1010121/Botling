// The rows of agents moved in and of sub bots, built by the core for every bot's `subagentRows`, carry the short prompt
// preview too (the rows of a worker's own bot are in switch-snapshot.test.ts).
import { describe, expect, it } from "vitest";
import { AgentRegistry, newMoveId, type HostFacts } from "../../src/core/agent-registry";
import type { Bot } from "../../src/core/bot";
import { BotSubagentRows } from "../../src/core/bot/subagent-rows";
import { BotContext } from "../../src/core/bot/context";
import { BotWorkers } from "../../src/core/bot/workers";
import { SubagentBook } from "../../src/core/subagents";
import { CoreAgents } from "../../src/core/server/agents";
import { CoreBots } from "../../src/core/server/bots";
import { SUBAGENT_ROW_PROMPT_CHARS, SubagentRowView } from "../../src/contract";

const brief = "Read docs/code-standards.md first, then the lessons for your area. ".repeat(40);

describe("row prompts of moved-in agents and sub bots", () => {
  it("a sub bot's row holds the start of its job, not the whole job", () => {
    const profiles = [
      { id: "s1", parent: "p", name: "Sub", job: brief, createdAt: 5 },
      { id: "s2", parent: "p", name: "Removed", job: brief, createdAt: 6 },
      { id: "s3", parent: "other", name: "Not mine", job: brief, createdAt: 7 },
    ];
    const rows = (CoreBots.prototype as unknown as { subBotRows(parent: string): unknown[] }).subBotRows.call({ profiles, removed: new Set(["s2"]) }, "p") as Array<{ id: string; prompt: string }>;
    expect(rows.map((row) => row.id)).toEqual(["s1"]);
    expect(rows[0]!.prompt).toBe(brief.slice(0, SUBAGENT_ROW_PROMPT_CHARS));
    expect(SubagentRowView.safeParse(rows[0]).success).toBe(true);
  });

  it("a moved-in agent's row holds the start of the host's row prompt, or of its summary when the host has no row", () => {
    const record = (nativeId: string) => ({
      id: `agent-${nativeId}`, nativeId, createdAt: 1, endedAt: null, state: "running",
      host: { botId: "host", engine: "claude" }, summary: { description: "Moved", prompt: brief.slice(0, 900) },
      ownerView: { unsettledAt: null, settledAt: null },
    });
    const hostRow = { workerEngine: "codex", workerModel: "cross", outputTokens: null, title: "Moved", head: "claude", startedAt: 1, endedAt: null, prompt: brief };
    const self = {
      agentFlags: () => ({ agentMoves: false }),
      agents: { movedIn: () => [record("w1"), record("w2")] },
      host: { bots: new Map([["host", { workers: { subagentRowFor: (id: string) => (id === "w1" ? hostRow : null) } }]]) }, // CoreAgents reads `this.host.bots` (AgentsHost)
      agentBotName: () => "Host",
    };
    const rows = (CoreAgents.prototype as unknown as { movedInRows(owner: string): Array<{ id: string; prompt: string }> }).movedInRows.call(self, "owner");
    expect(rows.map((row) => row.id)).toEqual(["w1", "w2"]);
    expect(rows[0]!.prompt).toBe(brief.slice(0, SUBAGENT_ROW_PROMPT_CHARS));
    expect(rows[1]!.prompt).toBe(brief.slice(0, SUBAGENT_ROW_PROMPT_CHARS));
    expect(rows[0]).toMatchObject({ head: "claude", workerEngine: "codex", workerModel: "cross" });
    expect(rows[1]).not.toHaveProperty("workerEngine");
    expect(rows[1]).not.toHaveProperty("workerModel");
    for (const row of rows) expect(SubagentRowView.safeParse(row).success).toBe(true);
  });
});

it("projects worker runtime independently of the owning head without hydrating steps", () => {
  const book = new SubagentBook();
  book.started({ id: "w", description: "Check", type: null, prompt: "Check", background: true });
  book.loadSteps = () => { throw Error("no history reads"); };
  const record = book.list[0]!;
  record.stepCount = 42;
  record.model = "requested-only";
  const read = () => SubagentRowView.parse(book.rows("claude")[0]);
  expect(read()).not.toHaveProperty("workerEngine");
  expect(read()).not.toHaveProperty("workerModel");
  book.runtime("w", { engine: "codex" }, "resolved");
  expect(read()).toMatchObject({ head: "claude", workerEngine: "codex", workerModel: "resolved" });
  expect(read()).not.toHaveProperty("steps");
  record.runtime = { engine: "constructor" };
  expect(read()).not.toHaveProperty("workerEngine");
});

it("refreshes only the receiving bot when the detached runtime changes without a state transition", () => {
  const refreshed: string[] = [];
  const bots = new Map(["host", "owner"].map(id => [id, { refresh: () => refreshed.push(id) }]));
  const agents = new CoreAgents({ activated: false, bots } as unknown as ConstructorParameters<typeof CoreAgents>[0]);
  const base = { owner: { botId: "owner" }, host: { botId: "host" }, summary: { description: "task" },
    ownerView: { settledAt: null, unsettledAt: null }, state: "running", engine: "claude", model: "a" } as unknown as Parameters<CoreAgents["agentChanged"]>[0];
  agents.agentChanged({ ...base, model: "b" }, base);
  expect(refreshed.splice(0)).toEqual(["owner"]);
  agents.agentChanged({ ...base, engine: "codex" }, base);
  expect(refreshed.splice(0)).toEqual(["owner"]);
  agents.agentChanged({ ...base }, base);
  expect(refreshed).toEqual([]);
});

it("does not upgrade a requested model when only the engine reports in", () => {
  const book = new SubagentBook();
  book.toolUse({ id: "w", parent: null, title: "Delegate", detail: "", tool: "Agent", input: { model: "requested" } });
  const read = () => SubagentRowView.parse(book.rows("claude")[0]);
  book.runtime("w", { engine: "codex" });
  expect(read().workerEngine).toBe("codex");
  expect(read().workerModel).toBeUndefined();
  expect(book.runtime("w", { engine: "codex" }, "requested")).toBe(true);
  expect(read().workerModel).toBe("requested");
  book.runtime("w", { engine: "codex", reasoningEffort: "high" });
  expect(read().workerModel).toBe("requested");
  const restored = new SubagentBook(structuredClone(book.list));
  expect(restored.rows("claude")[0]!.workerModel).toBeUndefined();
  book.runtime("w", { engine: "agy" });
  expect(read().workerModel).toBeUndefined();
});

// The actual observation, registry, move, row projection and row deduplication. Only
// notifications, settings and the two bot shells are in-memory stand-ins.
function detachedRuntime() {
  const bots = new Map<string, Bot>();
  const profiles = ["host", "owner"].map(id => ({ id, name: id }));
  const core = new CoreAgents({ bots, profiles, activated: false } as unknown as ConstructorParameters<typeof CoreAgents>[0]);
  core.agentFlags = () => ({ agentMoves: false, claudeOwnerMoves: false });
  const registry = core.agents = new AgentRegistry(null, () => 12345);
  registry.onChange((now, previous) => core.agentChanged(now, previous));
  const sent: Array<[string, string | undefined, string | undefined]> = [];
  const facts: HostFacts = { botId: "host", engine: "claude", folder: "/work", sessionId: "s", kind: "claude-process" };
  function shell(id: string) {
    const port = core.agentPort({ id } as Parameters<CoreAgents["agentPort"]>[0]);
    const book = new SubagentBook();
    function notify() {
      const row = bot.subagentRowBook.subagentRows()[0];
      sent.push([id, row?.workerEngine, row?.workerModel]);
    }
    const bot = { profile: { id }, engine: "claude", options: { agents: port }, subagents: book,
      recordsBook: { lastRows: "" }, refresh: notify, updated: notify } as unknown as Bot;
    Object.assign(bot, { members: [bot], workers: new BotWorkers(bot), subagentRowBook: new BotSubagentRows(bot, new BotContext(bot)) });
    bots.set(id, bot);
    return { bot, port, book };
  }
  const host = shell("host");
  shell("owner");
  const task = { id: "w", type: "claude-worker", description: "Build", prompt: "Build", background: true };
  const start = (run: number) => host.book.started({ ...task, execution: { run, threadId: null, turnId: null, ownerSessionId: "s" } });
  start(1);
  const rec = host.book.list[0]!;
  rec.model = "requested";
  host.book.runtime("w", { engine: "claude" });
  const record = registry.observe(facts, rec);
  const move = newMoveId();
  registry.beginMove({ id: move, kind: "owner", agentId: record.id, phase: "intent", at: 1,
    from: { owner: { botId: "host", engine: "claude" } }, to: { owner: { botId: "owner", engine: "claude" } } });
  registry.commitMove(move);
  registry.endMove(move);
  sent.length = 0;
  function observe() {
    host.port.observed(facts, rec);
    return sent.splice(0);
  }
  return { observe, start, runtime: (engine: "claude" | "codex", model?: string) => host.book.runtime("w", { engine }, model) };
}

it("pushes each detached runtime change once even if the registry itself has no change", () => {
  const { observe, runtime, start } = detachedRuntime();
  expect(observe()).toEqual([]);
  runtime("claude", "requested");
  expect(observe()).toEqual([["owner", "claude", "requested"]]);
  expect(observe()).toEqual([]);
  runtime("codex");
  expect(observe()).toEqual([["owner", "codex", undefined]]);
  runtime("codex", "reported");
  expect(observe()).toEqual([["owner", "codex", "reported"]]);
  expect(observe()).toEqual([]);
  start(2);
  expect(observe()).toEqual([["owner", "codex", undefined]]);
  runtime("codex", "reported");
  expect(observe()).toEqual([["owner", "codex", "reported"]]);
  expect(observe()).toEqual([]);
});
