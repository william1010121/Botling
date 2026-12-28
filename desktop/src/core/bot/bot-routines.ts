// BotRoutines (M7-S42): a bot's routines. `routines.cron`, the app-owned schedules (`scheduled-routines.json`), when each cron
// job last ran, its watch routines and their last runs; the clock's look (`checkRoutines`), what the app shows
// (`routinesView`), the app's own changes (`changeRoutine`, `routinesTool`) and what runs when a routine's time comes.
// It owns the eight fields below; `Bot` keeps a one-line delegate for every method and accessor of this class.
// The bridge block follows the convention of `context.ts` (M7-S41): one forwarder per name borrowed from `Bot`.
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../durable/atomic";
import { ContractError, type ResultOf, type RoutineView } from "../../contract";
import type { Bot } from "../bot";
import { isEngine, resolvePrimary, type Engine } from "../heads";
import {
  appRoutinesCall, CronSchedule, DAILY_SUMMARY, RoutineFile, routine, ScheduledRoutineStore, dueTime, fromRoutineRuns, legacyRoutineLines, routineDivider, routinePrompt,
  routineStatus, routineTitle, scheduledRoutine, type Routine, type ScheduledRoutine,
} from "../routines";
import { nextWaitState, WAIT_FULL_EVERY_MS, WAIT_RETRY_MS, waitPrompt, waitState, workerColdPrompt, workerWaitPrompt, type RoutineWait, type WaitOutcome } from "../routine-wait";
import type { WaitRequest } from "../worker-core";
import { fromRoutineLast, lastTime, type LastRun } from "../routine-last";
import { fromRoutineWatches, nextWatchState, runWatch, watchCommand, watchLine, watchPrompt, type WatchResult, type WatchState } from "../routine-watch";
import { fromSwiftDate as fromSwiftDateMs, newId, toSwiftDate, type ChatRecord } from "../store/records";
import type { BotStore } from "../store/bot-store";
import type { BotContext } from "./context";
import type { BotOptions } from "./types";
import { clip, iso, routinesKey } from "./view-functions";

/** After this many tries to hand a finished wait to a host that is not there, the bot is told alone. */
const WAIT_HANDOVER_TRIES = 3;
/** How much of the original task the cold-cache message carries. */
const COLD_TASK_SHOWN = 2_000;

/** What `BotRoutines` borrows from the `Bot` it belongs to: exactly these members. */
export type RoutinesHost = Readonly<Pick<Bot, "readOnly" | "problem" | "shuttingDown" | "notice" | "add" | "deliverTo"
  | "waitingWorker" | "wakeWorker" | "waitingTask" | "endWorkerWait" | "workerWaitChecked" | "waitingWorkers">> & {
  readonly workers: Pick<Bot["workers"], "workerJobFull">;
  readonly group: { prepareDelivery(...args: Parameters<Bot["group"]["prepareDelivery"]>): () => unknown };
};

export class BotRoutines {
  constructor(private readonly host: RoutinesHost, private readonly ctx: BotContext) {}

  // ---- Bridge: the names borrowed from the shared context and from the host (`RoutinesHost`), one line each ----
  private get options(): BotOptions { return this.ctx.options; }
  private get store(): BotStore { return this.ctx.store; }
  private get engine(): Engine { return this.ctx.engine; }
  private get owner(): Bot { return this.ctx.owner; }
  private get id() { return this.ctx.id; }
  private get profile() { return this.ctx.profile; }
  private get paths() { return this.ctx.paths; }
  private log(line: string) { this.ctx.log(line); }
  private get readOnly() { return this.host.readOnly; }
  private get problem() { return this.host.problem; }
  private get shuttingDown() { return this.host.shuttingDown; }
  private notice(text: string) { this.host.notice(text); }
  private add(record: ChatRecord) { this.host.add(record); }
  private deliverTo(...args: Parameters<RoutinesHost["deliverTo"]>) { return this.host.deliverTo(...args); }

  // ---- Moved from `Bot`: the fields it owns ----

