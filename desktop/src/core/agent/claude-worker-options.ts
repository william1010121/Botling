// What Claude's app-managed workers are made with (claude-workers.ts): the worker's process as the adapter sees it, and the
// options of `ClaudeWorkers`. Moved out of claude-workers.ts unchanged; every name still comes from there too.
import type { ReportRef, WorkerCore, WorkerCoreFactory } from "../worker-core";
import type { TabMcpTool } from "../app-tools/tab-tools";
import type { BotToolRunner } from "../bot-tools";
import type { TerminateResult } from "../process/tree";
import type { OrchestrationRules } from "../orchestration/default-rules";
import type { AppToolSpec, HeadConfig } from "./head";

/** What the adapter needs of a worker's process (ClaudeHead; a fake in tests). */
export interface ClaudeWorkerHead {
  readonly pid: number;
  readonly running: boolean;
  start(): void;
  send(text: string, uuid: string): void;
  /** Moves a running foreground command to the background (ClaudeHead `background`). */
  background?(toolUseId: string): void;
  answer(requestId: string, allow: boolean, input: Record<string, unknown>, message?: string): void;
  /** Replaces the permission rules the app gave it (ClaudeHead `allow`). */
  allow?(rules: string[]): void;
  finish(): void;
  terminate(graceMs?: number): Promise<TerminateResult>;
  /** Whether its process tree is gone, checked now (absent or undefined: only terminate's answer tells). */
  gone?(): boolean | undefined;
}

export interface ClaudeWorkersOptions {
  reportBatch?(core: WorkerCore, report: ReportRef, text: string): boolean;
  tabTools?(): TabMcpTool[];
  /** The app tools these workers get (`appMcp`); absent: `CLAUDE_WORKER_TOOLS`. A satellite's workers get fewer (R10, peer/workers.ts). */
  workerTools?(): AppToolSpec[];
  /** claude-workers.json: imported once into the member's ledger; the journal itself when no core is injected. */
  file: string;
  /** The member's core (Bot: its worker ledger and projections). Absent: a core of its own over `file`. */
  core?: WorkerCoreFactory;
  /** The coordinator's session now (a run's `execution.ownerSessionId`). */
  ownerSessionId(): string;
  /** The coordinator head's config now: command, environment, permissions. Null: it cannot start one. */
  base(): HeadConfig | null;
  /** The folder workers run in (the host's working folder). */
  cwd(): string;
  /** The orchestration rules the workers' own instructions come from, read as each run starts (M7-O04); absent: core's defaults. */
  rules?(): OrchestrationRules | undefined;
  /** The app's component-shot command (BOTLING_SHOT_COMMAND); a worker a plugin started, with Bash, is told it in one line. Absent or null: no line. */
  shotCommand?(): string | null;
  /** Coordinator bot's name (rendered in `<bot>` for v2 Claude workers). */
  coordinatorName?(): string;
  /** The user's instructions for this machine (machine-prompts.ts), read as each worker process starts; absent: none. */
  machinePrompt?(): string;
  /** The bot's subagent model (null: the coordinator's model). */
  subagentModel(): string | null;
  /** The bot's subagent effort (null: the coordinator's effort). */
  subagentEffort?(): string | null;
  /** Plugin folders whose agents/ count as definitions. */
  pluginDirs?(): string[];
  processStarted?(pid: number): void;
  /** How long a worker's process stays after a result for a quick follow-up (default CLAUDE_WORKER_KEEP_ALIVE_MS, 50 minutes). */
  keepAliveMs?: number;
  /**
   * The worker cache window for a worker's Claude model (settings.json `workerCacheWindow`), in ms: when set, its process
   * stays that long after a result instead of `keepAliveMs`; null (no limit set for the model): `keepAliveMs`.
   */
  keepAliveFor?(model: string | null): number | null;
  /** The window of the late path (a background command's end past it goes to the owner); null: off. Left out: `keepAliveFor`. */
  lateWindowFor?(model: string | null): number | null;
  /** How long a result waits for a queued follow-up's own turn to start (default 1.5 s). */
  settleMs?: number;
  /** How many workers may be at work in their own processes at once (settings.json `claudeWorkerLimit`); more wait for a slot. */
  maxRunning?(): number;
  /** Folders every worker here may also use (`--add-dir`; settings.json `workerExtraDirs`), so a `cd` into a worktree outside the project sticks. Only folders that exist are added. */
  extraDirs?(): readonly string[];
  /** The site tools folder these workers may not write (site-tools-guard.ts); none for Maintainer's. */
  siteToolsFolder?(): string | null | undefined;
  /** The bot tools (core/bot-tools.ts: the Note and the other app-state tools), answered by this bot; absent: they answer that they are not available. */
  browser?: BotToolRunner;
  home?: string;
  /** The core's log lines (a run's verdict, a failed delivery). */
  log?(line: string): void;
}
