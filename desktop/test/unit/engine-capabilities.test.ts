// ENGINE_CAPABILITIES (src/core/agent/capabilities.ts) is the one table of engine differences. The readers that still
// spell a difference themselves (WorkerAdapter / WorkerHost `steersRunning`, EFFORTS_BY_ENGINE, DELEGATION_CAPS, the
// engine-specific effort readers) must agree with it, so drift fails here until their cards migrate them to the table.
import { describe, expect, it } from "vitest";
import { ENGINE_CAPABILITIES, capabilitiesOf } from "../../src/core/agent/capabilities";
import { pipelineCapabilities } from "../../src/core/agent/pipeline-access";
import { agyWorkerRuntimeEnabled } from "../../src/core/agent/agy-capabilities";
import { ClaudeWorkerAdapter } from "../../src/core/agent/claude-workers";
import { CLAUDE_EFFORTS } from "../../src/core/agent/claude-worker-launch";
import { CodexThreadAdapter } from "../../src/core/agent/codex-thread";
import { codexEffort } from "../../src/core/agent/codex-types";
import { codexWorkerHost } from "../../src/core/agent/codex-head";
import { AgyAcpAdapter, agyWorkerHost } from "../../src/core/agent/agy-workers";
import { ComponentEditorAdapter } from "../../src/core/agent/component-editor";
import { DELEGATION_CAPS } from "../../src/core/prompts/delegation";
import { EFFORTS_BY_ENGINE } from "../../src/contract/efforts";
import { ENGINES, type Engine } from "../../src/core/heads";
import { HEAD_CAPABILITIES } from "../../src/core/agent/head-adapter";

const ENGINE_LIST: Engine[] = ["claude", "codex", "agy"];

describe("ENGINE_CAPABILITIES", () => {
  it("has exactly one row per engine", () => {
    expect([...ENGINES].sort()).toEqual([...ENGINE_LIST].sort());
    expect(Object.keys(ENGINE_CAPABILITIES).sort()).toEqual([...ENGINE_LIST].sort());
    for (const engine of ENGINES) expect(capabilitiesOf(engine)).toBe(ENGINE_CAPABILITIES[engine]);
  });

  it("matches the contract's table of flags (docs/engine-contract.md §2)", () => {
    expect(ENGINES.map((e) => ENGINE_CAPABILITIES[e].inTurnSteer)).toEqual([true, true, false]);
    expect(ENGINES.map((e) => ENGINE_CAPABILITIES[e].externalMcpOptIn)).toEqual([true, false, false]);
    expect(ENGINES.map((e) => ENGINE_CAPABILITIES[e].quotaProbe)).toEqual([true, true, true]);
    expect(ENGINES.map((e) => ENGINE_CAPABILITIES[e].isolatedGit)).toEqual([false, true, false]);
    expect(ENGINES.map((e) => ENGINE_CAPABILITIES[e].drawsComponents)).toEqual([true, true, false]);
  });

  it("agrees with each WorkerAdapter.steersRunning", () => {
    const claude = new ClaudeWorkerAdapter({} as never, (() => { throw new Error("unused"); }) as never);
    const codex = new CodexThreadAdapter({} as never);
    const agy = new AgyAcpAdapter({ acpHome: "/tmp/engine-capabilities-unused" } as never, (() => { throw new Error("unused"); }) as never);
    const editor = new ComponentEditorAdapter({} as never);
    for (const adapter of [claude, codex, agy, editor]) {
      expect(adapter.steersRunning, `${adapter.kind} (${adapter.engine})`).toBe(ENGINE_CAPABILITIES[adapter.engine].workerAdapterSteers);
    }
    expect([claude.engine, codex.engine, agy.engine, editor.engine]).toEqual(["claude", "codex", "agy", "claude"]);
  });

  it("agrees with each WorkerHost.steersRunning and with DELEGATION_CAPS.steerWorkerRun", () => {
    expect(codexWorkerHost({} as never, () => {}).steersRunning).toBe(ENGINE_CAPABILITIES.codex.inTurnSteer);
    expect(agyWorkerHost(() => undefined).steersRunning).toBe(ENGINE_CAPABILITIES.agy.inTurnSteer);
    for (const engine of ENGINES) expect(DELEGATION_CAPS[engine].steerWorkerRun, engine).toBe(ENGINE_CAPABILITIES[engine].inTurnSteer);
  });

  it("takes its effort levels from EFFORTS_BY_ENGINE, which the engine-side readers accept and refuse alike", () => {
    for (const engine of ENGINES) expect(ENGINE_CAPABILITIES[engine].effortLevels, engine).toBe(EFFORTS_BY_ENGINE[engine]);
    expect([...CLAUDE_EFFORTS]).toEqual([...ENGINE_CAPABILITIES.claude.effortLevels]);
    for (const level of ["low", "medium", "high", "xhigh", "max"]) {
      expect(codexEffort(level) !== null, `codex ${level}`).toBe(ENGINE_CAPABILITIES.codex.effortLevels.includes(level as never));
    }
  });

  it("is what pipelineCapabilities reads", () => {
    for (const engine of ENGINES) expect(pipelineCapabilities(engine)).toEqual({ workspaceWrite: ENGINE_CAPABILITIES[engine].workspaceWrite });
    expect(ENGINES.map((e) => pipelineCapabilities(e).workspaceWrite)).toEqual(["unsandboxed", "sandboxed", "unsandboxed"]);
  });

  it("is what the Antigravity worker gate reads", () => {
    expect(agyWorkerRuntimeEnabled()).toBe(ENGINE_CAPABILITIES.agy.appWorkers);
    expect(agyWorkerRuntimeEnabled()).toBe(true);
  });
});

