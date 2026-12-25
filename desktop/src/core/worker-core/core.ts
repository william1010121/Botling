// The one worker state machine (shared-core spec 3.3). A WorkerCore holds a bot member's workers: it starts runs on
// its adapters, digests each run through a RunPipeline, classifies the end once (classifyRun), writes every state
// transition to its WorkerStore, and hands reports to the coordinator through a CoordinatorPort by the port's
// AckPolicy. It is the member's WorkerHost; the app tools (handoff, send, checkpoint, reconcile, cancel) have one
// implementation here for every coordinator.
//
//   new ──handoff──▶ running ──end──▶ done / failed / stopped (report pending)
//                       │ ──stopWorker / cancel──▶ stopped (no report)
//                       │ ──close (quit)──▶ interrupted (recovery required)
//   (loaded running) ──▶ interrupted (restart | crash, recovery required)
//   ended ──sendToWorker (recovered, cleanup not failed)──▶ running (next run)
//
// Reports: pending ──owner──▶ routed │ ──port "taken"──▶ delivered (policy none: acknowledged)
//          pending ──beginReport──▶ dispatching ──finishReport(ok)──▶ pending (2nd attempt) / unresolved (after 2)
//          dispatching ──finishReport(not ok) or restart──▶ dispatching (uncertain: app_reconcile_report decides)
//          delivered / dispatching in its turn ──checkpoint or same-task follow-up──▶ acknowledged
import { randomUUID } from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { fromPromise } from "../effect/from-promise";
import type { HeadItem, WorkerDependency } from "../agent/codex";
import { movedTaskError, type WorkerHost, type WorkerInfo, type WorkerOwner, type WorkerOwnerResult, type WorkerSendResult } from "../agent/workers";
import type { Engine } from "../heads";
import { defaultWorkerRoute, leftDefaultNote, workerDefaultFor, workerPick, type EngineChoice, type WorkerChoice } from "../../contract/worker-default-model";
import { CHECKPOINT_OUTCOMES, checkpointRefusal, MAX_EVIDENCE } from "./checkpoint-text";
import { receiptHost, refuseHostHandoff, ROUTE_MODEL_EFFORT, routeHost, type HandoffArgs, type HandoffRequest, type RecoverResult, type WorkerAdapter } from "./adapter";
import { classifyRun, ENGINE_NAMES, INTERRUPTED_REPORT } from "./classify";
import type { WorkerAdapterKind, WorkerEvent } from "./events";
import type { WorkerLedgerRecord, WorkerStore } from "./ledger";
import { noReport, whenDone as then, WorkerLives, type Live } from "./lives";
import { WorkerOperations, type Maybe } from "./operations";
import type { LegacySources } from "./migrate";
import { parseWorkerNote, stillRunningMessage, wireStatus, workerNoteText, type AckPolicy, type ReportRef, type WorkerNote, type WorkerReport, REPORT_LIMIT } from "./report";
import { reportOwed, workerState, type WorkerStatus } from "./status";
import { parseWaitArgs, WAIT_REGISTERED, type WorkerWaits } from "./wait";
import { readStartedBy, shownName, startedByLine, type StartedBy } from "./started-by";
import { REPORT_WRITER_GROUP, REPORT_WRITER_KEEP_MS } from "../../contract/research-tickets";
import { ranModel, refuseColdCache, type RanModelSources } from "./cache-window";
import { WAIT_WAKE_LEAD } from "../prompt-arch/notes";
import { knownWriterModel } from "./writer-model";
import { effortForModel } from "../../contract/efforts";
import { capabilitiesOf } from "../agent/capabilities";

// Allow Antigravity's 1.5 s graceful stop and 2 s forced stop, plus time to verify the process group.
const QUIT_CLEANUP_WAIT_MS = 6_000;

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
  /** Per model, ms an idle worker keeps a warm cache (settings.json `workerCacheWindow`); app_send_message past it is refused. Null/absent: no limit. */
  cacheWindowMs?(engine: Engine, model: string): number | null;
}

/**
 * What a new worker runs with, and whether that is the bot's default (`WorkerCore.choiceReceipt`). Off the default it names
 * the default it left and says why it matters (`defaultNote`); off the user's default worker's engine it also names that
 * engine (`engine`, `default.engine`) and the chosen engine's own default (`engineDefault`).
 */
export type ChoiceReceipt = WorkerChoice & {
  engine?: Engine; usesDefault: boolean; default?: WorkerChoice & { engine?: Engine }; engineDefault?: WorkerChoice; defaultNote?: string;
};
// host: R13 receiptHost; continued: the report writer used within the hour took the job as its next run (same task_id).
export interface HandoffResult extends Partial<ChoiceReceipt> { accepted: true; task_id: string; run: number; host?: string; continued?: true }
export interface MessageArgs { task_id?: unknown; run?: unknown; message?: unknown }
export interface MessageResult { task_id: string; run: number; status: "steered" | "accepted"; /** The last run's report, not given before this one started. */ unread_report?: string }
export interface CheckpointArgs { task_id?: unknown; run?: unknown; outcome?: unknown; evidence?: unknown; dependency_task_id?: unknown }
export interface CheckpointResult { task_id: string; run: number; outcome: string; evidence: string; dependency_task_id?: string }
export interface NotifyResult { task_id: string; run: number; kind: WorkerNote["kind"]; delivered: true; to: "owner" }
export interface ReconcileArgs { task_id?: unknown; run?: unknown; action?: unknown }
export interface ReconcileResult { task_id: string; run: number; action: "acknowledge" | "retry"; taskReplayed: false }

export { CLEANUP_FAILED_NOTE, UNRESOLVED_REPORT, workerRequestId } from "./lives";
export { CHECKPOINT_OUTCOMES };
const MAX_WORDS = 64_000;

/**
 * A ledger record read after the app went away (its core's start, or the bot's start before a head's core is up): one at
 * work is interrupted (never replayed) and one that was cleaning up needs its processes checked before a follow-up.
 * True: it changed (save it).
 */
export function settleAtLoad(record: WorkerLedgerRecord, by: "restart" | "crash", now: number): boolean {
  if (record.status === "running") {
    Object.assign(record, { status: "interrupted", interruptedBy: by, recovery: "required",
      // A waiting run cut by the app going away was last known active when it started, not at this load (unknown: cold).
      endedAt: record.wait ? record.runStartedAt ?? 0 : now, report: { ...noReport(), text: withWake(record, INTERRUPTED_REPORT[by]), status: "interrupted" } });
    delete record.cleanup;
    return true;
  }
  if (record.cleanup !== "pending") return false;
  delete record.cleanup;
  record.recovery = "required";
  return true;
}

/** A woken run cut short keeps what the check said in the report it leaves. */
const withWake = (r: WorkerLedgerRecord, text: string) => (typeof r.engineData.waitWake === "string" ? `${text}\n\n${r.engineData.waitWake}`.slice(0, REPORT_LIMIT) : text);