  /** Its routines (the primary's): routines.cron, the app-owned schedules, when each cron job last ran. */
  private routineFile: RoutineFile | null = null;
  scheduledStore: ScheduledRoutineStore | null = null;
  private routineRuns: Record<string, number> = {};
  /**
   * The head that wrote a routines.cron line, by job id (bot.json `routineEngines`), so the line wakes that head. A line
   * carries no engine (the format stays crontab; Codex's lines are written by its workers or scripts), so the app notes
   * it when it first sees the line: the one head at work then (its turn under way or a worker of its running). None, or
   * more than one, or the main head: nothing is kept and the line wakes the main head (`mainHead`), as every line older than this does.
   */
  private routineEngines: Record<string, Engine> = {};
  /** Its watch routines' last runs (bot.json `routineWatches`, by routine id as the view gives it), and those running now. */
  private routineWatches: Record<string, WatchState> = {};
  /** When each prompt routine last ran, kept when it runs (bot.json `routineLast`, by routine id as the view gives it); a watch keeps its own. */
  private routineLast: Record<string, LastRun> = {};
  private watchesRunning = new Set<string>();
  /** When each wait's check past its deadline last started. Not kept: a start after the app was closed checks at once. */
  private waitLastChecks = new Map<string, number>();
  /** How often a worker's wait found its host not there to hand over to. */
  private waitHandoverTries = new Map<string, number>();
  private routineError: string | null = null;
  /** The error the clock last told in the chat: any read of the routines sets `routineError`, so it cannot be what says the notice was given. */
  private routineTold: string | null = null;
  /** What the app last showed of its routines (`routinesKey`), so a change to the files is shown once. */
  private routinesShown = "";

  /** Any crontab schedule, for plugins (`Bot.addRoutine(cron:task:)`); the same job twice is kept once. */
  addRoutine(cron: string, task: string): boolean {
    if (this.options.primary) return this.options.primary.addRoutine(cron, task);
    const words = task.trim();
    const schedule = CronSchedule.parse(cron);
    if (!schedule || !words || !this.routineFile || this.readOnly || this.profile.problem) return false;
    if (!this.routineFile.load().some((job) => job.schedule.text === schedule.text && job.task === words)) this.routineFile.add(routine(schedule, words));
    this.routinesChanged();
    return true;
  }

  /** routines.cron (made with the old bot.json routines, or the main bot's daily summary) and scheduled-routines.json beside it. */
  setUpRoutines() {
    const file = join(this.profile.folder, this.paths.routines);
    this.routineFile = new RoutineFile(file);
    this.scheduledStore = new ScheduledRoutineStore(join(dirname(file), "scheduled-routines.json"));
    const settings = this.store.loadSettings();
    this.routineRuns = fromRoutineRuns(settings.routineRuns);
    this.routineEngines = fromRoutineEngines(settings.routineEngines);
    this.routineWatches = fromRoutineWatches(settings.routineWatches);
    this.routineLast = fromRoutineLast(settings.routineLast);
    if (!this.readOnly && !this.profile.problem) {
      try {
        this.routineFile.create(legacyRoutineLines(settings.routines) ?? (this.profile.role === "main" ? [DAILY_SUMMARY] : []));
      } catch (error) {
        this.log(`routines.cron could not be made: ${(error as Error).message}`);
      }
    }
    // A snapshot from now on carries these, so the clock's first look tells only a change. A deferred
    // startup may have served one before they were read: then that first look tells them. Reading them
    // here must not take the clock's notice of a broken schedule file away.
    if (!this.options.deferStartup) {
      const error = this.routineError;
      this.routinesShown = routinesKey(this.routinesView());
      this.routineError = error;
    }
  }

  /** The store Codex's `app_routines` uses (null for a partner: its primary's). */
  get routineStorePath(): string | null {
    return (this.owner.routines.scheduledStore ?? null)?.file ?? null;
  }

  loadRoutines(): { jobs: Routine[]; scheduled: ScheduledRoutine[] } {
    const jobs = this.routineFile?.load() ?? [];
    let scheduled: ScheduledRoutine[] = [];
    try {
      scheduled = this.scheduledStore?.load() ?? [];
      this.routineError = null;
    } catch (error) {
      this.routineError = (error as Error).message;
    }
    return { jobs, scheduled };
  }

