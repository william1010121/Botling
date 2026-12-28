import type { TabMcpTool } from "../app-tools/tab-tools";
import type { BotToolRunner } from "../bot-tools";
import type { OrchestrationRules } from "../orchestration/default-rules";
export const AGY_EXECUTION_BLOCKED = "Antigravity execution is blocked: the CLI has no verified pre-task policy barrier. No process or task was started. Choose another engine until a safe transport is available.";
export interface AgyConfig {
  extraTools?: TabMcpTool[];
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
  /** A worker's app_wait, from its run under way. */
  workerWait?: (args: Record<string, unknown>, ask?: boolean, tool?: "app_progress") => Promise<unknown>;
  /** The orchestration rules its workers' own instructions come from, read as each worker starts (M7-O04); absent: core's defaults. */
  rules?: () => OrchestrationRules;
  /** The bot tools (core/bot-tools.ts: the Note and the other app-state tools), answered by this bot; its workers inherit it. */
  browser?: BotToolRunner;
  /** The coordinator's app_routines (bot.ts `routinesTool`): its result, or a thrown error. Workers never get it. */
  routines?: (args: Record<string, unknown>) => unknown;
  /** The app's language now, for words this engine shows the user; absent: English. Its workers inherit it. */
  language?: () => string;
  processStarted?: (pid: number) => void;
  /** Whether the report of worker `taskId` may go out in a turn of its own now. */
  canStartReport?: (taskId: string) => boolean;
  /**
   * Graphic mode for a turn this head starts itself (a worker's report, which never passes the bot's `Delivery.compose`):
   * the graphic reply rule as a note while the bot's graphic mode is on and this head can render HTML, null while off.
   * Read as that turn goes out; absent: off. The bot hands the text in (core/agent does not import prompt-arch).
   */
  graphicRule?: () => string | null;
  /** `CodexConfig.dueNote`. */
  dueNote?: () => string | null;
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
   * The worker cache window for a worker's model (settings.json `workerCacheWindow`, contract/worker-cache-window.ts), in ms,
   * read as each worker starts; null: no limit (the user's "none"). Absent: no window. Its workers inherit it.
   */
  cacheWindowMs?: (engine: "agy" | "codex", model: string | null) => number | null;
  /** A worker's run_command soft wait (agy-mcp.ts `agyCommandWaitMs`), set as it starts; absent: the plain 120 s. */
  commandWaitMs?: number;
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
}