const firstText = (...values: unknown[]) => values.find((value): value is string => typeof value === "string" && !!value.trim());
/** The engine, model and effort a report writer runs on (`WorkerCore.reportWriterChoice`). */
type WriterChoice = { engine: Engine; model: string | null; effort: string | null };
/** A handoff to the project's report writer (app_handoff's `group`, research tickets). */
export const isReportWriter = (args: { group?: unknown }) => firstText(args.group)?.trim() === REPORT_WRITER_GROUP;

export class WorkerCore implements WorkerHost {
  readonly workerHostKind: WorkerAdapterKind;
  readonly steersRunning: boolean;
  private records = new Map<string, WorkerLedgerRecord>();
  /** The receipt each worker this process handed off got (`receiptOf`); a forgotten record takes its receipt along. */
  private readonly receipts = new WeakMap<WorkerLedgerRecord, Partial<ChoiceReceipt>>();
  /** The run life-cycle half (lives.ts): it owns `lives`, `queued` and `activeReports`; these are read-only views of them. */
  private runs: WorkerLives;
  private get lives() { return this.runs.lives; }
  private get queued() { return this.runs.queued; }
  private get activeReports() { return this.runs.activeReports; }
  private closingBy?: "quit" | "restart";
  private cleanupWaitExpired = false;
  private get closed() { return this.closingBy !== undefined; }
  private closing?: Promise<void>;
  private lastPending: boolean | null = null;
  /** What each record last showed its projections (`projected`). */
  private shown = new Map<string, string>();
  private readonly ops = new WorkerOperations();

  constructor(private options: WorkerCoreOptions) {
    const first = options.adapters[0];
    if (!first) throw new Error("A worker core needs at least one adapter.");
    this.workerHostKind = first.kind;
    this.steersRunning = first.steersRunning;
    this.runs = new WorkerLives({
      options, records: this.records, closingBy: () => this.closingBy, limit: () => this.limit, busy: () => this.busy, save: () => this.save(), signal: () => this.signal(), now: () => this.now(),
      cleanupWaitExpired: () => this.cleanupWaitExpired,
      emit: (item) => this.emit(item), adapterOf: (r) => this.adapterOf(r), visible: (r) => this.visible(r),
      stillRunning: (r, live) => this.stillRunning(r, live),
      operations: this.ops,
    });
    const restarted = options.restarted?.() ?? new Set<string>();
    let changed = false;
    for (const record of options.store.load()) {
      if (settleAtLoad(record, restarted.has(record.id) ? "restart" : "crash", this.now())) changed = true;
      this.records.set(record.id, record);
    }
    if (changed) this.save();
  }

  private now() { return this.options.now?.() ?? Effect.runSync(Clock.currentTimeMillis); }
  private save() {
    this.options.store.save([...this.records.values()]);
    this.signal();
    this.project(false);
  }

  /** Every record whose projected state changed since it was last shown (`all`: every record) goes to `projected`. */
  private project(all: boolean) {
    const projected = this.options.projected;
    if (!projected) return;
    for (const r of this.records.values()) {
      const key = JSON.stringify([r.run, r.status, r.report.state, r.report.status, r.report.text, r.cleanup ?? null, r.endedAt, r.owner?.botId ?? null, r.wait?.routine ?? null]);
      if (!all && this.shown.get(r.id) === key) continue;
      this.shown.set(r.id, key);
      try { projected(structuredClone(r)); } catch (error) { this.options.log(`worker ${r.id}: projection failed: ${(error as Error).message}`); }
    }
  }

  /** Every record to `projected` once (the bot's projections at start, after an import or a restart). */
  projectAll(): void { this.project(true); }
  private emit(item: HeadItem) { this.options.sink.item(item); }
  private adapterOf(r: Pick<WorkerLedgerRecord, "adapter">) { return this.options.adapters.find((a) => a.kind === r.adapter); }
  private visible(r: WorkerLedgerRecord | undefined): r is WorkerLedgerRecord {
    return !!r && (!this.options.sessionScoped || r.ownerSessionId === this.options.ownerSessionId() || !!r.wait || !!r.engineData.outlivedWait);
  }
  private find(id: unknown): WorkerLedgerRecord | undefined {
    const r = typeof id === "string" ? this.records.get(id) : undefined;
    return this.visible(r) ? r : undefined;
  }

  /** How many may be at work at once now. */
  private get limit(): number {
    const wanted = this.options.maxRunning?.();
    return wanted === undefined || !Number.isFinite(wanted) || wanted < 1 ? Infinity : Math.floor(wanted);
  }
  /** Workers at work now (one waiting for a slot is not, nor is one the limit does not apply to: `WorkerAdapter.slotFree`). */
  private get busy(): number {
    return [...this.records.values()].filter((r) => r.status === "running" && !this.lives.get(r.id)?.waiting && !this.adapterOf(r)?.slotFree?.(r)).length;
  }

  private signal() {
    if (!this.options.pendingSignal) return;
    const pending = this.hostedLive.length > 0;
    if (pending === this.lastPending) return;
    this.lastPending = pending;
    this.emit({ kind: "managedPending", pending });
  }

  private static readonly BUSY: WorkerSendResult = { ok: false, busy: true, reason: "This worker is starting or stopping; try again in a moment." };

  // ------------------------------------------------------------------------------------------
  // WorkerHost

  listWorkers(): WorkerInfo[] {
    return [...this.records.values()].filter((r) => this.visible(r)).map((r) => ({
      id: r.id, engine: r.engine, name: shownName(r), run: r.run, state: workerState(r), conversationId: r.conversationId,
      ...(this.lives.get(r.id)?.waiting ? { queued: true } : {}),
      processes: r.processes.map((p) => ({ ...p })), owner: r.owner ? { ...r.owner } : null,
    }));
  }

  /** One worker's record (a copy), whatever conversation started it. */
  get(id: string): WorkerLedgerRecord | undefined {
    const r = this.records.get(id);
    return r ? structuredClone(r) : undefined;
  }

  runningIds(): string[] { return this.runs.running; }

  /** Every record (copies), oldest first: for a facade's own views. */
  all(): WorkerLedgerRecord[] { return [...this.records.values()].map((r) => structuredClone(r)); }

  /** `from`: who is speaking, as the worker's own view shows it ("owner" for the host path, "coordinator" for app_send_message; the view names both by the owner bot). */
  /** `supersedes`: the follow-up stands for a report the coordinator was not shown yet (Codex's own `app_send_message`). */
  sendToWorker(id: string, words: string, from = "owner", via?: StartedBy, supersedes = false): Maybe<WorkerSendResult> {
    return then(this.deliverMessage(id, words, from, via, supersedes), (result) => {
      if (result.ok && from === "coordinator") this.options.messaged?.(this.find(id)?.id ?? id);
      return result;
    });
  }

