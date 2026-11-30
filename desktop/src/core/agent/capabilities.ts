// What differs between engines, in one table. `docs/engine-contract.md` §2 names the flags; this is where they live.
// A new engine difference is a new field here, never an `engine === "…"` comparison in `core/bot` or `core/server`.
// Every value is copied from the behavior it replaces (file:line in the comments, as of this commit); the readers that
// still spell the difference themselves are held to this table by test/unit/engine-capabilities.test.ts.
import { EFFORTS_BY_ENGINE, type EffortLevel } from "../../contract/efforts";
import type { Engine } from "../heads";

/** What a pipeline step with write access gets: the engine's own sandbox, no sandbox (auto-approved), or nothing. */
export type WorkspaceWrite = "sandboxed" | "unsandboxed" | false;

/** How the app's tools reach the engine: an MCP server it connects to, or `dynamicTools` in the thread/start params. */
export type ToolTransport = "mcp" | "dynamicTools";

export interface EngineCapabilities {
  /**
   * Contract flag `inTurnSteer`: a coordinator on this engine can put words into a worker's running turn (a busy worker
   * otherwise refuses and follow-ups name the run). Same value as `WorkerHost.steersRunning` and `DelegationCaps.steerWorkerRun`.
   */
  inTurnSteer: boolean;
  /**
   * The adapter side of the same question: `WorkerAdapter.steersRunning`. Antigravity's ACP worker takes words at its next
   * tool result (`AgyAcpHead.offerInsert`), so its adapter says true while its host (`inTurnSteer`) says false.
   */
  workerAdapterSteers: boolean;
  /** Contract flag `effortLevels`: the effort levels the engine's own control takes (empty: no effort picker). Shared list, not a copy. */
  effortLevels: readonly EffortLevel[];
  /** Contract flag `externalMcpOptIn`: a bot may opt in to the user's external MCP servers (`agent/external-mcp.ts`). */
  externalMcpOptIn: boolean;
  /** Contract flag `quotaProbe`: a read-only subscription quota probe exists (`core/quota.ts`, `core/agy-quota-api.ts`). */
  quotaProbe: boolean;
  /** Contract flag `isolatedGit`: one request approves an isolated `bot/` worktree commit (`agent/isolated-git.ts`). */
  isolatedGit: boolean;
  /** The bot may answer with `<component>` / `<plugin>` requests; false: the app refuses them (`core/bot/decisions.ts:74-76`). */
  drawsComponents: boolean;
  /** Write mode a pipeline step with write access gets (`pipelineCapabilities`). */
  workspaceWrite: WorkspaceWrite;
  /** How the app's tools reach the engine. */
  toolTransport: ToolTransport;
  /** App-managed workers run on this engine (the Antigravity release gate `agyWorkerRuntimeEnabled`). */
  appWorkers: boolean;
}

export const ENGINE_CAPABILITIES: Record<Engine, EngineCapabilities> = {
  claude: {
    inTurnSteer: true, // claude-workers.ts:557 (ClaudeWorkers), prompts/delegation.ts:27 (steerWorkerRun)
    workerAdapterSteers: true, // claude-workers.ts:116 (ClaudeWorkerAdapter)
    effortLevels: EFFORTS_BY_ENGINE.claude, // contract/efforts.ts:6
    externalMcpOptIn: true, // head.ts:173 (the only head that passes `externalMcp` through `safeExternalMcpForLaunch`)
    quotaProbe: true, // quota.ts:48 (readClaudeQuota)
    isolatedGit: false, // isolated-git.ts is wired only in codex-types / codex-session-turns / codex-thread
    drawsComponents: true, // bot/decisions.ts:75 (only agy is filtered)
    workspaceWrite: "unsandboxed", // agent/pipeline-access.ts (before this table): claude → unsandboxed
    toolTransport: "mcp", // claude-workers.ts CLAUDE_APP_SERVER / CLAUDE_APP_TOOLS
    appWorkers: true, // always on
  },
  codex: {
    inTurnSteer: true, // codex-head.ts:457 (codexWorkerHost), prompts/delegation.ts:33
    workerAdapterSteers: true, // codex-thread.ts:146 (CodexThreadAdapter)
    effortLevels: EFFORTS_BY_ENGINE.codex, // contract/efforts.ts:7
    externalMcpOptIn: false, // no `externalMcp` in codex config (codex-types.ts)
    quotaProbe: true, // quota.ts:13 (QuotaRetriever "codex"), usage.ts codexRateLimits
    isolatedGit: true, // codex-types.ts:3, codex-session-turns.ts, codex-thread.ts
    drawsComponents: true, // bot/decisions.ts:75
    workspaceWrite: "sandboxed", // pipeline-access.ts (before this table): codex → sandboxed
    toolTransport: "dynamicTools", // codex-session-rpc.ts:588-600, codex-thread.ts:308
    appWorkers: true, // always on
  },
  agy: {
    inTurnSteer: false, // agy-acp.ts:918 (AgyAcpHead), agy-workers.ts:370 (agyWorkerHost), prompts/delegation.ts:39
    workerAdapterSteers: true, // agy-workers.ts:72 (AgyAcpAdapter)
    effortLevels: EFFORTS_BY_ENGINE.agy, // contract/efforts.ts:8; agy-workers.ts:51 (AGY_WORKER_EFFORTS) is the same list
    externalMcpOptIn: false, // head.ts:173 is Claude's launch; AgyMcpBridge mounts Botling's tools only
    quotaProbe: true, // agy-quota-api.ts (readAgyQuota), registered by agy-acp.ts:7
    isolatedGit: false, // isolated-git.ts is Codex only
    drawsComponents: false, // bot/decisions.ts:75-76 refuses <component> and <plugin> from Antigravity
    workspaceWrite: "unsandboxed", // pipeline-access.ts (before this table): agy → unsandboxed
    toolTransport: "mcp", // agy-mcp.ts (AgyMcpBridge)
    appWorkers: true, // agy-capabilities.ts (the source-only release gate, now read from here)
  },
};

export const capabilitiesOf = (engine: Engine): EngineCapabilities => ENGINE_CAPABILITIES[engine];