  /** What the app shows of its routines. */
  routinesView(now = Date.now()): ResultOf<"routines.list"> {
    if (this.options.primary) return this.options.primary.routines.routinesView(now);
    const { jobs, scheduled } = this.loadRoutines();
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    const views: RoutineView[] = scheduled.slice(-150).map((job) => {
      const schedule = job.kind === "once" ? iso(fromSwiftDateMs(job.at ?? 0))! : CronSchedule.parse(job.cron ?? "")?.description ?? job.cron ?? "";
      const status = routineStatus(job, now);
      let next: number | null = null;
      if (job.state === "pending") {
        if (job.kind === "once") next = fromSwiftDateMs(job.at ?? 0);
        else next = dueTime(job, now) ?? CronSchedule.parse(job.cron ?? "")?.nextTime(now, job.timezone) ?? null;
        // A wait is checked at its deadline too.
        if (job.wait && (next === null || fromSwiftDateMs(job.wait.until) < next)) next = fromSwiftDateMs(job.wait.until);
      }
      // A run from before the app kept its own record: a scheduled routine still says when it was last handed to the bot.
      const dispatched = job.dispatchedAt === undefined ? null : fromSwiftDateMs(job.dispatchedAt);
      return { id: job.id, kind: job.kind, task: clip(job.task, 2_000) ?? "", title: clip(routineTitle(job.task), 400) ?? "", schedule: clip(schedule, 400) ?? "", cron: job.kind === "once" ? null : clip(job.cron ?? "", 400) ?? null, timezone: job.timezone.slice(0, 100), status, next: iso(next), ...(job.wait ? this.waitView(job) : { ...this.lastView(job.id, job.task, dispatched), ...this.watchView(job.id, job.task) }) };
    });
    for (const job of jobs.slice(0, 50)) {
      views.push({
        id: `cron:${job.id}`.slice(0, 2_200), kind: "legacy", task: clip(job.task, 2_000) ?? "", title: clip(routineTitle(job.task), 400) ?? "",
        schedule: job.once ? "Once, at the next check" : clip(job.schedule.description, 400) ?? "", cron: job.once ? "@once" : clip(job.schedule.text, 400) ?? null, timezone: "system_local", status: job.enabled ? "enabled" : "paused",
        next: job.enabled ? iso(job.once ? now : job.schedule.nextTime(now, null)) : null, ...this.lastView(`cron:${job.id}`.slice(0, 2_200), job.task, null), ...this.watchView(`cron:${job.id}`.slice(0, 2_200), job.task),
      });
    }
    return { routines: views, error: this.routineError?.slice(0, 2_000) ?? null };
  }

  /** When a routine last ran and how that went, for its row: a watch's own last run, else when its prompt was last handed to the bot (`fallback`: a time the schedule file kept). */
  lastView(key: string, task: string, fallback: number | null): Pick<RoutineView, "lastRun" | "lastResult"> {
    const none = { lastRun: null, lastResult: null };
    if (watchCommand(task)) {
      const state = this.routineWatches[key];
      const at = state ? lastTime(state.lastRun) : null;
      return state && at ? { lastRun: at, lastResult: state.ok ? "ok" : "failed" } : none;
    }
    const last = Object.hasOwn(this.routineLast, key) ? this.routineLast[key]! : fallback === null ? null : { at: fallback, result: "sent" as const };
    const at = last ? lastTime(last.at) : null;
    return last && at ? { lastRun: at, lastResult: last.result } : none;
  }

  /** A watch routine's command and last run, for its row; nothing for a prompt routine. */
  watchView(key: string, task: string): Pick<RoutineView, "watch"> {
    const command = watchCommand(task);
    if (!command) return {};
    const state = this.routineWatches[key];
    return { watch: { command: clip(command, 2_000) ?? "", state: !state ? "never" : state.ok ? "ok" : "failing", lastRun: state ? new Date(state.lastRun).toISOString() : null, exit: state?.exit ?? null, timedOut: state?.timedOut ?? false } };
  }

  /** A wait routine's state, deadline and last check, for its row. */
  waitView(job: ScheduledRoutine): Pick<RoutineView, "lastRun" | "lastResult" | "wait"> {
    const wait = job.wait!;
    const lastCheck = wait.checkedAt === undefined ? null : lastTime(fromSwiftDateMs(wait.checkedAt));
    return {
      lastRun: lastCheck, lastResult: !lastCheck ? null : wait.result === "broken" || wait.result === "failed" ? "failed" : "ok",
      wait: {
        command: clip(watchCommand(job.task) ?? "", 2_000) ?? "", state: waitState(wait), until: lastTime(fromSwiftDateMs(wait.until)) ?? "", lastCheck,
        ...(wait.worker ? { worker: clip(wait.worker, 1_000) ?? "" } : {}), ...(wait.handover ? { handover: clip(wait.handover, 1_000) ?? "" } : {}),
      },
    };
  }

  routinesChanged(view = this.routinesView()) {
    this.routinesShown = routinesKey(view);
    this.options.emit({ type: "routines.updated", botId: this.id, ...view });
  }