  private deliverMessage(id: string, words: string, from: string, via?: StartedBy, supersedes = false): Maybe<WorkerSendResult> {
    const r = this.find(id);
    if (!r || this.closed) return { ok: false, reason: "No such worker." };
    if (typeof words !== "string" || !words.trim() || words.length > MAX_WORDS) return { ok: false, reason: `Message required (maximum ${MAX_WORDS} characters).` };
    // A plugin's message says who sent it (after the size check: the largest legal message stays legal).
    const by = via ? readStartedBy(via) : null;
    if (via && !by) return { ok: false, reason: "A message's sender must be a plugin name and a hash." };
    if (by) words = `${startedByLine(by)}\n\n${words}`;
    const adapter = this.adapterOf(r);
    if (!adapter) return { ok: false, reason: "This worker's engine is not available here." };
    if (this.ops.busy(r.id)) return WorkerCore.BUSY;
    if (r.status === "running") return this.ops.exclusive<WorkerSendResult>(r.id, () => {
      const live = this.lives.get(r.id);
      if (live?.waiting) {
        // Still waiting for a slot: the words join the run it will start with.
        live.waiting.words = `${live.waiting.words}\n\n${words}`;
        return { ok: true, how: "steered", run: r.run };
      }
      if (!adapter.steersRunning || !adapter.steer) return { ok: false, busy: true, reason: `This ${ENGINE_NAMES[r.engine]} worker is at work and takes no messages until it reports.` };
      let steered = false;
      if (live && !live.starting && !live.done) {
        try { steered = adapter.steer(r, words); } catch (error) { this.options.log(`worker ${r.id}: steer failed: ${(error as Error).message}`); }
      }
      if (steered) {
        // The worker's own view shows the line, once, for every engine (adapters never do).
        if (live) this.onEvent(r.id, live, { type: "userText", text: words, from });
      }
      return steered ? { ok: true, how: "steered", run: r.run } : { ok: false, busy: true, reason: "This worker is starting or stopping; try again in a moment." };
    }, () => WorkerCore.BUSY);
    if (r.cleanup === "pending") return { ok: false, busy: true, reason: "This worker is still cleaning up after its run; try again in a moment." };
    // The app's wake after a wait obeys the cache window as the coordinator's messages do: cold, its owner starts a fresh worker.
    if (words.startsWith(WAIT_WAKE_LEAD)) {
      try { refuseColdCache(r, this.now(), this.options.cacheWindowMs, this.ranModelSources(r)); }
      catch (error) { return { ok: false, cold: true, reason: (error as Error).message }; }
    }
    const run = r.run;
    const owner = r.owner;
    return this.ops.exclusive(r.id, () => {
      return then(this.recover(r, adapter), (blocker) => {
        if (blocker) return { ok: false, reason: blocker };
        if (this.closed || this.find(r.id) !== r || r.run !== run || r.owner !== owner || r.status === "running") return WorkerCore.BUSY;
        if (from === "coordinator" && !supersedes) this.requirePriorReport(r);
        return then(this.launch(r, words, false, false), (error): WorkerSendResult => (error ? { ok: false, reason: error } : { ok: true, how: "newRun", run: r.run }));
      });
    }, () => WorkerCore.BUSY);
  }

  /**
   * After an explicit restart: the interrupted run goes on as the same run (its task id and run stay what the
   * coordinator was told), once its old processes are gone. Nothing is replayed: `words` say how to continue.
   */
  resumeRun(id: string, words: string, beforeLaunch?: () => void): Maybe<WorkerSendResult> {
    const r = this.find(id);
    if (!r || this.closed) return { ok: false, reason: "No such worker." };
    if (r.status !== "interrupted" || r.interruptedBy !== "restart") return { ok: false, reason: "Only a run interrupted by a restart resumes as the same run." };
    if (typeof words !== "string" || !words.trim() || words.length > MAX_WORDS) return { ok: false, reason: `Message required (maximum ${MAX_WORDS} characters).` };
    const adapter = this.adapterOf(r);
    if (!adapter) return { ok: false, reason: "This worker's engine is not available here." };
    const run = r.run;
    const owner = r.owner;
    return this.ops.exclusive(r.id, () => then(this.recover(r, adapter), (blocker) => {
      if (blocker) return { ok: false, reason: blocker };
      if (this.closed || this.find(r.id) !== r || r.run !== run || r.owner !== owner || r.status !== "interrupted") return WorkerCore.BUSY;
      beforeLaunch?.();
      return then(this.launch(r, words, false, true), (error): WorkerSendResult => (error ? { ok: false, reason: error } : { ok: true, how: "newRun", run: r.run }));
    }), () => WorkerCore.BUSY);
  }

  /** R12: an interrupted run whose adapter `reattaches` (a satellite's) takes its events again as the same run (nothing started twice). */
  reattach(id: string): Maybe<WorkerSendResult> {
    const r = this.records.get(id);
    const adapter = r && this.adapterOf(r);
    if (!r || this.closed || !adapter?.reattaches || r.status !== "interrupted" || r.run < 1) return { ok: false, reason: "No interrupted run to take up again." };
    const run = r.run;
    return this.ops.exclusive(r.id, () => then(this.recover(r, adapter), (blocker) => {
      if (blocker) return { ok: false, reason: blocker };
      if (this.closed || this.records.get(r.id) !== r || r.run !== run || r.status !== "interrupted") return WorkerCore.BUSY;
      const words = "(the app restarted; this run goes on where it is)";
      return then(this.launch(r, words, false, true), (error): WorkerSendResult => (error ? { ok: false, reason: error } : { ok: true, how: "newRun", run: r.run }));
    }), () => WorkerCore.BUSY);
  }

  /** Clears an interruption or a failed cleanup once the adapter confirms its old processes are gone; else the reason it is blocked. */
  private recover(r: WorkerLedgerRecord, adapter: WorkerAdapter): Maybe<string | null> {
    if (r.recovery !== "required" && r.cleanup !== "failed") return null;
    const run = r.run;
    const failed = (error: unknown) => error instanceof Error && error.message ? error.message : "Worker recovery failed.";
    let checked: Maybe<RecoverResult>;
    try { checked = adapter.recover(r); } catch (error) { return failed(error); }
    const settle = (result: RecoverResult): string | null => {
      if (this.closed || this.records.get(r.id) !== r || r.run !== run) return "Worker recovery is no longer current.";
      if (result?.state !== "clean") return result?.state === "blocked" && result.reason ? result.reason : "Worker recovery failed.";
      delete r.recovery;
      delete r.cleanup;
      this.save();
      return null;
    };
    return checked instanceof Promise
      ? Effect.runPromise(Effect.match(fromPromise(() => checked), {
        onSuccess: settle,
        onFailure: failed,
      }))
      : settle(checked);
  }

  /**
   * Stops the run under way now (after the operation under way, if any). False when it is not at work by then, or the
   * run it was asked for has been followed by another meanwhile (that one is not this stop's). `waitNote`: end a wait
   * only (never a run), with these words in front of the report it held.
   */
  stopWorker(id: string, waitNote?: string): Promise<boolean> {
    const r = this.find(id);
    if (!r || this.closed) return Promise.resolve(false);
    const run = r.run;
    return Promise.resolve(this.ops.exclusive(r.id, () => {
      if (this.closed || this.records.get(r.id) !== r || r.run !== run) return false;
      // A waiting worker is not at work: stopping it ends the wait and hands its owner what it said.
      if (r.status !== "running") return r.wait ? this.releaseWait(r.id, r.wait.routine, waitNote ?? `The user stopped the wait "${r.wait.label}"; the job itself may still be running.`, waitNote === undefined) : false;
      if (waitNote !== undefined) return false;
      return then(this.stop(r), () => true);
    }, "wait"));
  }

