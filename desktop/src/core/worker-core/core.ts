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
import { CHECKPOINT_OUTCOMES, checkpointRefusal, MAX_EVIDENCE } from "./checkpoint-text";
import { receiptHost, refuseHostHandoff, ROUTE_MODEL_EFFORT, type HandoffArgs, type HandoffRequest, type RecoverResult, type WorkerAdapter } from "./adapter";
import { classifyRun, ENGINE_NAMES } from "./classify";
import type { WorkerAdapterKind, WorkerEvent } from "./events";
import type { WorkerLedgerRecord } from "./ledger";
import { noReport, whenDone as then, WorkerLives, type Live } from "./lives";
import { WorkerOperations, type Maybe } from "./operations";
import { NOTE_LIMIT, parseWorkerNote, stillRunningMessage, wireStatus, workerNoteText, type ReportRef, type WorkerNote, type WorkerReport, REPORT_LIMIT } from "./report";
import { reportOwed, workerState, type WorkerStatus } from "./status";
import { startProgressCheck, type SavedProgress } from "./progress-check";
import { parseProgressArgs, parseWaitArgs, PROGRESS_CLEARED, PROGRESS_REGISTERED, WAIT_REGISTERED, type WorkerWaits } from "./wait";
import type { Watched } from "../agent/late-background";
import { readStartedBy, shownName, startedByLine, type StartedBy } from "./started-by";
import { ranModel, refuseColdCache, type RanModelSources } from "./cache-window";
import { WAIT_WAKE_LEAD, WORKER_COLD_LEAD } from "../prompt-arch/notes";
import { isReportWriter, firstText, WorkerChoices } from "./choice";
import type {
  CheckpointArgs, CheckpointResult, ChoiceReceipt, HandoffResult, MessageArgs, MessageResult, NotifyResult, ReconcileArgs, ReconcileResult, WorkerCoreOptions,
} from "./core-types";
import { MAX_WORDS } from "./core-types";
import { resumeWords, unresumedReport } from "./resume-interrupted";
import { settleAtLoad, withWake } from "./settle-at-load";

// Allow Antigravity's 1.5 s graceful stop and 2 s forced stop, plus time to verify the process group.
const QUIT_CLEANUP_WAIT_MS = 6_000;

export type {
  ChoiceReceipt, CheckpointArgs, CheckpointResult, CoordinatorPort, HandoffResult, MessageArgs, MessageResult, NotifyResult, ReconcileArgs, ReconcileResult,
  WorkerCoreFactory, WorkerCoreOptions, WorkerSink,
} from "./core-types";

export { CLEANUP_FAILED_NOTE, UNRESOLVED_REPORT, workerRequestId } from "./lives";
export { CHECKPOINT_OUTCOMES };

export { settleAtLoad, isReportWriter };

export class WorkerCore extends WorkerChoices implements WorkerHost {
  readonly workerHostKind: WorkerAdapterKind;
  readonly steersRunning: boolean;
  protected records = new Map<string, WorkerLedgerRecord>();
  /** The run life-cycle half (lives.ts): it owns `lives`, `queued` and `activeReports`; these are read-only views of them. */
  protected runs: WorkerLives;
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

  constructor(protected options: WorkerCoreOptions) {
    super();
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
    this.restoreProgress();
  }

  /** A worker still waiting gets back the progress command it registered before the app went away. */
  private restoreProgress() {
    const tool = this.options.waits?.progress;
    if (!tool) return;
    for (const r of this.records.values()) {
      const saved = r.wait?.progress;
      if (saved && r.status !== "running" && !r.startedBy) this.startProgress(r.id, tool, saved, saved.folder);
    }
  }

  private startProgress(id: string, tool: NonNullable<WorkerWaits["progress"]>, saved: SavedProgress, folder?: string, after?: Promise<void>) {
    const stop = startProgressCheck({ label: saved.label, command: saved.command }, (command, onPid) => tool.check(command, onPid, folder),
      (reading) => tool.shown(id, reading), after);
    this.runs.progress.set(id, { saved, stop: () => { const over = stop(); tool.shown(id, null); return over; } });
  }

  /** Ends every progress command it runs, for good: another core (or the app's end) takes over. */
  stopProgress() { this.runs.settleProgress(true); }

