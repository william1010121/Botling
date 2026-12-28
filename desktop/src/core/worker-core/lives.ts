// The run life-cycle half of WorkerCore (M7-S83): launching a run, its events, its end, the report port callbacks and the
// slots. It owns `lives` (the run under way on each worker), `queued` (reports the port holds) and `activeReports`; the
// core keeps the records, the options, `closed`, the task gates and the app tools,
// and lends them through `LivesHost`.
import type { ProgressStop, SavedProgress } from "./progress-check";
import { sweepWorker } from "../process/leftovers";
import { WAIT_WAKE_LEAD } from "../prompt-arch/notes";
import * as Effect from "effect/Effect";
import { fromPromise } from "../effect/from-promise";
import type { HeadItem, WorkerDependency } from "../agent/codex";
import { workerRunStarted } from "../agent/workers";
import { processStartTime } from "../process/kill-tree";
import type { WorkerAdapter } from "./adapter";
import { classifyRun } from "./classify";
import type { WorkerCoreOptions } from "./core";
import type { RunEnd, RunHandle, WorkerEvent } from "./events";
import { MAX_PROCESSES, MAX_WORKER_RECORDS, trimRecords, type WorkerLedgerRecord } from "./ledger";
import type { Maybe, WorkerOperations } from "./operations";
import { RunPipeline, type ControlEvent } from "./pipeline";
import { ownedWorkerReport, REPORT_LIMIT, reportTag, STILL_RUNNING_MS, wireStatus, withDeniedNote, type ReportRef, type WorkerReport } from "./report";
import { unresumedReport } from "./resume-interrupted";
import { reportOwed } from "./status";
import { shownName } from "./started-by";
import { SATELLITE_ADAPTER, satelliteRefOf } from "./satellite";

/** What the coordinator reads when it made no decision on a report after the allowed attempts (agy-workers.ts's words). */
export const UNRESOLVED_REPORT = "Worker report unresolved: no task/run checkpoint or same-task continuation after one reconciliation turn. Evidence retained; explicit decision required.";
/** The line put before a report whose run's processes could not be cleaned up. */
export const CLEANUP_FAILED_NOTE = "Worker process cleanup failed. Explicit recovery is required; no continuation permitted.";

/** The request id of a worker's approval card. */
export const workerRequestId = (id: string, run: number, nativeId: string) => `worker:${id}:${run}:${nativeId}`;

/** One run under way (or the latest, ended). */
export interface Live {
  run: number;
  pipeline: RunPipeline;
  handle: RunHandle;
  approvals: Map<string, Record<string, unknown>>;
  /** Cards the app asked itself (app_wait), by native id: their answer goes here, not to the adapter. */
  asked?: Map<string, (allow: boolean) => void>;
  /** Approvals the user denied in this run (the report's note, decision D2). */
  denied: number;
  /** Waiting for a slot (`maxRunning`): the words it starts with. */
  waiting?: { words: string };
  /** start() has not returned: events are held until it has (and the run's opening items are out). */
  starting: boolean;
  held: WorkerEvent[];
  /** The interrupted report this run left when a restart cut it, while it goes on: said again if it cannot (`ended`). */
  cut?: string | null;
  /** While a continuation starts, the report turn it will supersede if accepted. */
  priorReport?: { run: number; completed?: boolean };
  /** The run is over (ended, stopped, interrupted): its events are dropped. */
  done: boolean;
  /** When its start returned (the still-running note's elapsed time). */
  since?: number;
  /** When the run last sent any event, and the title of its last tool step (the still-running note's facts). */
  activeAt?: number;
  step?: string;
  /** When its approval cards began to wait for the user (read only while `approvals` has one). */
  approvalSince?: number;
  /** The still-running clock (`watch`): due `STILL_RUNNING_MS` after the start, the worker's own note or the last still-running note. */
  still?: NodeJS.Timeout;
}

const then = <T, U>(value: Maybe<T>, next: (value: T) => Maybe<U>): Maybe<U> => (value instanceof Promise ? value.then(next) : next(value));
/** Exported as `whenDone`: a module that exports a name `then` is a thenable and `import()` would call it. */
export { then as whenDone };

/** Events that are not the worker's own activity (the still-running note's "last activity"). */
const QUIET_EVENTS: ReadonlySet<WorkerEvent["type"]> = new Set(["userText", "connectionLost", "permissionCancelled", "usage", "rateLimits"]);

