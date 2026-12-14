// The rows of agents moved in and of sub bots, built by the core for every bot's `subagentRows`, carry the short prompt
// preview too (the rows of a worker's own bot are in switch-snapshot.test.ts).
import { describe, expect, it } from "vitest";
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