  /** The app's own change to a routine (`app_routines`' operations); errors are the store's, as Codex sees them. */
  changeRoutine(args: Record<string, unknown>): ResultOf<"routines.change"> {
    if (this.options.primary) return this.options.primary.changeRoutine(args);
    if (!this.scheduledStore || this.readOnly) throw new ContractError("conflict", this.problem ?? "This bot's routines cannot be changed here.");
    try {
      this.scheduledStore.perform(args);
    } catch (error) {
      throw new ContractError("bad_request", (error as Error).message);
    }
    this.routinesChanged();
    return this.routinesView();
  }

  /** Codex changed its routines through `app_routines`: the app's view follows. */
  routinesEdited() {
    this.owner.routines.routinesChanged();
  }

  /**
   * A Claude or Antigravity head's `app_routines` (its botling MCP server): the same store and words as Codex's
   * (codex.ts `routinesTool`); a failure is thrown, so the model reads it as the tool's error.
   */
  routinesTool(args: Record<string, unknown>): Record<string, unknown> {
    const { payload, success } = appRoutinesCall(this.routineStorePath, args, this.engine);
    if (!success) throw new Error(String(payload.error));
    if (args.operation !== "list") this.routinesEdited();
    return payload;
  }

  /** A worker's app_wait, kept as a wait routine of this bot (the primary's store); its id. */
  createWorkerWait(engine: Engine, worker: { id: string; run: number }, request: WaitRequest, folder: string): string {
    if (this.options.primary) return this.options.primary.routines.createWorkerWait(engine, worker, request, folder);
    if (!this.scheduledStore || this.readOnly) throw new Error("This bot's routines cannot be changed here. Nothing is waiting.");
    const store = new ScheduledRoutineStore(this.scheduledStore.file, engine);
    const job = store.perform({
      // The line holds the approved command; a label with its own ": !…" must not stand in for it.
      operation: "create", kind: "wait", task: watchLine(request.label, request.command, "Wait"), command: request.command, cron: request.cron, until: new Date(request.until).toISOString(),
      worker: worker.id, ...(request.handover ? { handover: request.handover } : {}), request_id: `app-wait:${worker.id}:${newId()}`,
    });
    store.resumeWorker(String(job.id), folder);
    queueMicrotask(() => this.routinesChanged());
    return String(job.id);
  }

  /** Its worker no longer waits for it (another run, a cancel): the routine goes. */
  cancelWorkerWait(routine: string): void {
    if (this.options.primary) return this.options.primary.routines.cancelWorkerWait(routine);
    try {
      const job = this.scheduledStore?.load().find((candidate) => candidate.id === routine);
      if (job && (job.state === "pending" || job.state === "paused")) this.scheduledStore!.perform({ operation: "cancel", id: routine });
    } catch (error) { this.log(`worker wait ${routine}: ${(error as Error).message}`); }
  }

  /**
   * Both directions of a worker's wait, each tick: a routine whose worker moved on is cancelled, and a worker whose routine
   * was cancelled (or claimed by an app that went away before waking it) hands its owner what it had said.
   */
  private sweepWorkerWaits(scheduled: ScheduledRoutine[]) {
    if (this.routineError) return;
    const open = new Set<string>();
    for (const job of scheduled) {
      if (!job.wait?.resume) continue;
      // A wake cut off by the app going away (claimed, nobody at it): checked again while the worker still waits, else done.
      if (job.state === "claimed" && !this.watchesRunning.has(job.id)) {
        const state = this.host.waitingWorker(job.creatorEngine!, job.wait.worker!, job.id);
        if (state === "waiting" || state === "running") { this.scheduledStore!.unclaim(job.id); open.add(job.id); }
        else this.scheduledStore!.didDispatch(job.id, Date.now());
        continue;
      }
      if (job.state !== "pending" && job.state !== "paused") continue;
      open.add(job.id);
      if (!this.watchesRunning.has(job.id) && this.host.waitingWorker(job.creatorEngine!, job.wait.worker!, job.id) === "dropped") this.cancelWorkerWait(job.id);
    }
    for (const { engine, id, routine: waiting } of this.host.waitingWorkers()) {
      if (open.has(waiting) || this.watchesRunning.has(waiting)) continue;
      const ended = scheduled.some((job) => job.id === waiting && job.state === "fired");
      void this.host.endWorkerWait(engine, id, ended ? "The wait's check has ended, and you may already have been told of it; this is the report the worker had left."
        : "The wait was cancelled; the job itself may still be running.");
    }
  }