export const noReport = (): WorkerLedgerRecord["report"] => ({ state: "none", text: null, status: null, attempts: 0 });

/** What the life-cycle half borrows from the core: the one place the records and the worker's one operation live. */
export interface LivesHost {
  readonly options: WorkerCoreOptions;
  readonly records: Map<string, WorkerLedgerRecord>;
  closingBy(): "quit" | "restart" | undefined;
  cleanupWaitExpired(): boolean;
  limit(): number;
  busy(): number;
  save(): void;
  signal(): void;
  now(): number;
  emit(item: HeadItem): void;
  /** The run has gone `STILL_RUNNING_MS` since its start or its owner last heard of it: the owner gets the app's still-running note. */
  stillRunning(r: WorkerLedgerRecord, live: Live): void;
  adapterOf(r: Pick<WorkerLedgerRecord, "adapter">): WorkerAdapter | undefined;
  visible(r: WorkerLedgerRecord | undefined): boolean;
  readonly operations: WorkerOperations;
}

function reportOf(r: WorkerLedgerRecord): WorkerReport {
  // R12-wire: a satellite worker's report names where it ran (one clean line, the place it was started with).
  const host = r.adapter === SATELLITE_ADAPTER ? satelliteRefOf(r)?.place.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim().slice(0, 200) : undefined;
  return { id: r.id, run: r.run, engine: r.engine, status: r.report.status ?? "failed", text: r.report.text ?? "", ...(host ? { host } : {}) };
}

export class WorkerLives {
  /** The run under way (or the latest, ended) on each worker. */
  lives = new Map<string, Live>();
  /** Reports the port queued: not handed over again until it begins or drops them. */
  queued = new Set<string>();
  /** Report turns under way (beginReport → finishReport), by task id: its run. */
  activeReports = new Map<string, number>();
  /** The synchronous port can call back into the core before returning its disposition. */
  private readonly delivering = new Set<WorkerLedgerRecord["report"]>();
  private reportRetryTimer: NodeJS.Timeout | null = null;
  /** app_progress: each worker's progress command. By worker, as it outlives a run that leaves a wait. */
  readonly progress = new Map<string, { saved: SavedProgress; stop: ProgressStop }>();

  constructor(private host: LivesHost) {}

  // The bridge: the names the moved bodies borrow from the core, one line each.
  private get options() { return this.host.options; }
  private get records() { return this.host.records; }
  private get closed() { return this.host.closingBy() !== undefined; }
  private get limit() { return this.host.limit(); }
  private get busy() { return this.host.busy(); }
  private save() { this.host.save(); }
  private now() { return this.host.now(); }
  private emit(item: HeadItem) { this.host.emit(item); }
  private adapterOf(r: Pick<WorkerLedgerRecord, "adapter">) { return this.host.adapterOf(r); }
  private visible(r: WorkerLedgerRecord | undefined): r is WorkerLedgerRecord { return this.host.visible(r); }

  // ------------------------------------------------------------------------------------------
  // Coordinator port callbacks

  /** The report still belongs to this coordinator and run at the point of dispatch. */
  private pendingReport(ref: ReportRef): WorkerLedgerRecord | undefined {
    const r = this.records.get(ref.id);
    if (this.closed || this.reportRetryTimer || !this.visible(r) || r.owner || r.run !== ref.run || r.report.state !== "pending"
      || r.status === "running" || r.cleanup === "pending" || r.report.attempts >= 2) return;
    return r;
  }

  private startReports(records: WorkerLedgerRecord[]) {
    for (const r of records) {
      this.queued.delete(r.id);
      r.report.state = "dispatching";
      this.activeReports.set(r.id, r.run);
    }
    this.save();
  }

  canReport(ref: ReportRef): boolean { return !!this.pendingReport(ref); }

  /** The report a coordinator without checkpoints has not been given yet, as the message that would have carried it. */
  unreadReport(r: WorkerLedgerRecord): string | undefined {
    return this.options.port.ack === "none" && !r.owner && r.status !== "running" && r.report.state === "pending"
      ? reportTag(reportOf(r), "none") : undefined;
  }

  beginReport(id: string, run: number): boolean {
    const r = this.pendingReport({ id, run });
    if (!r) return false;
    this.startReports([r]);
    return true;
  }

