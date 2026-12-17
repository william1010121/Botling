// planMove (A1.6): engine × state × background × target. An owner move keeps the agent where it runs; a Claude
// subagent inside its parent's turn does not move until claudeOwnerMoves (A3). (The move into a new sub bot, and the
// hand-off that went with it, were removed with sub bots on 2026-12-18.)
import { describe, expect, it } from "vitest";
import { planMove, unmovable, type BotFacts, type MoveFacts, type MoveTarget } from "../../src/core/agent-moves";
import type { AgentEngine, AgentRecord, AgentState } from "../../src/core/agent-registry";

const bot = (id: string, more: Partial<BotFacts> = {}): BotFacts => ({ id, name: id, role: "manager", parent: null, maintainer: false, problem: null, folder: `/w/${id}`, engine: "claude", heads: ["claude"], ...more, main: more.main ?? more.engine ?? "claude" });
const project = bot("project", { engine: "codex", heads: ["codex", "claude"] });
const other = bot("other", { role: "bot" });
const subBot = bot("sub", { role: "bot", parent: "project", folder: "/w/project" });
const main = bot("main", { role: "main" });
const maintainer = bot("maint", { maintainer: true });

function record(engine: AgentEngine, state: AgentState, background: boolean, owner = project, host = project): AgentRecord {
  return {
    v: 1, id: "ag-1", nativeId: "n1", engine, background,
    owner: { botId: owner.id, engine: owner.engine, since: 0, history: [] },
    host: { botId: host.id, engine: host.engine, kind: engine === "claude" ? "claude-sidechain" : engine === "codex" ? "codex-thread" : "agy-acp", sessionId: null, folder: host.folder },
    handle: { kind: "codex-thread", threadId: null, coordinatorSessionId: "", run: 1 },
    promptHash: null, model: null, effort: null, state,
    summary: { description: "d", prompt: "p", lastReport: null, stepCount: 0, toolCount: 0, lastStepAt: null, statusFile: null, handoffFile: null },
    relay: { muted: false, pendingMessages: [], report: null }, ownerView: { settledAt: null, unsettledAt: null },
    createdAt: 0, updatedAt: 0, endedAt: null, rev: 1,
  };
}

const bots = new Map([project, other, subBot, main, maintainer].map((b) => [b.id, b]));
function facts(rec: AgentRecord, to: MoveTarget, more: Partial<MoveFacts> = {}): MoveFacts {
  const owner = bots.get(rec.owner.botId)!;
  return { owner, host: bots.get(rec.host.botId) ?? null, ...(to.kind === "bot" ? { target: bots.get(to.botId) ?? null } : {}), project: owner.parent ? bots.get(owner.parent)! : owner, pending: false, claudeOwnerMoves: false, ...more };
}
const plan = (rec: AgentRecord, to: MoveTarget, more: Partial<MoveFacts> = {}) => planMove(rec, to, facts(rec, to, more));
const toBot = (botId: string): MoveTarget => ({ kind: "bot", botId });

describe("Codex and Antigravity: owner moves in any state but lost", () => {
  const states: AgentState[] = ["running", "idle", "completed", "failed", "stopped", "interrupted", "reportPending"];
  for (const engine of ["codex", "agy"] as const) {
    for (const state of states) {
      it(`${engine} ${state} → another bot / a child chat`, () => {
        const rec = record(engine, state, true);
        expect(plan(rec, toBot("other"))).toEqual({ mode: "owner", to: { botId: "other", engine: "claude" } });
        expect(plan(rec, toBot("sub"))).toEqual({ mode: "owner", to: { botId: "sub", engine: "claude" } });
      });
    }
    it(`${engine} lost: refused everywhere`, () => {
      const rec = record(engine, "lost", true);
      for (const to of [toBot("other"), { kind: "back" } as MoveTarget]) expect(plan(rec, to)).toEqual({ refuse: expect.stringMatching(/host is gone/) });
    });
  }

  it("back to its host when owned elsewhere (by name or by the host's id); not when it is with its host already", () => {
    const rec = record("codex", "running", true, other, project);
    expect(plan(rec, { kind: "back" })).toEqual({ mode: "owner", to: { botId: "project", engine: "codex" } });
    expect(plan(rec, toBot("project"))).toEqual({ mode: "owner", to: { botId: "project", engine: "codex" } });
    expect(plan(record("codex", "running", true), { kind: "back" })).toEqual({ refuse: "It is already with project." });
  });
});

describe("refusals for every engine", () => {
  for (const engine of ["claude", "codex", "agy"] as const) {
    it(`${engine}: same owner, the main bot, Maintainer, a missing bot, a pending move`, () => {
      const rec = record(engine, "running", true);
      const more = { claudeOwnerMoves: true };
      expect(plan(rec, toBot("project"), more)).toEqual({ refuse: "It already belongs to project." });
      expect(plan(rec, toBot("main"), more)).toEqual({ refuse: expect.stringMatching(/main bot cannot take/) });
      expect(plan(rec, toBot("maint"), more)).toEqual({ refuse: expect.stringMatching(/Maintainer cannot take/) });
      expect(plan(rec, toBot("nobody"), more)).toEqual({ refuse: "There is no such bot." });
      expect(plan(rec, toBot("other"), { pending: true })).toEqual({ refuse: expect.stringMatching(/still under way/) });
    });
  }
  it("a target that cannot run", () => {
    const rec = record("codex", "running", true);
    expect(planMove(rec, toBot("other"), { ...facts(rec, toBot("other")), target: { ...other, problem: "Its folder is not there." } })).toEqual({ refuse: expect.stringMatching(/cannot run now/) });
  });
});

describe("Claude", () => {
  it("a subagent inside its parent's turn (foreground, running or ended) does not move, and says why", () => {
    for (const state of ["running", "completed", "stopped"] as AgentState[]) {
      const rec = record("claude", state, false);
      expect(plan(rec, toBot("other"))).toEqual({ refuse: expect.stringMatching(/runs inside its parent's turn/) });
      expect(plan(rec, toBot("sub"))).toEqual({ refuse: expect.stringMatching(/runs inside its parent's turn/) });
    }
  });
  it("background: stays until claudeOwnerMoves, then an owner move", () => {
    const rec = record("claude", "running", true);
    expect(plan(rec, toBot("other"))).toEqual({ refuse: expect.stringMatching(/runs inside its parent's turn/) });
    expect(plan(rec, toBot("other"), { claudeOwnerMoves: true })).toEqual({ mode: "owner", to: { botId: "other", engine: "claude" } });
  });
  it("unmovable says why a row's ⋯ cannot move it", () => {
    expect(unmovable(record("claude", "running", false), { owner: project, pending: false, claudeOwnerMoves: false })).toMatch(/only app-managed workers can/);
    expect(unmovable(record("codex", "running", true, subBot, subBot), { owner: subBot, pending: false, claudeOwnerMoves: false })).toBeNull();
    expect(unmovable(record("codex", "lost", true), { owner: project, pending: false, claudeOwnerMoves: false })).toMatch(/host is gone/);
  });
});
