import type { BotToolRunner } from "../bot-tools";
import type { OrchestrationRules } from "../orchestration/default-rules";
import type { ExternalServerSpec } from "./mcp-aggregator/types";
export const AGY_EXECUTION_BLOCKED = "Antigravity execution is blocked: the CLI has no verified pre-task policy barrier. No process or task was started. Choose another engine until a safe transport is available.";
export interface AgyConfig {
  command: string;
  /** Explicit Antigravity-only user selection, captured for this head. */
  bypassPermissions?: boolean;
  /** The mode its app-managed workers start in, asked as each one starts (agy-worker-policy.ts `agyWorkerBypass`); absent: the head's own. */
  workerBypassPermissions?: () => boolean;
  /** App-owned ACP profile; never the global CLI configuration. */
  acpHome?: string;
  transport?: "acp";
  worker?: boolean;
  workerEngine?: "agy" | "codex";
  /** A worker's app_notify_owner, from its run under way (its core's `notifyOwner`); absent: the worker has no such tool. */
  workerNotify?: (args: Record<string, unknown>) => unknown;
  /** The orchestration rules its workers' own instructions come from, read as each worker starts (M7-O04); absent: core's defaults. */
  rules?: () => OrchestrationRules;
  /** The bot tools (core/bot-tools.ts: the browser pane, the Note), answered by this bot; its workers inherit it. */
  browser?: BotToolRunner;
  /** The coordinator's app_routines (bot.ts `routinesTool`): its result, or a thrown error. Workers never get it. */
  routines?: (args: Record<string, unknown>) => unknown;
  /** Model families whose workers may write spec/ (settings.json `specWriters`; default ["opus"]). Bot heads are not restricted. */
  specWriters?: readonly string[];
  processStarted?: (pid: number) => void;
  canStartReport?: () => boolean;
  prefixArgs?: string[];
  cwd: string;
  /** More folders the file tools may use: the project's `.bot` when the session starts in an app worktree. */
  addDirs?: string[];
  env?: Record<string, string | undefined>;
  sessionId: string;
  resume: boolean;
  model?: string | null;
  effort?: string | null;
  /**
   * The bot's own choice for its Antigravity workers, read as each one starts (settings: Antigravity workers' model
   * and effort). A value left null is the head's (`model`, `effort`). Codex workers of this head do not use it.
   */
  workerChoice?: () => { model?: string | null; effort?: string | null };
  systemPrompt?: string;
  /**
   * Plugins' skill folders (engine-skills.ts): materialized into the profile's `config/skills/<skill>`, so this head and its workers
   * (which inherit them) discover and read the skills natively. None: no `config/skills` folder.
   */
  skillRoots?: string[];
  /** Separate execution instructions; never inherit the coordinator policy. */
  workerInstructions?: string;
  /** Typed worker prompt builder (M6): composes worker systemPrompt per run without launch-time patching. */
  workerInstructionsFor?: (options: { rules?: OrchestrationRules }) => string;
  /** Enabled plugin MCP servers (engine-layer.ts) exposed via UnifiedMcpAggregator under engineBackend.agy === "t3". */
  pluginMcp?: Record<string, unknown>;
  /** Opted-in per-bot external MCP servers (external-mcp.ts) exposed via UnifiedMcpAggregator under engineBackend.agy === "t3". */
  externalMcp?: Record<string, unknown>;
  /** Structured external MCP server specs (optional explicit specs for UnifiedMcpAggregator). */
  externalMcpSpecs?: readonly ExternalServerSpec[];
}