  /** Claim compatible durable reports together. A port with an inbox supplies the adjacent report IDs. */
  beginReportBatch(ref: ReportRef, queued?: ReadonlyMap<string, number>): WorkerReport[] {
    const first = this.pendingReport(ref);
    if (!first) return [];
    const batch = [first];
    if (this.canBatch(first)) {
      // Keep pathological reports from filling one provider request. The remainder stay pending.
      let size = this.reportBytes(first);
      for (const r of this.records.values()) {
        if (r === first || (queued ? queued.get(r.id) !== r.run : this.queued.has(r.id)) || !this.pendingReport(r)) continue;
        if (!this.canBatch(r)) break;
        size += this.reportBytes(r);
        if (size > 768 * 1024) break;
        batch.push(r);
      }
    }
    const reports = batch.map(reportOf);
    this.startReports(batch);
    return reports;
  }

  private reportBytes(r: WorkerLedgerRecord) {
    return Buffer.byteLength(JSON.stringify(reportTag(reportOf(r), this.options.port.ack)));
  }

  private canBatch(r: WorkerLedgerRecord) {
    return !r.startedBy && r.adapter !== "component-editor" && (this.options.canBatchReport?.(r) ?? true);
  }

  /** The app-message port needs a delivery receipt, with no coordinator checkpoint. */
  settleAppReports(reports: readonly ReportRef[], sent: boolean, retryDelayMs = 0) {
    const active: WorkerLedgerRecord[] = [];
    for (const { id, run } of reports) {
      if (this.activeReports.get(id) !== run) continue;
      this.activeReports.delete(id);
      const r = this.records.get(id);
      if (this.closed || !r || r.run !== run || r.report.state !== "dispatching") continue;
      active.push(r);
    }
    this.finishAppAttempts(active, sent, retryDelayMs);
  }

  private finishAppAttempts(records: WorkerLedgerRecord[], sent: boolean, retryDelayMs = 0) {
    if (!records.length) return;
    for (const { report } of records) {
      report.attempts += 1;
      report.state = sent ? "acknowledged" : report.attempts < 2 ? "pending" : "unresolved";
    }
    if (retryDelayMs > 0 && records.some(r => r.report.state === "pending")) {
      this.clearReportRetry();
      this.reportRetryTimer = setTimeout(() => {
        this.reportRetryTimer = null;
        this.redeliver();
      }, retryDelayMs).unref();
    }
    this.save();
    const unresolved = records.filter(r => r.report.state === "unresolved").map(({ id, run }) => ({ id, run }));
    if (unresolved.length) this.options.appReportsUnresolved?.(unresolved);
  }

  clearReportRetry() {
    if (this.reportRetryTimer) clearTimeout(this.reportRetryTimer);
    this.reportRetryTimer = null;
  }

  /** A report left in dispatch after stop/restart has used one of its two attempts. */
  private recoverAppReports() {
    if (this.closed || this.options.port.ack !== "none") return;
    const abandoned = [...this.records.values()].filter(r =>
      this.visible(r) && !r.owner && r.report.state === "dispatching" && this.activeReports.get(r.id) !== r.run);
    this.finishAppAttempts(abandoned, false);
  }

  /**
   * The turn that showed the report ended. Not completed: the hand-over is uncertain and stays so (never replayed
   * automatically; app_reconcile_report decides). Completed without a decision: shown once more, then unresolved.
   */
  finishReport(id: string, run: number, completed: boolean): void {
    if (this.activeReports.get(id) !== run) {
      // A continuation can still fail to start. Keep the first outcome for its rollback.
      const prior = this.lives.get(id)?.priorReport;
      if (prior?.run === run) prior.completed ??= completed;
      return;
    }
    this.activeReports.delete(id);
    const r = this.records.get(id);
    if (this.closed || !r || r.run !== run || r.report.state !== "dispatching") return;
    if (!completed) {
      // The ledger keeps the uncertain delivery for explicit reconciliation. Only its live turn ended.
      this.host.signal();
      return;
    }
    this.undecided(r);
  }

  /**
   * A hand-over whose outcome is unknown and that its coordinator cannot reconcile itself (Codex has no reconcile tool:
   * its report turn never started, or the app went away while it was being shown). It counts as one attempt without a
   * decision: shown once more, then unresolved. Never taken as acknowledged. False: no such uncertain report.
   */
  retryUncertain(id: string, run: number): boolean {
    const r = this.records.get(id);
    if (this.closed || !r || r.run !== run || r.report.state !== "dispatching" || this.activeReports.get(id) === run) return false;
    this.undecided(r);
    return true;
  }