  // ------------------------------------------------------------------------------------------
  // Waits (app_wait)

  /**
   * app_wait from worker `id`'s run under way: the check is saved as a wait routine and the run's end holds its report.
   * `ask`: the engine did not ask the user about this call itself, so a card is shown first, as for the worker's own
   * commands (the app runs the check outside the engine's sandbox).
   */
  async registerWait(id: string, args: Record<string, unknown>, options: { ask?: boolean } = {}): Promise<{ waiting: true; label: string; until: string; message: string }> {
    const r = this.records.get(id);
    const live = this.lives.get(id);
    const waits = this.options.waits;
    if (!r || r.status !== "running" || !live || live.done) throw new Error("This worker's run is not under way. Nothing is waiting.");
    if (!waits || r.startedBy) throw new Error("app_wait is not available to this worker: wait for the job inside your run.");
    const request = parseWaitArgs(args, this.now());
    const model = ranModel(r, this.ranModelSources(r));
    const window = model ? this.options.cacheWindowMs?.(r.engine, model) : null;
    if (window && window > 0 && !request.handover && request.until - this.now() > window)
      throw new Error(`handover is required: max_minutes goes past your ${Math.round(window / 60_000)}-minute cache window, so a fresh worker may be the one to collect the result. Give a file path or one line saying what to collect and where. Nothing is waiting.`);
    const run = r.run;
    if (options.ask && !(await this.askCard(r, live, "Wait check", `${request.label}\n${request.command}`, { command: request.command })))
      throw new Error("The user did not approve the check command. Nothing is waiting.");
    if (this.closed || this.records.get(id) !== r || r.run !== run || r.status !== "running" || live.done) throw new Error("This worker's run is not under way. Nothing is waiting.");
    const routine = waits.create({ id, run }, request);
    if (r.wait) waits.cancel(r.wait.routine);
    r.wait = { routine, label: request.label, until: request.until, run, ...(request.handover ? { handover: request.handover } : {}) };
    this.save();
    return { waiting: true, label: request.label, until: new Date(request.until).toISOString(), message: WAIT_REGISTERED };
  }

  /** An approval card of the app's own for worker `r`; false when denied or the run ended first. */
  private askCard(r: WorkerLedgerRecord, live: Live, tool: string, summary: string, input: Record<string, unknown>): Promise<boolean> {
    const nativeId = `app-${randomUUID()}`;
    return new Promise((resolve) => {
      (live.asked ??= new Map()).set(nativeId, resolve);
      this.runs.onEvent(r.id, live, { type: "permission", nativeId, tool, summary, input, noAlways: true });
    });
  }

  /**
   * Ends a wait with no resume: its owner gets the report the worker had left, with `note` in front (a note that is a
   * whole "(App: …)" message goes as it is). A report being handed over is not rewritten: false, unless the user
   * stopped the wait (`byUser`), which only ends the wait then.
   */
  releaseWait(id: string, routine: string, note: string, byUser = false): boolean {
    const r = this.records.get(id);
    if (!r || this.closed || r.wait?.routine !== routine || r.status === "running") return false;
    const handingOver = r.report.state === "dispatching";
    if (handingOver && !byUser) return false;
    // The routine goes with it (already claimed or cancelled: nothing to do).
    this.options.waits?.cancel(routine);
    // Its report is still owed to the bot, whichever conversation asks for it (`visible`).
    r.engineData.outlivedWait = true;
    delete r.wait;
    if (!handingOver) {
      const old = r.report.text ?? "";
      const text = note.startsWith("(") ? `${note}\n\nThe report it left:\n${old}` : `(${note})\n${old}`;
      r.report = { state: "pending", text: text.slice(0, REPORT_LIMIT), status: r.report.status ?? "done", attempts: 0 };
    }
    this.save();
    this.deliver(r);
    return true;
  }

  /** Cancel a privately owned worker and confirm cleanup, including after an interrupted shutdown. */
  async cancelManaged(id: string): Promise<boolean> {
    const record = this.find(id);
    if (!record) return true;
    const run = record.run;
    await this.stopWorker(id);
    return this.ops.exclusive(id, async () => {
      const adapter = this.adapterOf(record);
      if (!adapter || this.closed || this.records.get(id) !== record || record.run !== run || record.status === "running") return false;
      if (record.recovery === "required" || record.cleanup === "failed") return (await this.recover(record, adapter)) === null;
      return record.cleanup !== "pending";
    }, "wait");
  }

  setWorkerOwner(id: string, owner: WorkerOwner | null): WorkerOwnerResult {
    const r = this.find(id);
    if (!r || this.closed) return { ok: false, reason: "No such worker." };
    if (owner && (r.report.state === "dispatching" || this.activeReports.has(r.id) || this.runs.deliveringReport(r))) return { ok: false, reason: "Its report is being handed to its coordinator right now; try again in a moment." };
    if (owner) r.owner = { ...owner };
    else delete r.owner;
    // A report the coordinator has not settled goes to the owner instead.
    if (owner && r.status !== "running" && r.cleanup !== "pending" && (reportOwed(r.report.state) || r.report.state === "unresolved")) {
      r.report.state = "pending";
      this.queued.delete(r.id);
    }
    this.save();
    if (owner) this.deliver(r);
    return { ok: true };
  }

  /** An approval card's answer (`worker:<task>:<run>:<engine's request id>`). False: no such approval now. */
  answer(requestId: string, allow: boolean, input: Record<string, unknown>, message?: string): boolean {
    const match = /^worker:([^:]+):(\d+):(.+)$/.exec(requestId);
    if (!match || this.closed) return false;
    const r = this.records.get(match[1]!);
    const live = r ? this.lives.get(r.id) : undefined;
    const nativeId = match[3]!;
    if (!r || r.status !== "running" || r.run !== Number(match[2]) || !live || live.done || live.run !== r.run || !live.approvals.delete(nativeId)) return false;
    if (!allow) live.denied += 1;
    const asked = live.asked?.get(nativeId);
    if (asked) { live.asked!.delete(nativeId); asked(allow); return true; }
    try { this.adapterOf(r)?.answer(r, nativeId, allow, input, message); } catch (error) { this.options.log(`worker ${r.id}: answer failed: ${(error as Error).message}`); }
    return true;
  }

  /**
   * The app is quitting (or the bot is removed): every run under way is interrupted (not replayed; a later follow-up
   * resumes its conversation once its processes are confirmed gone). On quit, settle cleanup already in progress
   * before closing the adapters. Cleanup that exceeds the wait stays pending in the ledger for recovery.
   */
  async close(): Promise<void> {
    if (this.closed) return this.closing;
    const by = this.options.closeReason?.() ?? "quit";
    this.closingBy = by;
    this.runs.clearReportRetry();
    for (const r of this.records.values()) {
      if (r.status !== "running") continue;
      if (by === "restart") {
        try { Object.assign(r.engineData, this.adapterOf(r)?.restartData?.(r) ?? {}); } catch (error) { this.options.log(`worker ${r.id}: restart data: ${(error as Error).message}`); }
      }
      const live = this.lives.get(r.id);
      if (live) { live.done = true; live.waiting = undefined; this.runs.unwatch(live); live.pipeline.flush(); this.cancelApprovals(r, live); }
      const verdict = classifyRun({ end: null, reply: "", stoppedByApp: false, interruptedBy: by, requireReply: true, failedTools: 0 });
      Object.assign(r, { status: "interrupted", interruptedBy: by, recovery: "required", endedAt: this.now(), report: { ...noReport(), text: withWake(r, verdict.report), status: "interrupted" } });
      this.emit({ kind: "subagentEnded", id: r.id, status: wireStatus("interrupted"), summary: verdict.report });
    }
    this.save();
    this.closing = this.closeAdapters(by);
    await this.closing;
  }

