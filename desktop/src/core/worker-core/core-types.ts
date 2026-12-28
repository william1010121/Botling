// What a `WorkerCore` is given and what its app tools take and answer (core.ts re-exports all of it).
import type { HeadItem } from "../agent/codex";
import type { Engine } from "../heads";
import type { WorkerChoice } from "../../contract/worker-default-model";
import type { HandoffArgs, WorkerAdapter } from "./adapter";
import type { WorkerAdapterKind } from "./events";
import type { WorkerLedgerRecord, WorkerStore } from "./ledger";
import type { LegacySources } from "./migrate";
import type { AckPolicy, ReportRef, WorkerNote, WorkerReport } from "./report";
import type { WorkerWaits } from "./wait";
import type { StartedBy } from "./started-by";
import type { WorkerCore } from "./core";

/** The most UTF-16 units one brief or follow-up message may have. */
export const MAX_WORDS = 64_000;

/** The coordinator end of report delivery (Claude: an app message; Antigravity: a queued report prompt; Codex: a turn with the tool output). */
export interface CoordinatorPort {
  /** Claude: "none"; Codex, Antigravity: "checkpoint". */
  readonly ack: AckPolicy;
  /**
   * Hand the report to the coordinator now ("taken") or queue it ("queued": the port later calls beginReport and
   * finishReport around the turn that shows it). "busy": not now; the core tries again at redeliver().
   */
  deliver(report: WorkerReport, text: string): "taken" | "queued" | "busy";
}

/** Where the core's items go: the bot's one worker entry (`Bot.onWorkerOutput`), through the facade that made the core. */
export interface WorkerSink { item(item: HeadItem): void }

/**
 * How a facade makes its core. A bot injects one per member that keeps the member's ledger (<member store>/
 * worker-ledger.json, importing `legacy` once) and projects every transition; without one (tests, tools) the facade
 * keeps the store it was given.
 */
export type WorkerCoreFactory = (options: WorkerCoreOptions, legacy: LegacySources) => WorkerCore;