  protected now() { return this.options.now?.() ?? Effect.runSync(Clock.currentTimeMillis); }
  private save() {
    this.options.store.save([...this.records.values()]);
    this.runs.settleProgress();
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

  /**
   * The coordinator's conversation `from` goes by `to` now: ACP names a new one only at its `init`, and a plugin's worker may have
   * started before that. Its workers stay its own (`visible`).
   */
  ownerRenamed(from: string, to: string): void {
    const own = [...this.records.values()].filter((r) => r.ownerSessionId === from);
    if (!own.length) return;
    for (const r of own) { r.ownerSessionId = to; this.shown.delete(r.id); }
    this.save();
  }

  /** Every record to `projected` once (the bot's projections at start, after an import or a restart). */
  projectAll(): void { this.project(true); }
  private emit(item: HeadItem) { this.options.sink.item(item); }
  private adapterOf(r: Pick<WorkerLedgerRecord, "adapter">) { return this.options.adapters.find((a) => a.kind === r.adapter); }
  protected visible(r: WorkerLedgerRecord | undefined): r is WorkerLedgerRecord {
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
    // Codex's app_send_message (`supersedes`; it does not come through `message()`) and the app's wake after a wait obey the
    // cache window as `message()` does: cold, a fresh worker is to be started. The user's own words always go on.
    if (supersedes || words.startsWith(WAIT_WAKE_LEAD)) {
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

  /**
   * After an explicit restart, once the coordinator's conversation is open again: each run that restart (at or after
   * `since`) cut goes on as the same run in its own conversation. One that cannot is reported to its owner as interrupted,
   * never started over. Then the reports still owed go out; one that already says a run ended is never resumed over.
   */
  async resumeInterrupted(since: number): Promise<void> {
    const cut = [...this.records.values()].filter((r) => r.interruptedBy === "restart" && (r.endedAt ?? 0) >= since
      && this.adapterOf(r)?.resumesAfterRestart && this.cutUntold(r));
    await Promise.all(cut.map((r) => this.resumeOrTell(r)));
    this.redeliver();
  }

  /** Interrupted, not stopped by anyone since, and its owner has not been told. */
  private cutUntold(r: WorkerLedgerRecord): boolean {
    return r.status === "interrupted" && r.engineData.stopped !== true
      && (r.report.state === "none" || (r.report.state === "pending" && r.report.status === "interrupted"));
  }

  private async resumeOrTell(r: WorkerLedgerRecord): Promise<void> {
    const run = r.run;
    const sent: WorkerSendResult = !r.conversationId ? { ok: false, reason: "It has no saved conversation." }
      : !this.visible(r) ? { ok: false, reason: "The conversation that started it was replaced." }
        : await this.resumeRun(r.id, resumeWords(r));
    if (sent.ok) return;
    await this.ops.exclusive(r.id, () => {
      if (this.closed || this.records.get(r.id) !== r || r.run !== run || !this.cutUntold(r)) return;
      this.options.log(`worker ${r.id} run ${run}: not resumed after the restart (${sent.reason})`);
      // Still owed to the bot, whichever conversation asks for it (`visible`).
      r.engineData.outlivedWait = true;
      r.report = { state: "pending", text: unresumedReport(sent.reason, r.report.text), status: "interrupted", attempts: 0 };
      this.save();
      this.deliver(r);
    }, "wait");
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
      if (r.status !== "running") return r.wait
        ? this.releaseWait(r.id, r.wait.routine, waitNote ?? `The user stopped the wait "${r.wait.label}"; the job itself may still be running.`, waitNote === undefined) : false;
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
    const window = this.options.cacheWindowMs?.(r.engine, ranModel(r, this.ranModelSources(r)));
    if (window && window > 0 && !request.handover && request.until - this.now() > window)
      throw new Error(`handover is required: max_minutes goes past your ${Math.round(window / 60_000)}-minute cache window, so a fresh worker may be the one to collect the result. Give a file path or one line saying what to collect and where. Nothing is waiting.`);
    const run = r.run;
    if (options.ask && !(await this.askCard(r, live, "Wait check", `${request.label}\n${request.command}`, { command: request.command })))
      throw new Error("The user did not approve the check command. Nothing is waiting.");
    if (this.closed || this.records.get(id) !== r || r.run !== run || r.status !== "running" || live.done) throw new Error("This worker's run is not under way. Nothing is waiting.");
    const routine = waits.create({ id, run }, request);
    if (r.wait) waits.cancel(r.wait.routine);
    const progress = this.runs.progress.get(id)?.saved;
    r.wait = { routine, label: request.label, until: request.until, run, ...(request.handover ? { handover: request.handover } : {}),
      ...(progress ? { progress } : {}) };
    this.save();
    return { waiting: true, label: request.label, until: new Date(request.until).toISOString(), message: WAIT_REGISTERED };
  }

  /**
   * app_progress from worker `id`'s run under way, asked as app_wait is (`ask`). Its command replaces the run's earlier
   * one, and none clears it; it stops once no run is under way and no wait is left (`WorkerLives.settleProgress`).
   */
  async registerProgress(id: string, args: Record<string, unknown>, options: { ask?: boolean } = {}): Promise<{ message: string }> {
    const r = this.records.get(id);
    const live = this.lives.get(id);
    const tool = this.options.waits?.progress;
    if (!r || r.status !== "running" || !live || live.done) throw new Error("This worker's run is not under way. Nothing changed.");
    if (!tool || r.startedBy) throw new Error("app_progress is not available to this worker.");
    const request = parseProgressArgs(args);
    const run = r.run;
    if (request && options.ask && !(await this.askCard(r, live, "Progress check", `${request.label}\n${request.command}`, { command: request.command })))
      throw new Error("The user did not approve the progress command. Nothing changed.");
    if (this.closed || this.records.get(id) !== r || r.run !== run || r.status !== "running" || live.done) throw new Error("This worker's run is not under way. Nothing changed.");
    const replaced = this.runs.progress.get(id)?.stop();
    if (!request) {
      this.runs.progress.delete(id);
      tool.shown(id, null);
      if (r.wait?.progress) { delete r.wait.progress; this.save(); }
      return { message: PROGRESS_CLEARED };
    }
    const folder = tool.folder?.();
    const saved: SavedProgress = { ...request, ...(folder ? { folder } : {}) };
    this.startProgress(id, tool, saved, undefined, replaced);
    // A wait an earlier run left, or one asked for before this, keeps the newest registration.
    if (r.wait) { r.wait.progress = saved; this.save(); }
    return { message: PROGRESS_REGISTERED };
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
    if (byUser) r.engineData.stopped = true;
    if (!handingOver) {
      const old = r.report.text ?? "";
      const text = note.startsWith("(") ? `${note}\n\nThe report it left:\n${old}` : `(${note})\n${old}`;
      r.report = { state: "pending", text: text.slice(0, REPORT_LIMIT), status: r.report.status ?? "done", attempts: 0 };
    }
    this.save();
    this.deliver(r);
    return true;
  }

  // ------------------------------------------------------------------------------------------
  // A worker's own background commands, past its turn (late-background.ts)

  /** What the worker's process still runs, and what ended but is not handed over yet: kept, so an app that goes away says it. */
  watching(id: string, watched: Watched | null): void {
    const r = this.records.get(id);
    if (!r || this.closed) return;
    if (watched && (watched.running.length || watched.ended.length || watched.report)) r.engineData.watched = watched;
    else if (r.engineData.watched) delete r.engineData.watched;
    else return;
    this.save();
  }

  /** The app's own note from a run still under way (claude-late.ts `tellHeld`): a note, so nothing about the run ends. */
  tellOwner(id: string, message: string): boolean {
    const r = this.records.get(id);
    if (!r || this.closed || r.status !== "running") return false;
    const taken = this.toOwner(r, { id: r.id, run: r.run, engine: r.engine, name: r.name, kind: "report", files: [],
      message: message.length > NOTE_LIMIT ? `${message.slice(0, NOTE_LIMIT - 100)}\n… (cut here; the final report carries all of it)` : message });
    // Its owner just heard from it: the still-running clock (which says "no report yet") starts again.
    const live = this.lives.get(r.id);
    if (taken && live?.still) this.runs.watch(r, live);
    return taken;
  }

  /**
   * A background command's end that its worker's own turn was not let take. `resume`: the worker takes these words in its
   * next run when it can; else its owner gets `note` with the report it left. false: not now, offer it again.
   */
  lateWork(id: string, note: string | ((stopped: boolean) => string), resume?: string): boolean | Promise<boolean> {
    const r = this.records.get(id);
    if (!r || this.closed) return true;
    // A worker that was stopped (until its next run) is never resumed, and its owner is told it was.
    const stopped = r.engineData.stopped === true;
    const text = typeof note === "function" ? note(stopped) : note;
    if (stopped) resume = undefined;
    // A wait of its own goes first: its wake or hand-back settles the report this is added to.
    if (r.status === "running" || r.cleanup === "pending" || r.wait || r.report.state === "dispatching") return false;
    // A report not given yet would be dropped by a next run: then both go to the owner.
    if (resume && r.report.state !== "pending" && r.report.state !== "unresolved") {
      return Promise.resolve(this.sendToWorker(id, resume)).then((sent) => sent.ok || this.handOver(id, text), () => this.handOver(id, text));
    }
    return this.handOver(id, text);
  }

  private handOver(id: string, note: string): boolean {
    const r = this.records.get(id);
    if (!r || this.closed) return true;
    // A report in the owner's line has its text fixed: what is added now would never be sent.
    if (r.status === "running" || r.report.state === "dispatching" || this.queued.has(id)) return false;
    // A late note the owner has read is not said again (the words under it were read with it).
    const read = ["acknowledged", "delivered", "routed"].includes(r.report.state);
    const old = read && r.report.text?.startsWith(WORKER_COLD_LEAD) ? null : r.report.text;
    // Still owed to the bot, whichever conversation asks for it (`visible`).
    r.engineData.outlivedWait = true;
    r.report = { state: "pending", text: (old ? `${note}\n\nIts last report:\n${old}` : note).slice(0, REPORT_LIMIT), status: r.report.status ?? "done", attempts: 0 };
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
    // A worker that waits keeps its wait, but no command of ours is left running.
    this.runs.settleProgress(true);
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

  protected ranModelSources(r: WorkerLedgerRecord): RanModelSources {
    return { receipt: () => this.receipts.get(r)?.model, resolve: model => this.modelId(r.engine, model), fallback: () => this.workerDefault(r.engine)?.model };
  }

  protected requirePriorReport(r: WorkerLedgerRecord): void {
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
      this.emit({ kind: "workerNote", id: note.id, run: note.run, engine: note.engine, noteKind: note.kind, name: note.name, message: note.message, files: note.files,
        ...(note.stillRunning ? { stillRunning: true as const } : {}) });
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
      r.engineData.stopped = true;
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