  /** A delivery attempt that ended without the coordinator's decision: shown once more, then unresolved. */
  private undecided(r: WorkerLedgerRecord) {
    r.report.attempts += 1;
    if (r.report.attempts < 2) {
      r.report.state = "pending";
      this.save();
      this.deliver(r);
      return;
    }
    r.report.state = "unresolved";
    this.save();
    this.emit({ kind: "subagentEnded", id: r.id, status: "failed", summary: UNRESOLVED_REPORT });
  }

  /** Reports that did not reach the coordinator (it was busy, or the app stopped first): handed over again, once each. */
  redeliver(): void {
    this.recoverAppReports();
    for (const r of this.records.values()) if (this.visible(r) && !this.queued.has(r.id)) this.deliver(r);
  }

  /**
   * Every worker it runs or still owes a report to the coordinator, whoever owns it: the head stays awake for these. An
   * unresolved report is not one: the coordinator was shown it and decided nothing, and waiting would keep it awake for good.
   */
  get hostedLive(): string[] {
    return [...this.records.values()].filter((r) => {
      if (!this.visible(r)) return false;
      if (r.status === "running" || r.cleanup) return true;
      if (r.owner) return false;
      // A restored or interrupted dispatch has no turn left to wait for. Its report is still owed.
      if (r.report.state === "dispatching") return this.activeReports.get(r.id) === r.run;
      return reportOwed(r.report.state);
    }).map((r) => r.id);
  }

  /** What the coordinator still waits for (its own workers only): runs under way and reports it has not been shown or decided on (an unresolved one is not waited for). */
  get completionDependencies(): WorkerDependency[] {
    return [...this.records.values()].filter((r) => this.visible(r) && !r.owner).flatMap((r): WorkerDependency[] => {
      const task = typeof r.engineData.ownershipInstructions === "string" ? r.engineData.ownershipInstructions : r.instructions;
      if (r.status === "running" || r.cleanup === "pending" || (r.wait && !reportOwed(r.report.state)))
        return [{ id: r.id, run: r.run, task, state: "running", callback: "app_task_result", taskTruncated: false }];
      if (reportOwed(r.report.state))
        return [{ id: r.id, run: r.run, task, state: "reportQueued", callback: "app_task_result", ...(r.report.status ? { outcome: wireStatus(r.report.status) } : {}), taskTruncated: false }];
      return [];
    });
  }

  /** Workers at work now. */
  get running(): string[] { return [...this.records.values()].filter((r) => r.status === "running").map((r) => r.id); }

  // ------------------------------------------------------------------------------------------
  // Runs

  /**
   * Starts its next run (now, or when a slot frees). An error text: nothing started (a new worker is forgotten, a
   * follow-up undone).
   */
  launch(r: WorkerLedgerRecord, words: string, fresh: boolean, sameRun: boolean): Maybe<string | null> {
    const adapter = this.adapterOf(r)!;
    const before = structuredClone(r);
    const interruptedRun = !sameRun && before.adapter === "claude-process" && before.status === "interrupted" && before.report.state === "none"
      ? before.run : undefined;
    // Those already waiting go first if the limit was raised since (settings.json is read each time).
    this.startWaiting();
    // Counted before this worker is at work itself.
    const wait = !adapter.slotFree?.(r) && (adapter.needsSlot?.(r) ?? true) && this.busy >= this.limit;
    if (sameRun) r.segment = (r.segment ?? 0) + 1;
    else { r.run += 1; delete r.segment; }
    Object.assign(r, { status: "running", report: noReport(), runStartedAt: this.now(), endedAt: null });
    delete r.interruptedBy;
    delete r.engineData.stopped;
    // Only the wake ends a wait; any other run carries it. The wake's words are read at the run's end if the session
    // turns out to be gone, so the owner then gets what the check said.
    if (r.wait) r.engineData.outlivedWait = true;
    if (words.startsWith(WAIT_WAKE_LEAD)) { delete r.wait; r.engineData.waitWake = words; }
    this.queued.delete(r.id);
    const hadActiveReport = this.activeReports.get(r.id) === before.run;
    this.activeReports.delete(r.id);
    const live = this.newLive(r);
    if (sameRun) live.cut = before.report.text;
    if (!wait && hadActiveReport) live.priorReport = { run: before.run };
    if (wait) live.waiting = { words };
    this.save();
    if (wait) {
      this.opening(r, adapter, words, interruptedRun);
      this.emit({ kind: "subagentText", parent: r.id, text: `Waiting for a free worker slot (${this.limit} at work at once); it starts when another worker finishes.` });
      return null;
    }
    const undo = () => {
      if (this.lives.get(r.id) !== live || this.records.get(r.id) !== r) return;
      this.lives.delete(r.id);
      if (fresh) this.records.delete(r.id);
      else { Object.assign(r, before); r.engineData = before.engineData; if (before.segment === undefined) delete r.segment; }
      const prior = live.priorReport;
      if (prior) {
        if (prior.completed === true) { this.undecided(r); return; }
        if (prior.completed === undefined) this.activeReports.set(r.id, prior.run);
      }
      this.save();
    };
    return this.begin(r, live, adapter, words, true, undo, interruptedRun);
  }