export interface WorkerCoreOptions {
  /** Whether the current coordinator turn must await plugin admission for its worker tools. */
  pluginTurn?(): boolean;
  store: WorkerStore;
  port: CoordinatorPort;
  /** Reports with an individual return route must keep a turn of their own. */
  canBatchReport?(report: ReportRef): boolean;
  appReportsUnresolved?(reports: readonly ReportRef[]): void;
  sink: WorkerSink;
  /** The first is the member's own kind (`workerHostKind`); a Codex member adds the component editor. */
  adapters: WorkerAdapter[];
  /** IDs returned by this bot's last successful discovery of the destination engine. */
  advertisedModel?: (engine: Engine, id: string) => boolean;
  workerRoute?: () => { engine: Engine; model: string | null; effort?: string | null } | undefined;
  /**
   * The Report writer setting (a bot: settings.json `reportWriter`, else DEFAULT_REPORT_WRITER): what a handoff in the
   * REPORT_WRITER_GROUP runs on. Absent: such a handoff is like any other.
   */
  reportWriter?: () => { engine: Engine; model: string | null; effort?: string | null } | undefined;
  /** Destination preferences used when the route inherits its model or an awake Codex adapter needs fresh defaults. */
  alternateWorkerDefaults?: (engine: Engine) => { model: string | null; effort: string | null; headModel?: string | null };
  /** This bot's worker model and effort on `engine` when a handoff names neither (its ⚙ choice, else its head's). Absent: no receipt. */
  workerPreset?: (engine: Engine) => WorkerChoice;
  /** M7-O04 (F6): called around every app_handoff with the handoff itself as `run`; it may refuse (throw) or change `args`. Absent: `run`. */
  admit?(kind: WorkerAdapterKind, args: HandoffArgs, run: (startedBy?: StartedBy) => Promise<HandoffResult>): Promise<HandoffResult>;
  /** M7-O05 (item 5): called with every app_send_message once the worker is found. Undefined: not gated, the message goes on as the coordinator's own. Else the
   *  message was sent (a plugin's turn: only that plugin's own worker, through the plugin book) and this is its answer; it throws when the plugin's turn may not. */
  gateMessage?(taskId: string, words: string, receiving?: (run: number) => boolean): Promise<{ run: number; how: string } | undefined>;
  /** The coordinator's conversation now (a new worker's ownerSessionId, a run's execution.ownerSessionId). */
  ownerSessionId(): string;
  /** A worker took a follow-up from the coordinator (not the user's own, nor a plugin's). */
  messaged?(taskId: string): void;
  /** Workers at work at once (absent: no limit). More wait for a slot, listed at work with a line saying so. */
  maxRunning?(): number;
  log(line: string): void;
  /**
   * Only the current conversation's workers are listed and take commands (Codex, Antigravity); default: all of the member's.
   * A worker that waits (app_wait) is the member's from then on: the conversation may be replaced before its job ends.
   */
  sessionScoped?: boolean;
  /** Ids the restart journal lists: found running at load, they were interrupted by a restart, not a crash. */
  restarted?(): ReadonlySet<string>;
  /** Why it closes: the app quits (default) or restarts (runs under way keep their adapter's `restartData`). */
  closeReason?(): "quit" | "restart";
  /** Emit `managedPending` items when whether anything is hosted changes (Codex and Antigravity heads use it to stay awake). */
  pendingSignal?: boolean;
  now?(): number;
  newId?(): string;
  /** A process's start time (identity), for `process` events that carry none (default: process/kill-tree). */
  processStartTime?(pid: number): string | null;
  /**
   * A record's projected state changed (status, report, cleanup, end, owner): the bot's projections (subagents.json,
   * the chip, agents.json, the step) follow it. A copy; called after the ledger is written.
   */
  projected?(record: WorkerLedgerRecord): void;
  /**
   * A note from one of its workers' runs under way (app_notify_owner) for the coordinator that owns it: shown in its
   * chat and woken with `text` (the <app_worker_note> message). False: it cannot take it now. Absent: notes go nowhere.
   */
  note?(note: WorkerNote, text: string): boolean;
  /** Where a worker's app_wait is kept (the bot's wait routines). Absent: a worker cannot hand a wait to the app. */
  waits?: WorkerWaits;
  /** False: no still-running notes (a satellite's own core: the origin's record of the run keeps that clock). Default: on. */
  watchRuns?: boolean;
  /** Per model (null: not known), ms an idle worker keeps a warm cache (settings.json `workerCacheWindow`); app_send_message past it is refused. Null: no limit; absent: no check. */
  cacheWindowMs?(engine: Engine, model: string | null): number | null;
}

/**
 * What a new worker runs with, and whether that is the bot's default (`WorkerCore.choiceReceipt`). Off the default it names
 * the default it left and says why it matters (`defaultNote`); off the user's default worker's engine it also names that
 * engine (`engine`, `default.engine`) and the chosen engine's own default (`engineDefault`).
 */
export type ChoiceReceipt = WorkerChoice & {
  engine?: Engine; usesDefault: boolean; default?: WorkerChoice & { engine?: Engine }; engineDefault?: WorkerChoice; defaultNote?: string;
};
// host: R13 receiptHost; continued: the recent report writer (REPORT_WRITER_KEEP_MS and its cache window) took the job as its next run (same task_id).
export interface HandoffResult extends Partial<ChoiceReceipt> { accepted: true; task_id: string; run: number; host?: string; continued?: true }
export interface MessageArgs { task_id?: unknown; run?: unknown; message?: unknown }
export interface MessageResult { task_id: string; run: number; status: "steered" | "accepted"; /** The last run's report, not given before this one started. */ unread_report?: string }
export interface CheckpointArgs { task_id?: unknown; run?: unknown; outcome?: unknown; evidence?: unknown; dependency_task_id?: unknown }
export interface CheckpointResult { task_id: string; run: number; outcome: string; evidence: string; dependency_task_id?: string }
export interface NotifyResult { task_id: string; run: number; kind: WorkerNote["kind"]; delivered: true; to: "owner" }
export interface ReconcileArgs { task_id?: unknown; run?: unknown; action?: unknown }
export interface ReconcileResult { task_id: string; run: number; action: "acknowledge" | "retry"; taskReplayed: false }