  /**
   * A worker's own wait ended: it is resumed. Past its cache window, or when it cannot be resumed, the bot is woken once
   * with what a fresh worker needs.
   */
  private async wakeWaitingWorker(job: ScheduledRoutine, command: string, wait: RoutineWait, why: WaitOutcome | "broken", result: WatchResult) {
    const title = routineTitle(job.task);
    const engine = job.creatorEngine ?? this.mainHead();
    const worker = wait.worker!;
    if (!this.scheduledStore!.recordCheck(job.id, wait, true)) return;
    const sent = await this.host.wakeWorker(engine, worker, job.id, workerWaitPrompt(title, command, wait, why, result));
    if (this.shuttingDown) return;
    if (sent === "busy") return this.scheduledStore!.unclaim(job.id);
    if (sent === "cold" || sent === "gone") {
      const message = sent === "cold" ? this.coldWaitMessage(engine, title, command, wait, why, result)
        : `Its session could not be resumed.\n${waitPrompt(title, command, wait, why, result)}`;
      // With the report it left, when its core still holds it; else the bot alone, as the coordinator's own wait does.
      if (!await this.host.endWorkerWait(engine, worker, message, job.id)) {
        // The core still holds the wait (its host did not start just now): try again at a later check, a few times.
        const state = this.host.waitingWorker(engine, worker, job.id);
        const tries = (this.waitHandoverTries.get(job.id) ?? 0) + 1;
        if ((state === "waiting" || state === "running") && tries < WAIT_HANDOVER_TRIES) {
          this.waitHandoverTries.set(job.id, tries);
          return this.scheduledStore!.unclaim(job.id);
        }
        this.add({ id: newId(), role: "divider", text: routineDivider(scheduledRoutine(job), result.ranAt), date: toSwiftDate(result.ranAt) });
        this.deliverTo(this.reachableHead(engine), message, null, { origin: "app", routine: true });
      }
    }
    this.waitHandoverTries.delete(job.id);
    this.scheduledStore!.didDispatch(job.id, result.ranAt);
  }

  /** The bot's message for a worker whose cache went cold; a long task is clipped, the whole of it kept beside the routines. */
  private coldWaitMessage(engine: Engine, title: string, command: string, wait: RoutineWait, why: WaitOutcome | "broken", result: WatchResult): string {
    const found = this.host.waitingTask(engine, wait.worker!);
    let task = found?.instructions ?? "(not kept)";
    if (task.length > COLD_TASK_SHOWN) {
      const file = join(dirname(this.scheduledStore!.file), `wait-task-${wait.worker}.md`);
      let rest = "the rest is in your app_handoff call for this task";
      try { writeFileAtomic(file, task); rest = `the whole task is in ${file}`; } catch (error) { this.log(`wait "${title}": task not kept: ${(error as Error).message}`); }
      task = `${task.slice(0, COLD_TASK_SHOWN)}… (clipped; ${rest})`;
    }
    return workerColdPrompt(title, command, wait, why, result, { id: wait.worker!, name: found?.name ?? title, group: found?.group, task });
  }

  /** `isDue`: its latest time today has passed and it has not run since; a job seen for the first time starts from now. */
  isDue(job: Routine, now: number): boolean {
    if (!job.enabled) return false;
    // A one-shot line runs at the first check that sees it (it is taken out of the file before it runs).
    if (job.once) return true;
    const last = this.routineRuns[job.id];
    if (last === undefined) {
      this.routineRuns[job.id] = toSwiftDate(now);
      this.saveRoutineRuns();
      const by = this.headAtWork();
      if (by) {
        this.routineEngines[job.id] = by;
        if (!this.readOnly) this.store.saveSetting("routineEngines", this.routineEngines);
      }
      return false;
    }
    const time = job.schedule.lastTimeToday(now, null);
    return time !== null && last < toSwiftDate(time);
  }

  /** The one head other than the main head at work now (`routineEngines`); undefined for none, several, or the main head. */
  private headAtWork(): Engine | undefined {
    const busy = this.ctx.members.filter((bot) => bot.working || bot.subagents.running.length > 0);
    return busy.length === 1 && busy[0]!.engine !== this.mainHead() ? busy[0]!.engine : undefined;
  }

  /** The main head the user chose (`resolvePrimary`): what a routine with no head of its own wakes, not the head the bot was created with. */
  private mainHead(): Engine {
    return resolvePrimary(this.owner.headsSettings, this.owner.group.appPrimary());
  }