  /** Calls the adapter's start; then the run's opening items (if `opening`) and the events it emitted meanwhile. */
  private begin(r: WorkerLedgerRecord, live: Live, adapter: WorkerAdapter, words: string, opening: boolean, undo: (() => void) | null, interruptedRun?: number): Maybe<string | null> {
    live.starting = true;
    const started = (): null => {
      delete live.priorReport;
      live.starting = false;
      const held = live.held;
      live.held = [];
      if (this.closed || live.done) return null;
      live.since = this.now();
      this.watch(r, live);
      // Identity first (a Claude session known up front shows in the opening items), then the run's own events.
      for (const event of held) if (event.type === "session" || event.type === "process") live.pipeline.feed(event);
      if (opening) this.opening(r, adapter, words, interruptedRun);
      for (const event of held) if (event.type !== "session" && event.type !== "process") this.onEvent(r.id, live, event);
      return null;
    };
    const failed = (error: unknown): string | null => {
      live.starting = false;
      live.held = [];
      const message = (error as Error)?.message || String(error);
      if (this.closed || live.done) return null;
      if (undo) { live.done = true; undo(); this.startWaiting(); return message; }
      // A run that waited for a slot was already shown at work: it fails like any run.
      live.pipeline.feed({ type: "end", end: { how: "error", finalText: null, error: `The worker could not start: ${message}`, detail: "start" } });
      return null;
    };
    let result: void | Promise<void>;
    try { result = adapter.start(r, words, live.handle); } catch (error) { return failed(error); }
    return result instanceof Promise
      ? Effect.runPromise(Effect.match(fromPromise(() => result), { onSuccess: started, onFailure: failed }))
      : started();
  }

  private opening(r: WorkerLedgerRecord, adapter: WorkerAdapter, words: string, interruptedRun?: number) {
    const runtime = adapter.runtime?.(r) ?? { reasoningEffort: null };
    for (const item of workerRunStarted({ id: r.id, engine: r.engine, name: shownName(r), ...(r.group ? { group: r.group } : {}), run: r.run, segment: r.segment, interruptedRun, conversationId: r.conversationId, ownerSessionId: this.options.ownerSessionId() }, words, runtime, adapter.subagentType))
      this.emit(item);
  }

  private newLive(r: WorkerLedgerRecord): Live {
    const run = r.run;
    const live = {} as Live;
    const current = () => this.records.get(r.id) === r && this.lives.get(r.id) === live;
    Object.assign(live, {
      run, approvals: new Map(), denied: 0, starting: false, held: [], done: false,
      handle: {
        workerId: r.id, run,
        emit: (event: WorkerEvent) => this.onEvent(r.id, live, event),
        setEngineData: (patch: Record<string, unknown>) => {
          if (!current() || this.closed) return;
          Object.assign(r.engineData, patch);
          this.save();
        },
      },
      pipeline: new RunPipeline(
        { workerId: r.id, run, segment: r.segment, engine: r.engine, conversationId: () => r.conversationId },
        (item) => this.emit(item),
        { control: (event) => this.control(r, live, event), ended: (end) => this.ended(r, live, end) },
      ),
    } satisfies Live);
    this.lives.set(r.id, live);
    return live;
  }

  onEvent(id: string, live: Live, event: WorkerEvent) {
    if (this.closed || this.lives.get(id) !== live || live.done) return;
    // Signs the worker itself is working (never the app's or the connection's: a steer, a lost link, usage, limits, a withdrawn card).
    if (!QUIET_EVENTS.has(event.type)) live.activeAt = this.now();
    if (event.type === "toolUse") live.step = event.title || event.tool;
    if (live.starting) { live.held.push(event); return; }
    live.pipeline.feed(event);
  }