  private async closeAdapters(by: "quit" | "restart"): Promise<void> {
    if (by === "quit") {
      const pending = [...this.records.values()].filter((r) => r.cleanup === "pending");
      if (pending.length > 0) {
        // Let a terminal event already on the stack register its cleanup before joining its gate.
        await Promise.resolve();
        await this.waitForQuitCleanup(pending);
      }
    }
    // Without a cleanup wait, Codex stop drains the adapter's interrupt on this same stack.
    await Effect.runPromise(Effect.forEach(
      this.options.adapters,
      (adapter) => Effect.exit(fromPromise(() => adapter.close())),
      { concurrency: "unbounded" },
    ));
  }

  private async waitForQuitCleanup(pending: readonly WorkerLedgerRecord[]): Promise<void> {
    const cleanup = Promise.all(pending.map((r) => this.ops.exclusive(r.id, () => undefined, "wait")));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        // A late reply must not overwrite the journal after shutdown has handed recovery to the next start.
        this.cleanupWaitExpired = true;
        resolve();
      }, QUIT_CLEANUP_WAIT_MS);
    });
    try {
      await Promise.race([cleanup, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // ------------------------------------------------------------------------------------------
  // App tools

  get inPluginTurn(): boolean { return this.options.pluginTurn?.() === true; }

  isAdvertisedModel(engine: Engine, id: string): boolean {
    if (this.inPluginTurn) return false;
    if (this.options.advertisedModel?.(engine, id)) return true;
    // The local worker settings may select an exact runtime ID newer than the CLI catalog.
    const choice = this.options.workerRoute?.();
    return choice?.effort !== undefined && choice.engine === engine && choice.model === id;
  }

  /** What a handoff to `engine` that names no model or effort runs with: the app's worker route, else the bot's preset (its model as the provider's id). */
  workerDefault(engine: Engine): WorkerChoice | null {
    const preset = this.options.workerPreset?.(engine);
    if (!preset) return null;
    const choice = workerDefaultFor(this.options.adapters[0]!.engine, this.options.workerRoute?.(), engine, preset);
    const model = this.modelId(engine, choice.model);
    // The effort it runs with: an Antigravity model id that names its level runs at it (contract/efforts.ts).
    return { ...choice, model, effort: effortForModel(engine, model, choice.effort) };
  }

  /** A model as `engine`'s adapter names it (a short or display name such as "luna" as its id); as given when it has no resolver or does not know it. */
  private modelId(engine: Engine, model: string | null): string | null {
    const adapter = this.options.adapters.find(candidate => candidate.engine === engine && candidate.kind !== "component-editor");
    if (!model || !adapter?.resolveModel) return model;
    try {
      const resolved = adapter.resolveModel({}, model, id => this.isAdvertisedModel(engine, id));
      return "model" in resolved ? resolved.model : model;
    } catch { return model; }
  }

  /**
   * The receipt for a worker whose handoff resolved to `given` (an adapter's engineData model and effort); {} without a
   * preset. What `given` leaves out the adapter fills from the bot's own preset when it launches, not from the route:
   * route() has already put the route's model and effort in `given` where they apply.
   */
  choiceReceipt(engine: Engine, given: Readonly<Record<string, unknown>>): ChoiceReceipt | Record<string, never> {
    const preset = this.options.workerPreset?.(engine);
    const fallback = this.workerDefault(engine);
    if (!preset || !fallback) return {};
    const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
    const usedModel = this.modelId(engine, text(given.model) ?? preset.model);
    const used = { model: usedModel, effort: effortForModel(engine, usedModel, text(given.effort) ?? preset.effort) };
    const userDefault = this.userDefaultWorker();
    // Another engine than the user's default worker's leaves that default whatever its model (the Math bot's agy workers
    // ran on agy's own preset under a route to Codex and were told usesDefault: true).
    if (userDefault && userDefault.engine !== engine) {
      return { engine, ...used, usesDefault: false, default: userDefault, engineDefault: fallback,
        defaultNote: leftDefaultNote({ engine, ...used }, userDefault, fallback) };
    }
    const pick = workerPick(used, fallback);
    if (!pick) return { ...used, usesDefault: true };
    return { ...used, usesDefault: false, default: pick.default, defaultNote: leftDefaultNote({ engine, ...used }, { engine, ...pick.default }) };
  }

  /** The user's default worker: the engine the app's worker route sends a handoff that names none to, on that engine's default; null without a preset. */
  userDefaultWorker(): EngineChoice | null {
    const engine = defaultWorkerRoute(this.options.adapters[0]!.engine, this.options.workerRoute?.()).engine;
    const choice = this.workerDefault(engine);
    return choice ? { engine, ...choice } : null;
  }

  /** The receipt `handoff` gave the worker `taskId` (the same one its row's pick came from); {} when it gave none. */
  receiptOf(taskId: string): Partial<ChoiceReceipt> {
    const record = this.records.get(taskId);
    return (record && this.receipts.get(record)) ?? {};
  }

  /** Resolve the destination before the provider validates its own arguments. Continuations use the ledger. */
  route(args: HandoffArgs, coordinatorModel?: string | null) {
    const hosted = routeHost(this.options.adapters, args);
    if ("route" in hosted) return hosted.route;
    args = this.asReportWriter(hosted.args);
    const coordinator = this.options.adapters[0]!.engine;
    const fallback = defaultWorkerRoute(coordinator, this.options.workerRoute?.());
    const engine = args.engine === undefined ? fallback.engine : args.engine;
    const adapter = this.options.adapters.find(candidate => candidate.engine === engine && candidate.kind !== "component-editor");
    if (!adapter) throw new Error("Unsupported worker engine.");
    const route = fallback.engine === engine ? fallback : undefined;
    const model = args.model ?? route?.model;
    // 3.2.3 routes omit effort and keep the original adapter fallback. Edited routes carry an explicit effort or null.
    const configured = fallback.effort !== undefined;
    const compareInheritedModel = route?.effort && !route.model && typeof args.model === "string";
    const alternateDefaults = configured && (adapter.kind === "codex-thread" || compareInheritedModel)
      ? this.options.alternateWorkerDefaults?.(adapter.engine) : undefined;
    const headModel = engine === coordinator && coordinatorModel !== undefined ? coordinatorModel : alternateDefaults?.headModel;
    const routeModel = route?.model ?? alternateDefaults?.model ?? headModel;
    const routedArgs: HandoffArgs = { ...args, engine, ...(model ? { model } : {}) };
    if (args.effort == null && route?.effort) {
      if (args.model == null) routedArgs.effort = route.effort;
      else if (routeModel && typeof args.model === "string") {
        if (adapter.resolveModel) {
          routedArgs[ROUTE_MODEL_EFFORT] = { model: routeModel, effort: route.effort };
        } else if (args.model.trim() === routeModel) routedArgs.effort = route.effort;
      }
    }
    return { kind: adapter.kind, configured, alternateDefaults, args: routedArgs };
  }

  /**
   * What this report writer's handoff runs on: the Report writer setting's engine whatever the coordinator named, and
   * the model and effort it named for this one handoff when it knows them (user decision 2026-12-16: the user asks in
   * chat for a better redo, e.g. Neon High), else the setting's. A model or effort it does not know falls back to the
   * setting's, never through.
   */
  private reportWriterFor(args: HandoffArgs): { engine: Engine; model: string | null; effort: string | null } | undefined {
    const writer = this.options.reportWriter?.();
    if (!writer) return undefined;
    const named = firstText(args.model)?.trim();
    const model = named && knownWriterModel(this.options.adapters, (engine, id) => this.isAdvertisedModel(engine, id), writer.engine, named, writer.model)
      ? named : writer.model;
    const effort = firstText(args.effort)?.trim();
    const efforts: readonly string[] = capabilitiesOf(writer.engine).effortLevels;
    return { engine: writer.engine, model, effort: effort && efforts.includes(effort) ? effort : writer.effort ?? null };
  }

  /** The report writer runs on `reportWriterFor`: the setting's engine, a model or effort the coordinator named only when known. */
  private asReportWriter(args: HandoffArgs): HandoffArgs {
    const writer = isReportWriter(args) ? this.reportWriterFor(args) : undefined;
    if (!writer) return args;
    const routed: HandoffArgs = { ...args, engine: writer.engine };
    delete routed.model;
    delete routed.effort;
    return { ...routed, ...(writer.model ? { model: writer.model } : {}), ...(writer.effort ? { effort: writer.effort } : {}) };
  }

  /**
   * `reportWriterFor(args)` as a writer runs on it now: a null model or effort is the engine's worker default
   * (`workerDefault`), a model is named as its adapter names it, so "Default" and that same model are one choice.
   * Idempotent on routed args (their model is already the writer's), so `route` and `handoff` agree.
   */
  private reportWriterChoice(args: HandoffArgs): WriterChoice | null {
    const writer = this.reportWriterFor(args);
    if (!writer) return null;
    const fallback = this.workerDefault(writer.engine);
    const model = writer.model ? this.modelId(writer.engine, writer.model) : fallback?.model ?? null;
    return { engine: writer.engine, model, effort: effortForModel(writer.engine, model, writer.effort ?? fallback?.effort ?? null) };
  }

  /**
   * One report writer per project: a handoff to it while the last one was at work within REPORT_WRITER_KEEP_MS, on
   * the engine, model and effort this handoff's writer resolves to (user decision 2026-12-15: a different choice starts a
   * new writer at once), is that writer's next run, so it keeps what it read and wrote. Null: a new writer starts (none
   * recent, the choice changed, moved, its report not settled yet, or it cannot take words now).
   */
  private async continueReportWriter(choice: WriterChoice | null, instructions: string): Promise<HandoffResult | null> {
    const last = [...this.records.values()].filter(r => r.group === REPORT_WRITER_GROUP && this.visible(r) && !r.owner).at(-1);
    if (!last) return null;
    const ran = last.engineData.reportWriter as { engine?: unknown; model?: unknown; effort?: unknown } | undefined;
    if (!choice || !ran || ran.engine !== choice.engine || ran.model !== choice.model || ran.effort !== choice.effort) return null;
    const used = last.status === "running" ? this.now() : last.endedAt ?? last.createdAt;
    if (this.now() - used > REPORT_WRITER_KEEP_MS) return null;
    try { this.requirePriorReport(last); } catch { return null; }
    // Its next run would replace a report not given yet, and a handoff's receipt carries none.
    if (this.runs.unreadReport(last)) return null;
    const sent = await this.sendToWorker(last.id, instructions, "coordinator");
    if (!sent.ok) {
      this.options.log(`report writer ${last.id} not continued (${sent.reason}): a new one starts`);
      return null;
    }
    return { accepted: true, task_id: last.id, run: sent.run, continued: true };
  }

  /** app_handoff: a new worker on `adapter`, its first run started. Throws the refusal (nothing recorded). */
  handoff(kind: WorkerAdapterKind, args: HandoffArgs, startedBy?: StartedBy): Promise<HandoffResult> {
    return this.options.admit ? this.options.admit(kind, args, (by) => this.handoffNow(kind, args, by ?? startedBy)) : this.handoffNow(kind, args, startedBy);
  }

  private async handoffNow(kind: WorkerAdapterKind, args: HandoffArgs, startedBy?: StartedBy): Promise<HandoffResult> {
    if (this.closed) throw new Error("Workers are closed: the app is stopping.");
    const adapter = this.options.adapters.find((a) => a.kind === kind);
    if (!adapter) throw new Error(`No ${kind} workers here.`);
    refuseHostHandoff(kind, args, startedBy);
    const given = firstText(args.instructions, args.prompt, args.task) ?? "";
    if (!given.trim() || given.length > MAX_WORDS) throw new Error(`instructions required (maximum ${MAX_WORDS} characters).`);
    // Not from `args` (the coordinator's own words): only the host that checked the plugin passes who it is.
    const by = startedBy ? readStartedBy(startedBy) : null;
    if (startedBy && !by) throw new Error("A worker's starter must be a plugin name and a hash. Nothing was started.");
    // Only the report writer's handoff waits here: every other one makes its record before its first await (a Codex
    // coordinator's receipt is read at once).
    const writerChoice = !by && isReportWriter(args) ? this.reportWriterChoice(args) : null;
    if (!by && isReportWriter(args)) {
      const again = await this.continueReportWriter(writerChoice, given);
      if (again) return again;
    }
    // A plugin's instructions say who sent them, as its messages do (after the size check: the largest legal instructions stay legal).
    const instructions = by ? `${startedByLine(by)}\n\n${given}` : given;
    const named = firstText(args.name, args.description);
    const request: HandoffRequest = {
      instructions, name: named ? named.trim().slice(0, 200) : given.split("\n")[0]!.slice(0, 80),
      type: firstText(args.subagent_type)?.trim() ?? null, model: firstText(args.model)?.trim() ?? null,
      engine: typeof args.engine === "string" ? args.engine : null, args,
    };
    if (args[ROUTE_MODEL_EFFORT]) request.isAdvertisedModel = id => !by && this.isAdvertisedModel(adapter.engine, id);
    if (!by && request.model && this.isAdvertisedModel(adapter.engine, request.model)) request.advertisedModel = true;
    const prepared = adapter.prepare?.(request) ?? {};
    const engine = prepared.engine ?? adapter.engine;
    // A plugin's worker and the component editor are not the bot's choice: no receipt, no pick on its row.
    const receipt: Partial<ChoiceReceipt> = by || kind === "component-editor" ? {} : this.choiceReceipt(engine, prepared.engineData ?? {});
    const pick = receipt.default
      ? { ...(receipt.engine ? { engine: receipt.engine } : {}), model: receipt.model ?? null, effort: receipt.effort ?? null, default: receipt.default } : undefined;
    const r: WorkerLedgerRecord = {
      v: 3, id: this.options.newId?.() ?? randomUUID(), engine, adapter: kind, name: request.name, instructions,
      type: request.type, ownerSessionId: this.options.ownerSessionId(), run: 0, status: "new", report: noReport(), conversationId: null,
      processes: [], createdAt: this.now(), runStartedAt: null, endedAt: null, engineData: { ...(prepared.engineData ?? {}), ...(pick ? { pick } : {}) },
    };
    const group = firstText(args.group)?.trim().slice(0, 80);
    if (group) r.group = group;
    // What this handoff's writer resolved to when it was made: continueReportWriter compares the current one with it.
    if (writerChoice) r.engineData.reportWriter = writerChoice;
    if (by) r.startedBy = by;
    this.records.set(r.id, r);
    if (receipt.usesDefault !== undefined) this.receipts.set(r, receipt);
    // Room is made among the others: the worker being made is never the one forgotten (with none forgettable it is
    // kept as one more; the ledger keeps it too, as a running record).
    this.trim(r.id);
    const error = await this.ops.exclusive(r.id, () => this.launch(r, instructions, true, false), "wait");
    if (error) {
      if (r.status === "new") this.records.delete(r.id);
      throw new Error(error);
    }
    return { accepted: true, task_id: r.id, run: r.run, ...receipt, ...receiptHost(kind, r.engineData) };
  }

  /** The coordinator's own app tool calls name a worker it still owns, on its current run. */
  private owned(taskId: unknown, run: unknown): WorkerLedgerRecord {
    const r = this.find(taskId);
    if (!r) throw new Error("Unknown task_id. Use the task_id app_handoff returned.");
    if (r.owner) throw new Error(movedTaskError(r.owner.name));
    if (run !== undefined && run !== null && run !== r.run) throw new Error(`Stale run: this worker is on run ${r.run}.`);
    return r;
  }

  /**
   * app_send_message: steers the run under way where the engine can, else starts the next run. Under the checkpoint
   * policy a report the coordinator has not been shown, or whose hand-over is uncertain, must be settled first;
   * a same-task follow-up after it was shown settles it.
   */
  async message(args: MessageArgs, receivingTurn?: () => boolean): Promise<MessageResult> {
    if (this.closed) throw new Error("Workers are closed: the app is stopping.");
    const r = this.owned(args.task_id, args.run);
    this.requirePriorReport(r);
    refuseColdCache(r, this.now(), this.options.cacheWindowMs, this.ranModelSources(r));
    const words = typeof args.message === "string" ? args.message : "";
    // A plugin's turn (M7-O05): the gate sent it, or refused it; no other turn is gated.
    const run = r.run;
    const receiving = receivingTurn && this.activeReports.get(r.id) === run
      ? (seen: number) => seen === run && this.activeReports.get(r.id) === run && receivingTurn() : undefined;
    // A next run replaces the last one's report. One the coordinator has not been given goes back with this receipt
    // (without checkpoints nothing else holds it: 2026-12-24, three reports dropped this way).
    const unread = this.runs.unreadReport(r);
    const receipt = (next: number, how: string): MessageResult => ({ task_id: r.id, run: next, status: how === "steered" ? "steered" : "accepted",
      ...(unread && next !== run ? { unread_report: unread } : {}) });
    const gated = await this.options.gateMessage?.(r.id, words, receiving);
    if (gated) return receipt(gated.run, gated.how);
    if (this.closed) throw new Error("Workers are closed: the app is stopping.");
    this.requirePriorReport(this.owned(r.id, run));
    const sent = await this.sendToWorker(r.id, words, "coordinator");
    if (!sent.ok) throw new Error(sent.reason);
    return receipt(sent.run, sent.how);
  }

  private ranModelSources(r: WorkerLedgerRecord): RanModelSources {
    return { receipt: () => this.receipts.get(r)?.model, resolve: model => this.modelId(r.engine, model), fallback: () => this.workerDefault(r.engine)?.model };
  }

  private requirePriorReport(r: WorkerLedgerRecord): void {
    if (this.options.port.ack === "checkpoint" && r.status !== "running" && this.activeReports.get(r.id) !== r.run
      && (r.report.state === "dispatching" || (r.report.state === "pending" && r.report.attempts === 0)))
      throw new Error("The prior worker report must be acknowledged before continuation.");
  }

  /**
   * app_notify_owner from worker `id`'s run under way: its owner (the coordinator, or the bot it was moved to) gets the
   * note now; the run goes on. Only a worker at work can send one; nothing about the record changes.
   */
  notifyOwner(id: string, args: Record<string, unknown>): NotifyResult {
    const r = this.records.get(id);
    if (!r) throw new Error("Only an app-managed worker can notify its owner.");
    if (r.status !== "running" || !this.lives.has(r.id)) throw new Error("This worker's run is not under way: say it in your final report instead.");
    const note: WorkerNote = { id: r.id, run: r.run, engine: r.engine, name: r.name, ...parseWorkerNote(args) };
    if (!this.toOwner(r, note)) throw new Error("Your owner cannot take a note right now. Nothing was sent; say it in your final report instead.");
    // Its owner just heard from it: the still-running clock starts again.
    const live = this.lives.get(r.id);
    if (live?.still) this.runs.watch(r, live);
    return { task_id: note.id, run: note.run, kind: note.kind, delivered: true, to: "owner" };
  }

  /** A note for worker `r`'s owner: another bot that owns it (through the app), else this coordinator. False: not taken. */
  private toOwner(r: WorkerLedgerRecord, note: WorkerNote): boolean {
    if (r.owner) {
      // Another bot owns it: the app routes the note there (the coordinator never sees it).
      this.emit({ kind: "workerNote", id: note.id, run: note.run, engine: note.engine, noteKind: note.kind, name: note.name, message: note.message, files: note.files, ...(note.stillRunning ? { stillRunning: true as const } : {}) });
      return true;
    }
    try { return this.options.note?.(note, workerNoteText(note)) ?? false; }
    catch (error) { this.options.log(`worker ${r.id}: note not delivered: ${(error as Error).message}`); return false; }
  }

  /** The run has gone `STILL_RUNNING_MS` with no report (lives.ts `watch`): its owner is woken to check on it. */
  private stillRunning(r: WorkerLedgerRecord, live: Live): void {
    const now = this.now();
    const message = stillRunningMessage({
      elapsedMs: now - (live.since ?? r.runStartedAt ?? now), idleMs: live.activeAt === undefined ? null : now - live.activeAt, step: live.step ?? null,
      approvalMs: live.approvals.size > 0 && live.approvalSince !== undefined ? now - live.approvalSince : null,
    });
    const note: WorkerNote = { id: r.id, run: r.run, engine: r.engine, name: r.name, kind: "report", message, files: [], stillRunning: true };
    if (!this.toOwner(r, note)) this.options.log(`worker ${r.id} run ${r.run}: still-running note not taken by its owner`);
  }

  /** app_task_checkpoint: the coordinator's decision on a report it was shown. */
  checkpoint(args: CheckpointArgs): CheckpointResult {
    if (this.closed) throw new Error("Workers are closed: the app is stopping.");
    const r = this.owned(args.task_id, args.run);
    const during = this.activeReports.get(r.id) === r.run;
    const shown = during || r.report.state === "delivered" || r.report.state === "unresolved" || (r.report.state === "pending" && r.report.attempts > 0);
    if (r.status === "running" || r.cleanup === "pending" || !shown) throw new Error("No delivered report available for a checkpoint.");
    const outcome = String(args.outcome);
    if (!(CHECKPOINT_OUTCOMES as readonly string[]).includes(outcome) || typeof args.evidence !== "string" || !args.evidence.trim() || args.evidence.length > MAX_EVIDENCE)
      throw new Error(checkpointRefusal(args, outcome));
    let dependency: string | undefined;
    if (outcome === "waiting_dependency") {
      const other = this.find(args.dependency_task_id);
      if (!other || other === r || other.status !== "running") throw new Error("Checkpoint needs another actively running dependency_task_id.");
      dependency = other.id;
    } else if (args.dependency_task_id !== undefined && args.dependency_task_id !== null && !(typeof args.dependency_task_id === "string" && !args.dependency_task_id.trim())) {
      // Models routinely fill an optional field with "" or null; that means "no dependency".
      throw new Error("dependency_task_id requires waiting_dependency.");
    }
    r.report.state = "acknowledged";
    r.report.checkpoint = { outcome, evidence: args.evidence, ...(dependency ? { dependencyTaskId: dependency } : {}) };
    this.activeReports.delete(r.id);
    this.queued.delete(r.id);
    this.save();
    return { task_id: r.id, run: r.run, outcome, evidence: args.evidence, ...(dependency ? { dependency_task_id: dependency } : {}) };
  }

  /** app_reconcile_report: settles a report whose hand-over is uncertain (no replay of the task itself). */
  reconcile(args: ReconcileArgs): ReconcileResult {
    if (this.closed) throw new Error("Workers are closed: the app is stopping.");
    const r = this.owned(args.task_id, args.run);
    if (r.status === "running" || r.cleanup === "pending" || r.report.state !== "dispatching") throw new Error("No uncertain report available for reconciliation.");
    if (args.action !== "acknowledge" && args.action !== "retry") throw new Error("Explicit report reconciliation action required.");
    if (this.activeReports.get(r.id) === r.run) throw new Error("Report turn is still active.");
    r.report.state = args.action === "acknowledge" ? "acknowledged" : "pending";
    if (args.action === "retry") r.report.attempts = 0;
    this.save();
    if (args.action === "retry") this.deliver(r);
    return { task_id: r.id, run: r.run, action: args.action, taskReplayed: false };
  }

  /**
   * app_cancel_task: stops the run under way (no report), or, for a worker not at work, drops a report the coordinator
   * has not settled and ends anything its adapter keeps alive. Throws when it is blocked (recovery, a failed cleanup).
   */
  async cancel(id: string, run?: number): Promise<{ status: WorkerStatus }> {
    if (this.closed) throw new Error("Workers are closed: the app is stopping.");
    const r = this.owned(id, run);
    // The run it is for is fixed now. It waits for the operation under way, then checks again: a cancel that run has
    // been followed by another meanwhile is stale and refused, never applied to the newer run.
    const target = r.run;
    return this.ops.exclusive(r.id, () => {
      if (this.closed) throw new Error("Workers are closed: the app is stopping.");
      return this.cancelOp(this.owned(id, target));
    }, "wait");
  }

  private cancelOp(r: WorkerLedgerRecord): Maybe<{ status: WorkerStatus }> {
    const finish = () => {
      if (r.cleanup === "failed") throw new Error("Worker cleanup incomplete; task remains blocked.");
      return { status: r.status };
    };
    if (this.closed || this.records.get(r.id) !== r) return finish();
    if (r.status === "running") return then(this.stop(r), finish);
    const adapter = this.adapterOf(r);
    if (!adapter) return finish();
    const run = r.run;
    return then(this.recover(r, adapter), (blocker) => {
      if (blocker) throw new Error(blocker);
      // Never a newer run's (none can start meanwhile, but this is the rule).
      if (this.closed) throw new Error("Workers are closed: the app is stopping.");
      if (this.owned(r.id, run) !== r || r.status === "running") return finish();
      if (r.report.state === "pending" || r.report.state === "delivered") r.report.state = "none";
      // Its cleanup stays visible to the conversation that cancelled it (`visible`), to be retried if it fails.
      if (r.wait) r.engineData.outlivedWait = true;
      delete r.wait;
      this.queued.delete(r.id);
      this.activeReports.delete(r.id);
      r.cleanup = "pending";
      this.save();
      return then(this.cleanUp(r, adapter), finish);
    });
  }

  // ------------------------------------------------------------------------------------------
  // The run life-cycle half lives in lives.ts (WorkerLives); these are its one-line delegates.

  beginReport(id: string, run: number): boolean { return this.runs.beginReport(id, run); }
  beginReportBatch(report: ReportRef, queued?: ReadonlyMap<string, number>): WorkerReport[] { return this.runs.beginReportBatch(report, queued); }
  canReport(report: ReportRef): boolean { return this.runs.canReport(report); }
  get hasQueuedReport(): boolean { return this.queued.size > 0; }
  releaseQueuedReport({ id, run }: ReportRef): void {
    const record = this.records.get(id);
    if (!record || record.run === run) this.queued.delete(id);
  }
  settleAppReports(reports: readonly ReportRef[], sent: boolean, retryDelayMs?: number): void {
    this.runs.settleAppReports(reports, sent, retryDelayMs);
  }
  finishReport(id: string, run: number, completed: boolean): void { this.runs.finishReport(id, run, completed); }
  retryUncertain(id: string, run: number): boolean { return this.runs.retryUncertain(id, run); }
  redeliver(): void { this.runs.redeliver(); }
  get hostedLive(): string[] { return this.runs.hostedLive; }
  get completionDependencies(): WorkerDependency[] { return this.runs.completionDependencies; }
  get running(): string[] { return this.runs.running; }
  slotsChanged(): void { this.runs.slotsChanged(); }
  private launch(r: WorkerLedgerRecord, words: string, fresh: boolean, sameRun: boolean) {
    return this.runs.launch(r, words, fresh, sameRun);
  }
  private onEvent(id: string, live: Live, event: WorkerEvent) { this.runs.onEvent(id, live, event); }
  private cancelApprovals(r: WorkerLedgerRecord, live: Live) { this.runs.cancelApprovals(r, live); }
  private deliver(r: WorkerLedgerRecord) { this.runs.deliver(r); }
  private stop(r: WorkerLedgerRecord) { return this.runs.stop(r); }
  private cleanUp(r: WorkerLedgerRecord, adapter: WorkerAdapter | undefined) { return this.runs.cleanUp(r, adapter); }
  private trim(making: string) { this.runs.trim(making); }
}