  /** The head a routines.cron line wakes: the one that wrote it while this chat still has it, else the main head (undefined). */
  private cronHead(job: Routine): Engine | undefined {
    const by = job.once ? this.headAtWork() : Object.hasOwn(this.routineEngines, job.id) ? this.routineEngines[job.id] : undefined;
    return by && this.ctx.members.some((bot) => bot.engine === by) ? by : undefined;
  }

  /** The head a job of `engine`'s wakes: that one while this chat still reaches it, else the main head (as `cronHead`). */
  reachableHead(engine: Engine | undefined): Engine {
    return engine && this.ctx.allowsEngineRoute(engine) ? engine : this.mainHead();
  }

  /**
   * A one-time or recurring job left `claimed` with an engine this chat no longer reaches (refused before it was routed).
   * Whether that occurrence was sent cannot be told, so it is never sent again: a recurring job waits for its next time,
   * a one-time job is closed with a notice. A wait is checked and claimed differently and is left alone.
   */
  private releaseStuck(job: ScheduledRoutine) {
    if (job.state !== "claimed" || job.wait || !job.creatorEngine || this.ctx.allowsEngineRoute(job.creatorEngine)) return;
    if (this.scheduledStore!.release(job.id) === "cancelled") {
      this.notice(`Routines: "${routineTitle(job.task)}" was never confirmed as sent, so it was closed and not sent again. Create it again if you still need it.`);
    }
  }

  saveRoutineRuns() {
    if (!this.readOnly) this.store.saveSetting("routineRuns", this.routineRuns);
  }

  /**
   * The core's clock (every 15 s; 1.x's `Workspace.checkRoutines` every 30 s): routines.cron jobs that are due run;
   * app-owned schedules are claimed (written before dispatch) and run. Nothing runs while the bot is
   * read-only here or its folder is gone.
   */
  checkRoutines(now = Date.now()) {
    if (this.options.primary || this.shuttingDown || this.readOnly || this.problem || this.profile.problem || !this.routineFile) return;
    const before = this.routineError;
    const { jobs, scheduled } = this.loadRoutines();
    let ran = false;
    for (const job of jobs) {
      if (!this.isDue(job, now)) continue;
      if (job.once) {
        // Out of the file first: a line that is already gone (taken by an earlier check) never runs twice.
        let taken = false;
        try { taken = this.routineFile.takeOnce(job.id); } catch (error) { this.log(`routine ${job.id}: ${(error as Error).message}`); }
        if (!taken) continue;
        this.runRoutine(`cron:${job.id}`.slice(0, 2_200), job, now, this.cronHead(job));
        ran = true;
        continue;
      }
      this.routineRuns[job.id] = toSwiftDate(now);
      this.saveRoutineRuns();
      this.runRoutine(`cron:${job.id}`.slice(0, 2_200), job, now, this.cronHead(job));
      ran = true;
    }
    for (const job of scheduled) {
      try {
        this.releaseStuck(job);
        const early = this.checksEarly(job, now);
        if (dueTime(job, now) === null && !early) continue;
        if (job.wait) {
          // A worker's run still under way: its check waits for that run to end, its occurrence unused.
          if (job.wait.resume && this.host.waitingWorker(job.creatorEngine!, job.wait.worker!, job.id) === "running") continue;
          // A check still running is not started twice, and its occurrence is not used up.
          if (this.watchesRunning.has(job.id)) continue;
          // Past the deadline it stays due until it ends: a failed hand-over must not rerun the check on every tick.
          const late = fromSwiftDateMs(job.wait.until) <= now;
          if (late && now - (this.waitLastChecks.get(job.id) ?? -Infinity) < WAIT_RETRY_MS) continue;
          // An early check uses up no occurrence of the schedule.
          const claimed = early ? job : this.scheduledStore!.claimCheck(job.id, now);
          if (!claimed) continue;
          if (late) this.waitLastChecks.set(job.id, now);
          void this.startWait(claimed, now, early);
          continue;
        }
        const claimed = this.scheduledStore!.claim(job.id, now);
        if (!claimed) continue;
        this.runRoutine(job.id, scheduledRoutine(claimed), now, claimed.creatorEngine);
        this.scheduledStore!.didDispatch(job.id, now);
      } catch (error) {
        this.routineError = (error as Error).message;
        this.log(`routine ${job.id}: ${this.routineError}`);
      }
      ran = true;
    }
    this.sweepWorkerWaits(this.loadRoutines().scheduled);
    this.forgetWatches(jobs, scheduled);
    if (this.routineError && this.routineError !== this.routineTold) this.notice(`Routines: ${this.routineError}`);
    this.routineTold = this.routineError;
    // A job the bot wrote into routines.cron (or Codex's app_routines) shows in its chat without waiting for it to run.
    const view = this.routinesView(now);
    if (ran || this.routineError !== before || routinesKey(view) !== this.routinesShown) this.routinesChanged(view);
  }