  private control(r: WorkerLedgerRecord, live: Live, event: ControlEvent) {
    switch (event.type) {
      case "session":
        if (event.conversationId && event.conversationId !== r.conversationId) { r.conversationId = event.conversationId; this.save(); }
        return;
      case "process": {
        const started = event.started ?? (this.options.processStartTime ?? processStartTime)(event.pid);
        if (!started || !Number.isSafeInteger(event.pid) || event.pid <= 0) { this.options.log(`worker ${r.id}: no identity for process ${event.pid}`); return; }
        r.processes = [...r.processes, { pid: event.pid, started }].slice(-MAX_PROCESSES);
        this.save();
        return;
      }
      case "permission":
        if (live.approvals.has(event.nativeId)) { this.options.log(`worker ${r.id}: duplicate approval ${event.nativeId} ignored`); return; }
        if (live.approvals.size === 0) live.approvalSince = this.now();
        live.approvals.set(event.nativeId, structuredClone(event.input));
        this.emit({
          kind: "permission", requestId: workerRequestId(r.id, live.run, event.nativeId), tool: event.tool, summary: event.summary, input: { ...event.input }, workerId: r.id,
          ...(event.safetyCheck ? { safetyCheck: event.safetyCheck } : {}), ...(event.noAlways ? { noAlways: true } : {}), ...(event.fullPermission ? { fullPermission: true } : {}),
        });
        return;
      case "permissionCancelled":
        if (live.approvals.delete(event.nativeId)) this.emit({ kind: "permissionCancelled", requestId: workerRequestId(r.id, live.run, event.nativeId) });
        return;
    }
  }

  /**
   * (Re)starts the run's still-running clock: unless the run ends first, its owner gets the app's still-running note in
   * `STILL_RUNNING_MS`, then again every `STILL_RUNNING_MS` while the same run goes on. Never keeps the app alive.
   */
  watch(r: WorkerLedgerRecord, live: Live) {
    this.unwatch(live);
    if (this.options.watchRuns === false) return;
    live.still = setTimeout(() => {
      live.still = undefined;
      if (this.closed || this.records.get(r.id) !== r || this.lives.get(r.id) !== live || live.done || r.status !== "running" || r.run !== live.run) return;
      try { this.host.stillRunning(r, live); } catch (error) { this.options.log(`worker ${r.id}: still-running note failed: ${(error as Error).message}`); }
      this.watch(r, live);
    }, STILL_RUNNING_MS);
    live.still.unref?.();
  }

  /**
   * Stops the progress command of every worker with no run under way and no wait (`all`: of every worker). Asked at each
   * save of the records, so every way a run or a wait can end comes through here.
   */
  settleProgress(all = false) {
    for (const [id, { stop }] of this.progress) {
      const r = this.records.get(id);
      if (!all && r && (r.status === "running" || r.wait)) continue;
      this.progress.delete(id);
      void stop();
    }
  }

  unwatch(live: Live) {
    if (live.still) clearTimeout(live.still);
    live.still = undefined;
  }

  cancelApprovals(r: WorkerLedgerRecord, live: Live) {
    for (const nativeId of live.approvals.keys()) this.emit({ kind: "permissionCancelled", requestId: workerRequestId(r.id, live.run, nativeId) });
    live.approvals.clear();
    for (const resolve of live.asked?.values() ?? []) resolve(false);
    live.asked?.clear();
  }

