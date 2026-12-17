// What differs between engines, in one table. `docs/engine-contract.md` §2 names the flags; this is where they live.
// A new engine difference is a new field here, never an `engine === "…"` comparison in `core/bot` or `core/server`.
// Every value is copied from the behavior it replaces (file:line in the comments, as of this commit); the readers that
// still spell the difference themselves are held to this table by test/unit/engine-capabilities.test.ts.
import { EFFORTS_BY_ENGINE, type EffortLevel } from "../../contract/efforts";
import type { Engine } from "../heads";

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
  /** The bot may ask Maintainer for a plugin with `<plugin>`; false: the app refuses it (`core/bot/decisions.ts` handleRequests). `<component>` reaches Maintainer from every engine. */
  asksForPlugins: boolean;
  /** How the app's tools reach the engine. */
  toolTransport: ToolTransport;
  /** Native image blocks in an app tool result. */
  toolResultImages: boolean;
  /** Changing the advertised tab inventory can keep the provider conversation. */
  toolInventoryKeepsSession: boolean;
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
  /**
   * A session past its warm window is not resumed: its last model call (the coordinator's, `bot/head-events.ts` `onItem`) is
   * tracked, and the next wake after WARM_WINDOW_MS starts a new session briefed from memory.md and the chat (`bot/head.ts`
   * `cacheCold`); an idle sleep ends the session too. Resuming a cold conversation resends all of it uncached (Claude: eeg,
   * 2026-11-17; Antigravity: botling, one conversation resumed since 2026-11-18). Every engine has it (user decision 2026-12-15).
   * An engine without it keeps its session through an idle sleep where `head-events.ts` `onExit` always kept it (`slept`).
   * (Named `promptCacheWindow` until 2026-12-15, when it was Claude's only.)
   */
  idleSessionEnds: boolean;
  /** The launch config carries the user's allow rules and external MCP servers (`bot/workers.ts:324`, `head.ts:173`); the others launch without them. */
  launchCarriesUserRules: boolean;
  /** A restart can reconcile the workers that were at work (`bot/restart.ts:390`: Antigravity's cannot, so a restart with managed work pending is blocked). */
  restartReconcilesWorkers: boolean;
  /** A tidy turn stays open while the head still owes a worker report turn (`bot/head.ts:396-404`, Codex's report turns follow on the same thread). */
  reportTurnFollowsTidy: boolean;
  /** The engine's own conversation id and recovery record are kept in the bot's settings (`agyConversation` / `agyRecovery`, `bot/head.ts:329`, `settings.ts:96`). */
  keepsConversationRecord: boolean;
  /** The engine has an Artifact tool, so results may be published; false: results stay local (`prompt-arch/context.ts:32` `publishing`, `core-process.ts` localOnly). */
  artifactTool: boolean;
  /** The bot's special skills are linked into its launch (`server/send.ts:205` `specialSkillsReady`, `prompt-arch/fragments/v2.ts:442` `v2.bot-skills`); only Claude takes them. */
  specialSkills: boolean;
  /** Approvals are asked one action at a time, with no "always allow" for a kind of call (`bot/context.ts:78` `singleActionApprovals`). */
  singleActionApprovals: boolean;
  /**
   * The session reads `memory.md` and the recent chat itself, so a wake carries neither; the others are handed both
   * (`bot/decisions.ts:41` `withSavedMemory`, `bot/delivery.ts:287`, `:328`, `:340` `wakeLine`).
   */
  readsOwnMemory: boolean;
  /** An attached image is passed by its file path whatever the extension; the others only when `imageMediaType` knows it (`bot/delivery.ts:188`). */
  imagePathAnyType: boolean;
  /** The conversation survives a process exit (cancel, sleep, shutdown) and the next start resumes it by its id, not by a briefing (`bot/head-events.ts:579`, `:601`, `:613`). */
  resumesAfterExit: boolean;
  /** A collaboration route to or from this engine needs it enabled among the bot's heads; routes between the others are open while it is not (`bot/context.ts:82` `allowsEngineRoute`). */
  routeNeedsEnabledHead: boolean;
  /** An answer to a shared decision (an open question) is sent on to the head that asked it (`bot/decisions.ts:136` `resolveDecision`); Antigravity's is not. */
  routesDecisionAnswers: boolean;
  /** A running worker can be asked to hand over before it is moved to another bot (`server/agents.ts:383` `askForHandoff`; never Claude, never Antigravity). */
  handoffAskable: boolean;
  /** A rate-limit snapshot carries every window together: one without a 5-hour window means there is none now (`core/usage.ts:257` `note`). */
  rateLimitSnapshotWhole: boolean;
  /** A monitor's chip is found in the stored record of the turn that started it, not in the turn under way (`bot/head-events.ts:653` `monitorStateOf`). */
  monitorChipFromRecord: boolean;
  /**
   * A coordinating head's file reads are held to its own files (`agent/coordinator-scope.ts`): no shell, no search beyond them.
   * Claude: `--disallowedTools` and a PreToolUse hook; Codex: `app_read` scoped. Antigravity's ACP 1.5 head keeps native read_file
   * (it opens offloaded preview images): a hook makes every read_file ask Botling, which answers by its path.
   */
  coordinatorReadsScoped: boolean;
  /**
   * The conversation size (tokens, the engine's own count after a turn: the result's `context`) at which the next turn starts a
   * new session, briefed as a wake is (`bot/head.ts` `sessionFull`); null: never for its size. Antigravity rereads the whole
   * conversation at every model call and compacts it only near 510k (research 2026-12-17: a 150k cap saves 61–67% of head use);
   * Claude and Codex heads take the same cap. Workers are no heads: never switched for it.
   */
  freshSessionAtContext: number | null;
}