  /**
   * A worker's wait whose job reads complete is checked about once a minute, between the times its schedule gives: the check
   * still says whether it is done. Not once a hand-over has failed, whose tries keep to the schedule, nor past the deadline.
   */
  private checksEarly(job: ScheduledRoutine, now: number): boolean {
    const wait = job.wait;
    if (!wait?.resume || job.state !== "pending" || dueTime(job, now) !== null || this.waitHandoverTries.has(job.id)) return false;
    if (wait.checkedAt !== undefined && now - fromSwiftDateMs(wait.checkedAt) < WAIT_FULL_EVERY_MS) return false;
    return this.host.workers.workerJobFull(job.creatorEngine ?? this.mainHead(), wait.worker!, job.id);
  }

  /** A routine whose time came: a watch's command runs in the app (the bot is woken only when it fails); any other is dispatched. */
  runRoutine(key: string, job: Routine, now: number, engine?: Engine) {
    const command = watchCommand(job.task);
    if (command) this.startWatch(key, job, command, engine);
    else {
      this.dispatchRoutine(job, now, this.reachableHead(engine));
      // A record that cannot be kept (a full disk) never disturbs the run itself: the routine was sent, the row only loses its time.
      try {
        this.routineLast[key] = { at: now, result: "sent" };
        if (!this.readOnly) this.store.saveSetting("routineLast", this.routineLast);
      } catch (error) { this.log(`routine last run not kept: ${(error as Error).message}`); }
    }
  }

  /**
   * Runs a watch's command in the bot's folder, without waking it (routine-watch.ts). A failure wakes it once per
   * failing streak (`nextWatchState`); a run still going when its next time comes is not started twice.
   */
  startWatch(key: string, job: Routine, command: string, engine?: Engine) {
    if (this.watchesRunning.has(key)) return;
    this.watchesRunning.add(key);
    const title = routineTitle(job.task);
    this.log(`watch "${title}" runs`);
    // Its group is in the process ledger while it runs: a start after the app died ends it (no run beside it).
    return runWatch(command, this.profile.folder, undefined, (pid, alive) => (alive ? this.options.ledger.record(pid) : this.options.ledger.forget(pid))).then((result) => {
      if (this.shuttingDown || this.readOnly) return;
      const previous = this.routineWatches[key];
      const { state, wake } = nextWatchState(previous, result);
      let dispatch: (() => void) | undefined;
      if (wake) {
        try {
          dispatch = this.host.group.prepareDelivery(this.reachableHead(engine), watchPrompt(title, command, result, state.failingSince), null, { origin: "app", routine: true });
        } catch (error) {
          // Nothing was handed to the router. Keep the streak, including its last actual attempt.
          state.wokeAt = previous?.wokeAt ?? null;
          this.log(`watch "${title}": ${(error as Error).message}`);
        }
      }
      this.routineWatches[key] = state;
      this.store.saveSetting("routineWatches", this.routineWatches);
      if (dispatch) {
        // Reserve before routing: a crash or exception after this point has uncertain delivery.
        this.add({ id: newId(), role: "divider", text: routineDivider(job, result.ranAt), date: toSwiftDate(result.ranAt) });
        dispatch();
      }
      this.routinesChanged();
    }).catch((error) => {
      this.log(`watch "${title}": ${(error as Error).message}`);
    }).finally(() => this.watchesRunning.delete(key));
  }