  /** The engine ended the run: classified once; its report goes out (after the adapter's cleanup, if it has one). */
  private ended(r: WorkerLedgerRecord, live: Live, end: RunEnd) {
    live.done = true;
    this.unwatch(live);
    // Its conversation could not be opened again after the restart: the run is still the one the restart cut.
    const unresumed = end.unopened === true && live.cut !== undefined;
    const verdict = unresumed
      ? { status: "interrupted" as const, report: unresumedReport(end.error ?? "", live.cut ?? null), reason: "its conversation could not be opened after the restart" }
      : classifyRun(live.pipeline.facts({ stoppedByApp: false, interruptedBy: null, requireReply: true }));
    if (unresumed) r.interruptedBy = "restart";
    let text = (verdict.status === "done" || verdict.status === "failed" ? withDeniedNote(verdict.report, live.denied) : verdict.report).slice(0, REPORT_LIMIT);
    // A run woken from a wait that fails (its session is gone) still tells its owner what the check said.
    const woke = r.engineData.waitWake;
    delete r.engineData.waitWake;
    if (typeof woke === "string" && verdict.status === "failed") text = `${text}\n\n${woke}`.slice(0, REPORT_LIMIT);
    this.cancelApprovals(r, live);
    // A run that ended well with a wait it registered holds its report: the resumed run's report is the one its owner
    // reads. A run that only carried the wait reports as usual.
    const registered = !!r.wait && r.wait.run === r.run;
    const waiting = registered && verdict.status === "done";
    if (unresumed && registered) text = `${text}\n\n(It was waiting on "${r.wait!.label}": that check has ended too; the job itself may still be running.)`.slice(0, REPORT_LIMIT);
    if (r.wait && registered && !waiting) { this.options.waits?.cancel(r.wait.routine); delete r.wait; }
    else if (r.wait && !registered) text = `${text}\n\n(Still waiting on "${r.wait.label}": the app resumes this worker when its check reports.)`.slice(0, REPORT_LIMIT);
    Object.assign(r, { status: verdict.status, endedAt: this.now(), report: { state: waiting ? "none" : "pending", text, status: verdict.status, attempts: 0 } });
    this.options.log(`worker ${r.id} run ${r.run}: ${verdict.status} (${verdict.reason}; engine ${end.how}${end.detail ? ` ${end.detail}` : ""})`);
    const adapter = this.adapterOf(r);
    const cleanup = adapter?.cleanup;
    if (!cleanup) {
      this.save();
      this.reported(r);
      return;
    }
    r.cleanup = "pending";
    this.save();
    const work = this.cleanupResult(() => cleanup.call(adapter, r), (cleaned) => {
      if (this.lives.get(r.id) === live && this.settleCleanup(r, live.run, cleaned) && !this.closed) this.reported(r);
    });
    void this.host.operations.track(r.id, work).catch(() => {
      this.options.log(`worker ${r.id}: terminal cleanup could not be recorded`);
    });
  }

  /** A run's end is out: subagentEnded, the report's delivery, and a waiting run may take the slot. */
  private reported(r: WorkerLedgerRecord) {
    void sweepWorker(r.id); // What its commands left behind (process/leftovers.ts).
    this.emit({ kind: "subagentEnded", id: r.id, status: wireStatus(r.report.status ?? "failed"), summary: r.report.text ?? "" });
    this.deliver(r);
    this.startWaiting();
  }

  private cleanupFailed(r: WorkerLedgerRecord) {
    r.cleanup = "failed";
    r.recovery = "required";
    if (r.report.status && r.report.status !== "stopped" && r.report.status !== "interrupted") {
      r.report.status = "failed";
      r.report.text = r.report.text ? `${CLEANUP_FAILED_NOTE}\n${r.report.text}`.slice(0, REPORT_LIMIT) : CLEANUP_FAILED_NOTE;
    }
    this.save();
  }

  deliveringReport(r: WorkerLedgerRecord): boolean { return this.delivering.has(r.report); }

  deliver(r: WorkerLedgerRecord) {
    const disposition = r.report;
    if (this.closed || disposition.state !== "pending" || r.status === "running" || r.cleanup === "pending"
      || this.queued.has(r.id) || this.delivering.has(disposition)) return;
    const report = reportOf(r);
    if (r.owner) {
      // Another bot owns it: the app routes the report there (the coordinator never sees it).
      disposition.state = "routed";
      this.save();
      this.emit(ownedWorkerReport({ id: r.id, run: r.run, engine: r.engine, status: wireStatus(report.status), report: report.text }));
      return;
    }
    if (this.reportRetryTimer) return;
    const attempts = disposition.attempts;
    this.delivering.add(disposition);
    try {
      let taken: ReturnType<WorkerCoreOptions["port"]["deliver"]>;
      try { taken = this.options.port.deliver(report, reportTag(report, this.options.port.ack)); } catch {
        this.options.log(`worker ${r.id}: report delivery failed`);
        return;
      }
      // A port may begin a report turn or settle it synchronously. Its disposition takes precedence.
      if (this.closed || this.records.get(r.id) !== r || r.run !== report.run || r.report !== disposition || disposition.state !== "pending" || disposition.attempts !== attempts) return;
      if (taken === "queued") { this.queued.add(r.id); return; }
      if (taken !== "taken") return;
      disposition.attempts += 1;
      disposition.state = this.options.port.ack === "none" ? "acknowledged" : "delivered";
      this.save();
    } finally {
      this.delivering.delete(disposition);
    }
  }