// The members core/bot reads in place of `engine === "…"` (card E6). Each row is the comparison it replaced, written
// out as the old predicate, so a changed value fails here before it changes which engine gets which behavior.
describe("ENGINE_CAPABILITIES members that replaced engine-name comparisons in core/bot", () => {
  const replaced: Record<string, { member: (e: Engine) => unknown; was: (e: Engine) => unknown }> = {
    "workersRunIn (workers.ts, restart.ts, head.ts, turn-control.ts)": { member: (e) => ENGINE_CAPABILITIES[e].workersRunIn === "head", was: (e) => e === "codex" || e === "agy" },
    "nativeSubagents (restart.ts nativeChildren, turn-control.ts reportFinished, workers.ts label)": { member: (e) => ENGINE_CAPABILITIES[e].nativeSubagents, was: (e) => e === "claude" },
    "launchPromptFixed (head.ts, restart.ts freshSessionAsked)": { member: (e) => ENGINE_CAPABILITIES[e].launchPromptFixed, was: (e) => e === "claude" },
    "promptCacheWindow (head.ts cacheCold)": { member: (e) => ENGINE_CAPABILITIES[e].promptCacheWindow, was: (e) => e === "claude" },
    "launchCarriesUserRules (workers.ts claudeOptions)": { member: (e) => ENGINE_CAPABILITIES[e].launchCarriesUserRules, was: (e) => e === "claude" },
    "restartReconcilesWorkers (restart.ts blocked)": { member: (e) => ENGINE_CAPABILITIES[e].restartReconcilesWorkers, was: (e) => e !== "agy" },
    "reportTurnFollowsTidy (head.ts maintenance)": { member: (e) => ENGINE_CAPABILITIES[e].reportTurnFollowsTidy, was: (e) => e === "codex" },
    "keepsConversationRecord (head.ts newSession, settings.ts)": { member: (e) => ENGINE_CAPABILITIES[e].keepsConversationRecord, was: (e) => e === "agy" },
    "pluginWorkers (workers.ts pluginWorkerPort)": { member: (e) => ENGINE_CAPABILITIES[e].pluginWorkers, was: (e) => e === "claude" || e === "codex" },
    "confirmsRestartTurn (restart.ts retry of a continue; HEAD_CAPABILITIES)": { member: (e) => HEAD_CAPABILITIES[e].confirmsRestartTurn, was: (e) => e === "codex" },
  };
  for (const [name, { member, was }] of Object.entries(replaced)) {
    it(`${name} gives every engine the answer the old comparison gave`, () => {
      for (const engine of ENGINES) expect(member(engine), engine).toBe(was(engine));
    });
  }

  it("keeps own-process workers (Claude) and head-hosted workers exclusive", () => {
    for (const engine of ENGINES) expect(["own-process", "head"]).toContain(ENGINE_CAPABILITIES[engine].workersRunIn);
    expect(ENGINES.filter((e) => ENGINE_CAPABILITIES[e].workersRunIn === "own-process")).toEqual(["claude"]);
  });
});