  /**
   * Runs a wait's check (routine-wait.ts). Done, failed or overdue wakes the bot once and ends the routine: it is `claimed`
   * before the hand-over, so a crash in between leaves `delivery_uncertain` and nothing is sent twice.
   */
  startWait(job: ScheduledRoutine, startedAt: number, early = false) {
    const command = watchCommand(job.task);
    if (!command || this.watchesRunning.has(job.id)) return;
    this.watchesRunning.add(job.id);
    const title = routineTitle(job.task);
    this.log(`wait "${title}" checks`);
    return runWatch(command, job.wait?.folder ?? this.profile.folder, undefined, (pid, alive) => (alive ? this.options.ledger.record(pid) : this.options.ledger.forget(pid))).then(async (result) => {
      if (this.shuttingDown || this.readOnly) return;
      // Read again: it may have been paused or cancelled while the check ran.
      const fresh = this.scheduledStore!.load().find((candidate) => candidate.id === job.id);
      if (!fresh?.wait || fresh.state !== "pending") return;
      let { wait, wake } = nextWaitState(fresh.wait, result, startedAt);
      // An early check that could not run is not one of the "in a row": a short outage is no nearer to broken for them.
      if (early && wait.result === "broken") {
        wait = { ...wait, broken: fresh.wait.broken, told: fresh.wait.told };
        wake = null;
      }
      if (fresh.wait.resume) {
        this.host.workerWaitChecked(fresh.creatorEngine ?? this.mainHead(), wait.worker!, job.id, result.ranAt, wait.result === "broken", result.output, command);
        if (wake) await this.wakeWaitingWorker(fresh, command, wait, wake, result);
        else this.scheduledStore!.recordCheck(job.id, wait);
        this.routinesChanged();
        return;
      }
      let dispatch: (() => void) | undefined;
      if (wake) {
        try {
          dispatch = this.host.group.prepareDelivery(this.reachableHead(fresh.creatorEngine), waitPrompt(title, command, wait, wake, result), null, { origin: "app", routine: true });
        } catch (error) {
          // Nothing was handed to the router: keep the check, not the wake, so a later one tries again.
          wait = { ...wait, told: fresh.wait.told, outcome: undefined };
          wake = null;
          this.log(`wait "${title}": ${(error as Error).message}`);
        }
      }
      const ends = !!wait.outcome;
      if (this.scheduledStore!.recordCheck(job.id, wait, ends) && dispatch) {
        this.add({ id: newId(), role: "divider", text: routineDivider(scheduledRoutine(fresh), result.ranAt), date: toSwiftDate(result.ranAt) });
        dispatch();
        if (ends) this.scheduledStore!.didDispatch(job.id, result.ranAt);
      }
      this.routinesChanged();
    }).catch((error) => {
      this.log(`wait "${title}": ${(error as Error).message}`);
    }).finally(() => this.watchesRunning.delete(job.id));
  }

  /** Drops what it kept of watches that are gone (not while the schedules cannot be read). */
  forgetWatches(jobs: Routine[], scheduled: ScheduledRoutine[]) {
    if (this.routineError) return;
    const live = new Set([...jobs.map((job) => `cron:${job.id}`.slice(0, 2_200)), ...scheduled.map((job) => job.id)]);
    const gone = Object.keys(this.routineWatches).filter((key) => !live.has(key) && !this.watchesRunning.has(key));
    if (gone.length) {
      for (const key of gone) delete this.routineWatches[key];
      if (!this.readOnly) this.store.saveSetting("routineWatches", this.routineWatches);
    }
    // A routine that is gone (a one-time `cron:` line leaves the file as it runs) loses its last-run record at the next look.
    const lost = Object.keys(this.routineLast).filter((key) => !live.has(key));
    if (lost.length) {
      for (const key of lost) delete this.routineLast[key];
      if (!this.readOnly) this.store.saveSetting("routineLast", this.routineLast);
    }
    const ids = new Set(jobs.map((job) => job.id));
    const unwritten = Object.keys(this.routineEngines).filter((id) => !ids.has(id));
    if (unwritten.length) {
      for (const id of unwritten) delete this.routineEngines[id];
      if (!this.readOnly) this.store.saveSetting("routineEngines", this.routineEngines);
    }
  }

  /** A divider with its time, then its prompt as a message nobody typed, to the selected head (`Bot.run`). */
  dispatchRoutine(job: Routine, now: number, engine: Engine) {
    this.add({ id: newId(), role: "divider", text: routineDivider(job, now), date: toSwiftDate(now) });
    const prompt = routinePrompt(job, this.profile.role);
    this.log(`routine "${routineTitle(job.task)}" runs`);
    this.deliverTo(engine, prompt, null, { origin: "app", routine: true });
  }
}

/** bot.json `routineEngines` as kept: job id → engine; anything else is dropped. */
export function fromRoutineEngines(value: unknown): Record<string, Engine> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, Engine] => isEngine(entry[1])));
}