  /** Stops its run: no report is made; its adapter ends the run's turn/process. */
  stop(r: WorkerLedgerRecord): Maybe<void> {
    const live = this.lives.get(r.id);
    const facts = live ? live.pipeline.facts({ stoppedByApp: true, interruptedBy: null, requireReply: true }) : { end: null, reply: "", stoppedByApp: true, interruptedBy: null, requireReply: true, failedTools: 0 };
    const verdict = classifyRun(facts);
    if (live) { live.done = true; live.waiting = undefined; this.unwatch(live); live.pipeline.flush(); this.cancelApprovals(r, live); }
    // Stopped, but not over until its processes are: no next run starts while they may still be alive.
    Object.assign(r, { status: "stopped", endedAt: this.now(), cleanup: "pending", report: { ...noReport(), text: verdict.report, status: "stopped" } });
    if (r.wait) { this.options.waits?.cancel(r.wait.routine); delete r.wait; }
    r.engineData.stopped = true;
    this.save();
    this.emit({ kind: "subagentEnded", id: r.id, status: wireStatus("stopped"), summary: verdict.report });
    return then(this.cleanUp(r, this.adapterOf(r)), () => { void sweepWorker(r.id, true); this.startWaiting(); });
  }

  /**
   * The adapter's cleanup of this run (`cleanup` is "pending" while it runs): cleared when it is done, failed when it
   * could not be. Its result belongs to the run it was started for, never to a later one.
   */
  cleanUp(r: WorkerLedgerRecord, adapter: WorkerAdapter | undefined): Maybe<void> {
    const run = r.run;
    const settle = (cleaned: boolean) => { this.settleCleanup(r, run, cleaned); };
    let stopped: Maybe<{ cleaned: boolean }>;
    try { stopped = adapter ? adapter.stop(r) : { cleaned: true }; } catch { stopped = { cleaned: false }; }
    // An adapter done at once settles it now (a follow-up right after the stop finds it clean).
    if (!(stopped instanceof Promise)) return settle(stopped?.cleaned === true);
    const pending = stopped;
    return Effect.runPromise(this.cleanupResult(() => pending, settle));
  }

  private cleanupResult(start: () => Promise<{ cleaned: boolean }>, settle: (cleaned: boolean) => void) {
    return Effect.match(fromPromise(start), {
      onSuccess: (result) => settle(result?.cleaned === true),
      onFailure: () => settle(false),
    });
  }

  private settleCleanup(r: WorkerLedgerRecord, run: number, cleaned: boolean): boolean {
    if (this.host.closingBy() === "restart" || this.host.cleanupWaitExpired()
      || this.records.get(r.id) !== r || r.run !== run || r.cleanup !== "pending") return false;
    if (cleaned) { delete r.cleanup; this.save(); }
    else this.cleanupFailed(r);
    return true;
  }

  /** The limit may have changed (Settings): waiting workers start if there is room now; none at work is stopped. */
  slotsChanged(): void { this.startWaiting(); }

  /** Workers waiting for a slot start, oldest first, while there is room. */
  private startWaiting() {
    if (this.closed) return;
    for (const r of this.records.values()) {
      if (this.busy >= this.limit) return;
      const live = this.lives.get(r.id);
      if (!live?.waiting || r.status !== "running" || live.done) continue;
      const { words } = live.waiting;
      live.waiting = undefined;
      const adapter = this.adapterOf(r);
      if (!adapter) { live.pipeline.feed({ type: "end", end: { how: "error", finalText: null, error: "This worker's engine is not available here.", detail: "start" } }); continue; }
      // Through the worker's one operation (a start may be asynchronous): still this run's when it begins, or nothing.
      void this.host.operations.exclusive(r.id, () => (!this.closed && this.records.get(r.id) === r && this.lives.get(r.id) === live && !live.done && r.status === "running"
        ? this.begin(r, live, adapter, words, false, null) : null), "wait");
    }
  }

  trim(making: string) {
    if (this.records.size <= MAX_WORKER_RECORDS) return;
    const kept = trimRecords([...this.records.values()], MAX_WORKER_RECORDS, (id) => { const live = this.lives.get(id); return id === making || (!!live && !live.done); });
    const keep = new Set(kept.map((r) => r.id));
    for (const id of [...this.records.keys()]) if (!keep.has(id)) { this.records.delete(id); this.lives.delete(id); }
  }
}
