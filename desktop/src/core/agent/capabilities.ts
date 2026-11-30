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
  /**
   * Where the app-managed workers of a coordinator on this engine run: `"own-process"` (Claude: one `claude` process per
   * worker, `ClaudeWorkers`, started by the bot) or `"head"` (the Codex thread / Antigravity ACP head hosts them, and the
   * bot reads them through `head.workerHost`). Read from `bot/workers.ts` `workerHost` getter (claude → claudeWorkerHost, else the head).
   */
  workersRunIn: "own-process" | "head";
  /** `pluginWorkerPort` can start a plugin's worker for this bot (`bot/workers.ts:297`: Claude and Codex, not Antigravity). */
  pluginWorkers: boolean;
  /** The engine has its own subagent tool whose records the bot tracks (`Task` subagents with `agentID`, restart checkpoints). Codex and Antigravity only have app workers. */
  nativeSubagents: boolean;
  /**
   * The session keeps the system prompt it was launched with, so a changed prompt (or a restart that asks for a fresh session)
   * needs a new session. Codex refreshes its instructions on resume and Antigravity is given them again on `session/load`
   * (`bot/head.ts:186-188`).
   */
  launchPromptFixed: boolean;
  /** A session has a priced prompt cache with a warm window and a TTL (`bot/head.ts` `cacheCold`); only Claude's is tracked. */
  promptCacheWindow: boolean;
  /** The launch config carries the user's allow rules and external MCP servers (`bot/workers.ts:324`, `head.ts:173`); the others launch without them. */
  launchCarriesUserRules: boolean;
  /** A restart can reconcile the workers that were at work (`bot/restart.ts:390`: Antigravity's cannot, so a restart with managed work pending is blocked). */
  restartReconcilesWorkers: boolean;
  /** A tidy turn stays open while the head still owes a worker report turn (`bot/head.ts:396-404`, Codex's report turns follow on the same thread). */
  reportTurnFollowsTidy: boolean;
  /** The engine's own conversation id and recovery record are kept in the bot's settings (`agyConversation` / `agyRecovery`, `bot/head.ts:329`, `settings.ts:96`). */
  keepsConversationRecord: boolean;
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
    workersRunIn: "own-process", // bot/workers.ts:745 (workerHost getter: claude → claudeWorkerHost)
    pluginWorkers: true, // bot/workers.ts:297 (when claudeWorkersOn())
    nativeSubagents: true, // bot/restart.ts:378 (nativeChildren), turn-control.ts:565
    launchPromptFixed: true, // bot/head.ts:190 (only claude is told apart)
    promptCacheWindow: true, // bot/head.ts:134 (cacheCold)
    launchCarriesUserRules: true, // bot/workers.ts:324
    restartReconcilesWorkers: true, // bot/restart.ts:390 blocks only agy
    reportTurnFollowsTidy: false, // bot/head.ts:404 loops only for codex
    keepsConversationRecord: false, // bot/head.ts:329 clears agy's only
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
    workersRunIn: "head", // bot/workers.ts:745 (head.workerHost), codex-head.ts:457
    pluginWorkers: true, // bot/workers.ts:297, :301 (head session core)
    nativeSubagents: false, // bot/restart.ts:378 and turn-control.ts:565 are claude only
    launchPromptFixed: false, // bot/head.ts:186 "Codex refreshes its instructions on resume"
    promptCacheWindow: false, // bot/head.ts:134
    launchCarriesUserRules: false, // bot/workers.ts:324
    restartReconcilesWorkers: true, // bot/restart.ts:390 blocks only agy
    reportTurnFollowsTidy: true, // bot/head.ts:404
    keepsConversationRecord: false, // bot/head.ts:329
  },
  agy: {
    inTurnSteer: false, // agy-acp-head.ts (AgyAcpHead.steersRunning), agy-workers.ts:370 (agyWorkerHost), prompts/delegation.ts:39
    workerAdapterSteers: true, // agy-workers.ts:72 (AgyAcpAdapter)
    effortLevels: EFFORTS_BY_ENGINE.agy, // contract/efforts.ts:8; agy-workers.ts:51 (AGY_WORKER_EFFORTS) is the same list
    externalMcpOptIn: false, // head.ts:173 is Claude's launch; AgyMcpBridge mounts Botling's tools only
    quotaProbe: true, // agy-quota-api.ts (readAgyQuota), registered by agy-acp-protocol.ts (registerAntigravityQuotaReader)
    isolatedGit: false, // isolated-git.ts is Codex only
    drawsComponents: false, // bot/decisions.ts:75-76 refuses <component> and <plugin> from Antigravity
    workspaceWrite: "unsandboxed", // pipeline-access.ts (before this table): agy → unsandboxed
    toolTransport: "mcp", // agy-mcp.ts (AgyMcpBridge)
    appWorkers: true, // agy-capabilities.ts (the source-only release gate, now read from here)
    workersRunIn: "head", // bot/workers.ts:745 (head.workerHost), agy-workers.ts:370
    pluginWorkers: false, // bot/workers.ts:297 refuses
    nativeSubagents: false, // bot/restart.ts:378 and turn-control.ts:565 are claude only
    launchPromptFixed: false, // bot/head.ts:187 "agy is given them again on session/load"
    promptCacheWindow: false, // bot/head.ts:134
    launchCarriesUserRules: false, // bot/workers.ts:324
    restartReconcilesWorkers: false, // bot/restart.ts:390
    reportTurnFollowsTidy: false, // bot/head.ts:404
    keepsConversationRecord: true, // bot/head.ts:329, settings.ts:96, :288
  },
};

export const capabilitiesOf = (engine: Engine): EngineCapabilities => ENGINE_CAPABILITIES[engine];