/**
 * The one cap for a head's conversation, whatever its engine (the user's choices: 2026-12-17 "對話到 15 萬自動換新" for
 * Antigravity; 2026-12-18 the same for Claude and Codex heads, with no wrap-up turn before the switch).
 */
export const HEAD_FRESH_SESSION_TOKENS = 150_000;

export const ENGINE_CAPABILITIES: Record<Engine, EngineCapabilities> = {
  claude: {
    toolInventoryKeepsSession: true,
    inTurnSteer: true, // claude-workers.ts:557 (ClaudeWorkers), prompts/delegation.ts:27 (steerWorkerRun)
    workerAdapterSteers: true, // claude-workers.ts:116 (ClaudeWorkerAdapter)
    effortLevels: EFFORTS_BY_ENGINE.claude, // contract/efforts.ts:6
    externalMcpOptIn: true, // head.ts:173 (the only head that passes `externalMcp` through `safeExternalMcpForLaunch`)
    quotaProbe: true, // quota.ts:48 (readClaudeQuota)
    isolatedGit: false, // isolated-git.ts is wired only in codex-types / codex-session-turns / codex-thread
    asksForPlugins: true, // bot/decisions.ts handleRequests (only agy is refused)
    toolResultImages: true, // Claude SDK MCP tool results accept image blocks
    toolTransport: "mcp", // claude-workers.ts CLAUDE_APP_SERVER / CLAUDE_APP_TOOLS
    appWorkers: true, // always on
    workersRunIn: "own-process", // bot/workers.ts:745 (workerHost getter: claude → claudeWorkerHost)
    pluginWorkers: true, // bot/workers.ts:297 (when claudeWorkersOn())
    nativeSubagents: true, // bot/restart.ts:378 (nativeChildren), turn-control.ts:565
    launchPromptFixed: true, // bot/head.ts:190 (only claude is told apart)
    idleSessionEnds: true, // bot/head.ts cacheCold
    launchCarriesUserRules: true, // bot/workers.ts:324
    restartReconcilesWorkers: true, // bot/restart.ts:390 blocks only agy
    reportTurnFollowsTidy: false, // bot/head.ts:404 loops only for codex
    keepsConversationRecord: false, // bot/head.ts:329 clears agy's only
    artifactTool: true, // prompt-arch/context.ts:32 (only Codex and Antigravity are told "localOnly")
    specialSkills: true, // server/send.ts:205, prompt-arch/fragments/v2.ts:442
    singleActionApprovals: false, // bot/context.ts:78 is Antigravity's only
    readsOwnMemory: true, // bot/decisions.ts:41, bot/delivery.ts:340
    imagePathAnyType: false, // bot/delivery.ts:188 is Codex's only
    resumesAfterExit: false, // bot/head-events.ts:601, :613 are Antigravity's only
    routeNeedsEnabledHead: false, // bot/context.ts:82
    routesDecisionAnswers: true, // bot/decisions.ts:136
    handoffAskable: false, // server/agents.ts:421 "Never Claude"
    rateLimitSnapshotWhole: false, // core/usage.ts:257 is Codex's only
    monitorChipFromRecord: false, // bot/head-events.ts:653 is Codex's only
    coordinatorReadsScoped: true, // head.ts COORDINATOR_SCOPE_HOOK, coordinator-scope.ts coordinatorScopeDecision
    freshSessionAtContext: HEAD_FRESH_SESSION_TOKENS, // head.ts: the result's context is the last main call's input + cache read + cache creation
  },
  codex: {
    toolInventoryKeepsSession: false,
    inTurnSteer: true, // codex-head.ts:457 (codexWorkerHost), prompts/delegation.ts:33
    workerAdapterSteers: true, // codex-thread.ts:146 (CodexThreadAdapter)
    effortLevels: EFFORTS_BY_ENGINE.codex, // contract/efforts.ts:7
    externalMcpOptIn: false, // no `externalMcp` in codex config (codex-types.ts)
    quotaProbe: true, // quota.ts:13 (QuotaRetriever "codex"), usage.ts codexRateLimits
    isolatedGit: true, // codex-types.ts:3, codex-session-turns.ts, codex-thread.ts
    asksForPlugins: true, // bot/decisions.ts handleRequests
    toolResultImages: true, // codex-generated/v2/DynamicToolCallOutputContentItem.ts
    toolTransport: "dynamicTools", // codex-session-rpc.ts:588-600, codex-thread.ts:308
    appWorkers: true, // always on
    workersRunIn: "head", // bot/workers.ts:745 (head.workerHost), codex-head.ts:457
    pluginWorkers: true, // bot/workers.ts:297, :301 (head session core)
    nativeSubagents: false, // bot/restart.ts:378 and turn-control.ts:565 are claude only
    launchPromptFixed: false, // bot/head.ts:186 "Codex refreshes its instructions on resume"
    idleSessionEnds: true, // bot/head.ts cacheCold (user decision 2026-12-15: the same as Claude)
    launchCarriesUserRules: false, // bot/workers.ts:324
    restartReconcilesWorkers: true, // bot/restart.ts:390 blocks only agy
    reportTurnFollowsTidy: true, // bot/head.ts:404
    keepsConversationRecord: false, // bot/head.ts:329
    artifactTool: false, // prompt-arch/context.ts:32
    specialSkills: false, // server/send.ts:205
    singleActionApprovals: false, // bot/context.ts:78
    readsOwnMemory: false, // bot/decisions.ts:41 (Codex is given memory and the chat)
    imagePathAnyType: true, // bot/delivery.ts:188
    resumesAfterExit: false, // bot/head-events.ts:601, :613
    routeNeedsEnabledHead: false, // bot/context.ts:82
    routesDecisionAnswers: true, // bot/decisions.ts:136
    handoffAskable: true, // server/agents.ts:421
    rateLimitSnapshotWhole: true, // core/usage.ts:257
    monitorChipFromRecord: true, // bot/head-events.ts:653
    coordinatorReadsScoped: true, // COORDINATOR_CONFIG (no shell), app/read.ts workspaceRead with coordinator-scope.ts codexReadScope
    freshSessionAtContext: HEAD_FRESH_SESSION_TOKENS, // codex-session-rpc.ts: the result's context is thread/tokenUsage/updated last.totalTokens
  },
  agy: {
    toolResultImages: false, // ACP offloads MCP image blocks to files; the model opens them with native read_file
    toolInventoryKeepsSession: false, // Conservative pending validation of changed MCP tools on session/load.
    inTurnSteer: false, // agy-acp-head.ts (AgyAcpHead.steersRunning), agy-workers.ts:370 (agyWorkerHost), prompts/delegation.ts:39
    workerAdapterSteers: true, // agy-workers.ts:72 (AgyAcpAdapter)
    effortLevels: EFFORTS_BY_ENGINE.agy, // contract/efforts.ts:8; agy-workers.ts:51 (AGY_WORKER_EFFORTS) is the same list
    externalMcpOptIn: false, // head.ts:173 is Claude's launch; AgyMcpBridge mounts Botling's tools only
    quotaProbe: true, // agy-quota-api.ts (readAgyQuota), registered by agy-acp-protocol.ts (registerAntigravityQuotaReader)
    isolatedGit: false, // isolated-git.ts is Codex only
    asksForPlugins: false, // bot/decisions.ts handleRequests refuses <plugin> from Antigravity; prompts/v2.ts leaves <plugin> out of its actions
    toolTransport: "mcp", // agy-mcp.ts (AgyMcpBridge)
    appWorkers: true, // agy-capabilities.ts (the source-only release gate, now read from here)
    workersRunIn: "head", // bot/workers.ts:745 (head.workerHost), agy-workers.ts:370
    pluginWorkers: false, // bot/workers.ts:297 refuses
    nativeSubagents: false, // bot/restart.ts:378 and turn-control.ts:565 are claude only
    launchPromptFixed: false, // bot/head.ts:187 "agy is given them again on session/load"
    idleSessionEnds: true, // bot/head.ts cacheCold (user decision 2026-12-15: the same as Claude)
    launchCarriesUserRules: false, // bot/workers.ts:324
    restartReconcilesWorkers: false, // bot/restart.ts:390
    reportTurnFollowsTidy: false, // bot/head.ts:404
    keepsConversationRecord: true, // bot/head.ts:329, settings.ts:96, :288
    artifactTool: false, // prompt-arch/context.ts:32
    specialSkills: false, // server/send.ts:205
    singleActionApprovals: true, // bot/context.ts:78
    readsOwnMemory: false, // bot/decisions.ts:41
    imagePathAnyType: false, // bot/delivery.ts:188
    resumesAfterExit: true, // bot/head-events.ts:601, :613 ("agy resumes by its actual conversation ID")
    routeNeedsEnabledHead: true, // bot/context.ts:82
    routesDecisionAnswers: false, // bot/decisions.ts:136
    handoffAskable: false, // server/agents.ts:421 "Never Antigravity"
    rateLimitSnapshotWhole: false, // core/usage.ts:257
    monitorChipFromRecord: false, // bot/head-events.ts:653
    coordinatorReadsScoped: true, // agy-worker-policy.ts force_ask hook on read_file; agy-acp-protocol.ts permission() checks its Path (coordinator-scope.ts agyReadAllowed)
    freshSessionAtContext: HEAD_FRESH_SESSION_TOKENS, // agy-acp-protocol.ts: the result's context is ACP usage_update `used`
  },
};

export const capabilitiesOf = (engine: Engine): EngineCapabilities => ENGINE_CAPABILITIES[engine];
