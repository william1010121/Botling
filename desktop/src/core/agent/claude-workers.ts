import type { ReportRef } from "../worker-core";
import { isTabTool, tabMcpTools, type TabMcpTool } from "../app-tools/tab-tools";
// Claude's app-managed workers (spec X, now the default): every Claude subagent is a worker of its own, a
// separate `claude -p` process with its own session, started and steered by the app through the same app tools
// Codex and Antigravity coordinators use (app_handoff, app_send_message, app_cancel_task). The coordinator's
// native Agent/Task tool is removed (head.ts `agentGuard`). Because a worker is its own process, the coordinator's
// Stop, sleep, model switch or restart never touch it; only `app_cancel_task`, the row's Stop or the app quitting do.
//
// `ClaudeWorkers` is a facade over the shared worker core (worker-core/, shared-core spec S1): the core holds the
// workers' state machine, text, end, report and approvals; this file keeps only what is Claude's (spec 4.2): the
// process (one ClaudeHead per worker, kept alive a while after a result, then `--resume` of its own session), agent
// definitions and model names, the settle wait for words steered into a run (command_lifecycle), and the process's
// running cost turned into spend. The bot injects its member's core (`core`: the member's worker ledger, importing
// claude-workers.json once, and its projections); the core's items go to the bot's `emit` (its one worker entry).
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { processStartTime } from "../process/kill-tree";
import { endTree, type TerminateResult } from "../process/tree";
import {
  ClaudeLegacyStore, HEAD_HANDOFF, WorkerCore,
  type HandoffRequest, type StartedBy, type WorkerCoreFactory, type WorkerCoreOptions, type RecoverResult, type RunHandle, type WorkerAdapter, type WorkerLedgerRecord,
} from "../worker-core";
import { isBotTool, type BotToolRunner } from "../bot-tools";
import { ClaudeStreamEvents } from "./claude-worker-events";
import { BACKGROUND_HOLDS_MS, MONITOR_HOLD_MS, clearApiRetry, clearHold, earlierReportText, monitorWakeGraceMs, nonEmpty, type Proc } from "./claude-worker-proc";
import { workerCacheUnlimited, workerCacheWindowMs } from "../../contract/worker-cache-window";
import type { HeadItem } from "./codex";
import { isHaikuModel } from "./engine-layer";
import type { AppToolSpec, HeadConfig, HeadHandlers } from "./head";
import { commandEnded, type StreamItem } from "./stream";
import { endedLines, endNotices, handLate, isHeldWake, type LateHost } from "./late-background";
import { neverFinishedNote, stillRunningNote, unreadWordsNote, workerEndedNote, workerLateNote } from "../prompt-arch/notes";
import type { WaitingOn } from "../worker-core/events";
import { backgroundOutputFile } from "../background-work";
import { CLAUDE_MODEL_HINT, isClaudeModel } from "../../contract/claude-model";
import { CLAUDE_WORKER_LIMIT_MAX } from "../../contract/views-settings";
import type { OrchestrationRules } from "../orchestration/default-rules";
import { pluginWorkerState, startPluginWorker, PLUGIN_STARTED } from "../orchestration/plugin-workers";
import { API_RETRY_NOTE, apiGaveUpText, apiRetryDelays, apiRetryText } from "../api-retry";
import type { WorkerHost, WorkerInfo, WorkerOwner, WorkerOwnerResult, WorkerSendResult } from "./workers";

import { CLAUDE_EFFORTS, claudeEffort, loadAgentDefinition, claudeWorkerEffort, claudeWorkerLaunch, claudeWorkerModel } from "./claude-worker-launch";

export {
  CLAUDE_APP_SERVER, CLAUDE_APP_TOOLS, CLAUDE_ROUTINE_TOOLS, CLAUDE_WORKER_TOOLS, CLAUDE_AGENT_GUARD, CLAUDE_WORKER_GUARD,
  CLAUDE_WORKER_POLICY, claudeWorkerPolicy, claudeEffort, loadAgentDefinition, type AgentDefinition,
} from "./claude-worker-launch";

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
  /** The bot tools (core/bot-tools.ts: the browser pane, the Note), answered by this bot; absent: they answer that they are not available. */
  browser?: BotToolRunner;
  home?: string;
  /** The core's log lines (a run's verdict, a failed delivery). */
  log?(line: string): void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Workers at work at once in their own `claude` processes, unless settings.json says otherwise (each process is a few hundred MB). */
export const DEFAULT_CLAUDE_WORKER_LIMIT = 4;
// Claude's prompt cache lasts 1 h, so a follow-up within the hour skips the process restart and finds the process still warm.
export const CLAUDE_WORKER_KEEP_ALIVE_MS = 50 * 60_000;

/** A Claude model's late-path window: the user's, else the keep-alive when they set nothing; null: they chose "none". */
export function claudeLateWindowMs(config: Readonly<Record<string, unknown>> | null | undefined, model: string | null): number | null {
  return workerCacheUnlimited(config, "claude", model) ? null : workerCacheWindowMs(config, "claude", model) ?? CLAUDE_WORKER_KEEP_ALIVE_MS;
}

/** How many workers may be at work at once, from settings.json's `claudeWorkerLimit` (unset or invalid: the default; never above `CLAUDE_WORKER_LIMIT_MAX`). */
export const workerLimit = (wanted = DEFAULT_CLAUDE_WORKER_LIMIT) =>
  (Number.isSafeInteger(wanted) && wanted >= 1 ? Math.min(wanted, CLAUDE_WORKER_LIMIT_MAX) : DEFAULT_CLAUDE_WORKER_LIMIT);


/** What the Claude adapter needs of the bot (ClaudeWorkersOptions without the journal and the coordinator). */
export type ClaudeAdapterOptions = Pick<ClaudeWorkersOptions,
  "base" | "cwd" | "subagentModel" | "subagentEffort" | "rules" | "pluginDirs" | "processStarted" | "keepAliveMs" | "keepAliveFor" | "lateWindowFor"
  | "settleMs" | "home" | "extraDirs" | "siteToolsFolder" | "browser" | "shotCommand" | "coordinatorName" | "tabTools" | "workerTools">;

/**
 * The Claude engine adapter (shared-core spec 4.1, the Claude row of 4.2): one `claude` process per worker, its
 * stream items translated into WorkerEvents on the run's handle.
 */
export class ClaudeWorkerAdapter implements WorkerAdapter {
  readonly kind = "claude-process" as const;
  readonly engine = "claude" as const;
  readonly steersRunning = true;
  private procs = new Map<string, Proc>();
  private closed = false;
  /** app_notify_owner from a worker's process (its core's `notifyOwner`, set by the facade once the core exists). */
  notify?: (id: string, args: Record<string, unknown>) => unknown;
  /** app_wait from a worker's process: the CLI asked the user about the call itself (it is not pre-allowed). */
  wait?: (id: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Where a background command's late end goes (the core; set by the facade once it exists). */
  host?: LateHost;

  constructor(private options: ClaudeAdapterOptions, private factory: (config: HeadConfig, handlers: HeadHandlers) => ClaudeWorkerHead) {}

  private procOf(id: string): Proc {
    let proc = this.procs.get(id);
    if (!proc) { proc = { queued: new Map(), stream: new ClaudeStreamEvents(), background: new Map(), foreground: new Map(), commands: new Set(), late: [], owed: new Set() }; this.procs.set(id, proc); }
    return proc;
  }

  private definition(type: string | null) {
    return loadAgentDefinition(type, this.options.cwd(), { home: this.options.home, pluginDirs: this.options.pluginDirs?.() ?? [] });
  }

  /** Its definition and model are checked before anything is recorded; its session id is chosen now (`--session-id`). */
  prepare(request: HandoffRequest) {
    const definition = this.definition(request.type);
    if (definition && "error" in definition) throw new Error(definition.error);
    if (request.model && !request.advertisedModel && request.model !== "fable" && request.model !== "default" && !isClaudeModel(request.model)) throw new Error(`Unknown model "${request.model}": ${CLAUDE_MODEL_HINT}.`);
    // An effort Claude does not take is not used (the worker runs at the one it would have had); the handoff says so.
    const wanted = typeof request.args.effort === "string" && request.args.effort.trim() ? request.args.effort.trim() : null;
    const effort = claudeEffort(wanted) ?? (wanted ? null : definition?.effort ?? null);
    const ignored = [...(wanted && !claudeEffort(wanted) ? [wanted] : []), ...(!wanted && definition?.effortIgnored ? [definition.effortIgnored] : [])];
    // `artifact: true` designates a worker that keeps the Artifact tool when workers have none (engine layer). Only a haiku one: the model is
    // the handoff's, else its definition's, else the bot's subagent model (what `model()` would pick), and nothing else is substituted.
    const artifact = request.args.artifact === true;
    if (artifact && !isHaikuModel(request.model ?? definition?.model ?? this.options.subagentModel())) throw new Error('artifact: true is only for a haiku worker: also give model: "haiku". Nothing was started.');
    return { engineData: { ...(request.args[PLUGIN_STARTED] === true ? { pluginStarted: true } : {}), ...(artifact ? { artifact: true } : {}), sessionId: randomUUID(), sessionStarted: false, model: request.model ?? definition?.model ?? null, effort, ...(ignored.length ? { effortIgnored: ignored } : {}) } };
  }

  /** A run into its kept-alive process takes no slot. */
  needsSlot(r: Readonly<WorkerLedgerRecord>) { return !this.procs.get(r.id)?.head?.running; }

  runtime(r: Readonly<WorkerLedgerRecord>) {
    const proc = this.procs.get(r.id);
    const base = proc?.opening?.run === r.run ? proc.opening.base : proc?.head?.running ? null : this.options.base();
    // A run into the kept-alive process goes on with the model and effort that process started with.
    if (!base && proc?.head?.running) return { reasoningEffort: proc.effort ?? null, model: proc.model ?? claudeWorkerModel(this.options, r, null) };
    return { reasoningEffort: claudeWorkerEffort(this.options, r, base), model: claudeWorkerModel(this.options, r, base) };
  }

  /** Sends a run's first words: into its kept-alive process, or a new one (`--resume` once its session exists). */
  start(r: Readonly<WorkerLedgerRecord>, words: string, run: RunHandle) {
    const proc = this.procOf(r.id);
    if (proc.keepAlive) { clearTimeout(proc.keepAlive); proc.keepAlive = undefined; }
    clearApiRetry(proc);
    proc.apiRetries = 0;
    const sessionId = nonEmpty(r.engineData.sessionId) ?? r.conversationId ?? r.id;
    if (proc.head?.running && proc.finishing === proc.head) {
      // Its input is closed (it went to sleep) but it lives on until its background work ends: words written now are
      // lost. They wait, shown as waiting, and go into a new process on its session once this one has ended.
      Object.assign(proc, { run: undefined, record: r, opening: { run: run.run, base: null }, pendingResult: undefined, carried: undefined, capped: undefined });
      proc.held = { run, record: r, words: [words], since: Date.now() };
      run.emit({ type: "session", conversationId: sessionId });
      run.emit({ type: "waitingOn", on: this.waitingOn(proc) });
      return;
    }
    if (proc.head?.running) {
      Object.assign(proc, { run, record: r, opening: { run: run.run, base: null }, pendingResult: undefined, carried: undefined, capped: undefined, late: [] });
      proc.stream.newRun();
      proc.queued.clear();
      run.emit({ type: "session", conversationId: sessionId });
      proc.head.send(words, randomUUID());
      return;
    }
    this.spawn(proc, r, words, run, sessionId);
  }

  /** A new process for the run (`--resume` once its session exists), sent the run's first words. */
  private spawn(proc: Proc, r: Readonly<WorkerLedgerRecord>, words: string, run: RunHandle, sessionId: string) {
    // Never two processes on one session: an earlier tree must be gone first (a leader that exited may leave children).
    if (proc.tree && proc.tree.gone?.() === false) throw new Error("This worker's earlier process is still ending; try again in a moment.");
    const base = this.options.base();
    if (!base) throw new Error("Workers cannot start now: this bot's Claude head is unavailable.");
    const config = claudeWorkerLaunch(this.options, r, base, sessionId);
    const tabInventory = JSON.stringify(tabMcpTools(this.options.tabTools?.(), true));
    const handlers: HeadHandlers = {
      onItem: (item) => this.onItem(r.id, head, item), onExit: (exit) => this.onExit(r.id, head, exit),
      onBackgroundWake: (prompt) => this.backgroundWake(r.id, head, prompt),
      lateBackground: () => !!this.host && proc.head === head && this.window(proc) !== null,
      onAppTool: async (name, args) => {
        if (isBotTool(name)) {
          if (isTabTool(name) && (proc.head !== head || !proc.run || proc.record?.startedBy ||
              JSON.stringify(tabMcpTools(this.options.tabTools?.(), true)) !== tabInventory)) throw new Error("The worker’s tab tools are no longer current.");
          if (!this.options.browser) throw new Error("That tool is not available here.");
          return this.options.browser(name, args, "worker");
        }
        const tool = name === "app_notify_owner" ? this.notify : name === "app_wait" ? this.wait : undefined;
        if (!tool) throw new Error(`Unknown app tool ${name}.`);
        if (this.procs.get(r.id)?.head !== head) throw new Error("This worker's run is not under way: say it in your final report instead.");
        return tool.call(this, r.id, args);
      },
    };
    const head: ClaudeWorkerHead = this.factory(config, handlers);
    head.start();
    Object.assign(proc, { head, tree: head, run, record: r, effort: config.effort ?? null, model: config.model ?? null, opening: { run: run.run, base }, pendingResult: undefined, carried: undefined, capped: undefined, finishing: undefined, finishingSince: undefined });
    proc.background.clear();
    proc.foreground.clear();
    proc.monitorCalls?.clear();
    proc.commands.clear();
    proc.late = [];
    proc.stream.newProcess();
    proc.queued.clear();
    run.emit({ type: "session", conversationId: sessionId });
    if (head.pid > 0) {
      try { this.options.processStarted?.(head.pid); } catch { /* the ledger is best effort here; the core records its identity */ }
      run.emit({ type: "process", pid: head.pid });
    }
    head.send(words, randomUUID());
  }

  /**
   * The bot's allow rules changed (the user took one back): every live process gets the list as it is now. A process of
   * a plugin's worker has none and gets none.
   */
  allow(rules: string[]) {
    for (const proc of this.procs.values()) {
      if (proc.head?.running && proc.record?.engineData.pluginStarted !== true) proc.head.allow?.(rules);
    }
  }

  steer(r: Readonly<WorkerLedgerRecord>, words: string): boolean {
    const proc = this.procs.get(r.id);
    if (proc?.held) {
      proc.held.words.push(words);
      proc.held.run.emit({ type: "waitingOn", on: this.waitingOn(proc) });
      return true;
    }
    if (!proc?.run || !proc.head?.running || proc.finishing === proc.head) return false;
    // Words while it waits to try again after an API error: they go on with the turn in its place.
    if (proc.apiRetry) { clearApiRetry(proc); proc.run.emit({ type: "waitingOn", on: null }); }
    const uuid = randomUUID();
    proc.queued.set(uuid, words);
    // The words wake it anyway: ends held for its report go with them.
    if (proc.late.length) { words = `${workerEndedNote(proc.late.join("\n"))}\n\n${words}`; proc.late = []; this.watch(r.id, proc); }
    // The words are read when the tool call under way returns: a foreground command goes to the background first.
    for (const command of proc.foreground.values()) proc.head.background?.(command.toolUseId);
    proc.head.send(words, uuid);
    return true;
  }

  /**
   * Its background work that still holds its report back (a Monitor or a background command, started less than the cap and a
   * minute ago), the oldest first. A command holds it too (2026-11-22): its end wakes the model in the same process, and a
   * report that had gone out before left that turn with no run to take it.
   */
  private liveMonitors(proc: Proc) {
    const now = Date.now();
    return [...proc.background.values()].filter((task) => (task.kind === "monitor" || task.kind === "command") && now - task.since < MONITOR_HOLD_MS).sort((a, b) => a.since - b.since);
  }

  /** The turn's report is kept back: the run stays at work and its row says "Monitor running" (or names the background command). */
  private holdForMonitor(proc: Proc, result: Extract<StreamItem, { kind: "result" }>) {
    proc.queued.clear();
    proc.apiRetries = 0;
    // A turn that began while an API retry waited (a Monitor's event) ended well: no try is owed any more.
    clearApiRetry(proc);
    const hold = proc.monitorHold ?? (proc.monitorHold = { result });
    hold.result = result;
    hold.turn = false;
    this.monitorChanged(proc);
  }

  /** A Monitor started or ended while a report waits for it: say so, and arm what lets the report go. */
  private monitorChanged(proc: Proc) {
    const hold = proc.monitorHold, run = proc.run;
    if (!hold || !run) return;
    // The oldest Monitor's cap has run out: the report is let go (only the turn under way is awaited); a Monitor that
    // lives or starts now does not hold it again, and its row does not say "Monitor running" for it.
    if (proc.capped) return;
    const live = this.liveMonitors(proc)[0];
    // A Monitor lives: its row says so, and the report goes out at the latest when the oldest one's cap runs out. None
    // lives: the Monitor's wake turn is on its way; if it never starts, the report goes out after the grace.
    this.armHold(proc, run, live ? "cap" : "grace", live ? Math.max(0, live.since + MONITOR_HOLD_MS - Date.now()) : monitorWakeGraceMs());
    run.emit({ type: "waitingOn", on: live ? { kind: live.kind === "monitor" ? "monitorRunning" : "command", title: live.title, since: live.since, queued: 0, ...(live.outputFile ? { outputFile: live.outputFile } : {}) } : null });
  }

  /** The held report goes out when `wait` is over, unless a turn is under way by then: that turn's own result ends the run. */
  private armHold(proc: Proc, run: RunHandle, on: "cap" | "grace", wait: number) {
    const hold = proc.monitorHold;
    if (!hold) return;
    if (hold.timer) clearTimeout(hold.timer);
    hold.on = on;
    hold.timer = setTimeout(() => {
      const held = proc.monitorHold;
      if (proc.run !== run || !held) return;
      if (held.turn && proc.head?.running && !this.closed) {
        // The cap ran out under a turn: the grace, and that turn's result ends the run whatever Monitors live by then.
        if (held.on === "cap") proc.capped = true;
        this.armHold(proc, run, "grace", monitorWakeGraceMs());
        return;
      }
      this.end(proc, run, held.result, true);
    }, wait);
    hold.timer.unref?.();
  }

  private waitingOn(proc: Proc): WaitingOn {
    const queued = proc.held?.words.length ?? 0;
    const task = [...proc.background.values()].sort((a, b) => a.since - b.since)[0];
    return task ? { ...task, queued } : { kind: "process", title: "", since: proc.finishingSince ?? proc.held?.since ?? Date.now(), queued };
  }

  /** The late path's window for `proc`'s model; null: off, and a command's end is left to claude as before. */
  private window(proc: Proc): number | null {
    let configured: number | null = null;
    const of = this.options.lateWindowFor ?? this.options.keepAliveFor;
    try { configured = of?.(proc.model ?? null) ?? null; } catch { configured = null; }
    return configured !== null && Number.isFinite(configured) && configured > 0 ? configured : null;
  }

  private commandTitles(proc: Proc): string[] {
    return [...proc.background.values()].filter((task) => task.kind !== "agent").map((task) => task.title);
  }

  /** Tells the core what it would lose if the app went away now (only with the late path on). */
  private watch(id: string, proc: Proc) {
    if (!this.host || this.closed) return;
    const watched = this.window(proc) === null ? null : { running: this.commandTitles(proc), ended: [...proc.late, ...proc.owed] };
    const key = watched && (watched.running.length || watched.ended.length) ? JSON.stringify(watched) : undefined;
    if (key === proc.watched) return;
    proc.watched = key;
    this.host.watching(id, key ? watched : null);
  }

  /** `ended` of a run that is over: the worker takes it (inside its window) or its owner does, once. */
  private handOn(id: string, proc: Proc, ended: string, cold: boolean, resume: boolean) {
    const r = proc.record, host = this.host;
    if (!r || !host) return;
    proc.owed.add(ended);
    this.watch(id, proc);
    const worker = { id, name: r.name, group: r.group, task: r.instructions };
    // An offer can be held up (a report in line, a wait): by then the cache may be cold.
    const warm = () => Date.now() - (proc.idleSince ?? 0) <= (this.window(proc) ?? 0);
    handLate(host, id, (stopped) => workerLateNote(worker, ended, cold, stopped),
      resume ? () => (warm() ? workerEndedNote(ended) : undefined) : undefined,
      () => this.closed, () => { proc.owed.delete(ended); this.watch(id, proc); });
  }

  /**
   * claude is about to wake this worker for a background command's end. false: it runs as before (a turn is under way or
   * coming, or the end is inside the cache window of a report still held). true: blocked, and the app hands the end on.
   */
  private backgroundWake(id: string, head: ClaudeWorkerHead, prompt: unknown): boolean {
    const proc = this.procs.get(id);
    if (!proc || proc.head !== head || this.closed || !this.host) return false;
    const notices = endNotices(prompt);
    if (!notices?.every((notice) => proc.commands.has(notice.id))) return false;
    for (const notice of notices) proc.commands.delete(notice.id);
    const window = this.window(proc), run = proc.run, held = proc.monitorHold;
    if (window === null || proc.queued.size || proc.held || proc.apiRetry || (run && (!held || held.turn))) return false;
    const cold = Date.now() - (proc.idleSince ?? 0) > window;
    if (run && !cold) return false;
    const ended = notices.map((notice) => endedLines(notice.summary, notice.outputFile)).join("\n");
    // Its report is still held: the blocked turn's empty result (onItem) sends it, or waits for the other commands.
    if (run) { proc.late.push(ended); this.watch(id, proc); return true; }
    // After the hook's answer is written: a resumed run's words follow it.
    queueMicrotask(() => this.handOn(id, proc, ended, cold, !cold));
    return true;
  }

  /** How long `proc` stays after a result: its model's worker cache window when one is set, else `keepAliveMs` (default 50 minutes). */
  private keepAliveMs(proc: Proc): number {
    let configured: number | null = null;
    try { configured = this.options.keepAliveFor?.(proc.model ?? null) ?? null; } catch { configured = null; }
    return configured !== null && Number.isFinite(configured) && configured > 0 ? configured : this.options.keepAliveMs ?? CLAUDE_WORKER_KEEP_ALIVE_MS;
  }

  private keepAlive(proc: Proc, head: ClaudeWorkerHead) {
    proc.keepAlive = setTimeout(() => {
      proc.keepAlive = undefined;
      if (proc.head !== head || proc.run || proc.held) return;
      const now = Date.now();
      if ([...proc.background.values()].some((task) => now - task.since < BACKGROUND_HOLDS_MS)) { this.keepAlive(proc, head); return; }
      proc.finishing = head;
      proc.finishingSince = now;
      head.finish();
    }, this.keepAliveMs(proc));
    proc.keepAlive.unref?.();
  }

  private onItem(id: string, head: ClaudeWorkerHead, item: StreamItem) {
    const proc = this.procs.get(id);
    if (!proc || proc.head !== head || this.closed) return;
    // A blocked background notice ends in an empty result of its own: no turn ran, so it ends no run.
    if (item.kind === "result" && isHeldWake(item.text)) {
      const hold = proc.monitorHold, run = proc.run;
      if (!hold || !run) return;
      hold.turn = false;
      if (proc.late.length && !this.liveMonitors(proc).length) this.end(proc, run, hold.result, true);
      else this.monitorChanged(proc);
      return;
    }
    if (item.kind === "result") proc.idleSince = Date.now();
    if (item.kind === "toolUse" && item.tool === "Monitor" && !item.parent) (proc.monitorCalls ??= new Set()).add(item.id);
    if (item.kind === "shellStarted") {
      proc.foreground.set(item.taskId, { toolUseId: item.id, title: item.description });
      // Words still unread: they came before claude could move this command, or it started after them.
      if (proc.queued.size) head.background?.(item.id);
      return;
    }
    if (item.kind === "toolResult" || item.kind === "subagentEnded") {
      for (const [task, command] of proc.foreground) if (command.toolUseId === item.id) proc.foreground.delete(task);
    } else if (item.kind === "result") proc.foreground.clear();
    if (item.kind === "shellMoved") {
      // From here on it is background work like a command started there: it holds the report until it ends.
      const command = proc.foreground.get(item.taskId);
      if (!command) return;
      proc.foreground.delete(item.taskId);
      item = { kind: "backgroundStarted", id: command.toolUseId, description: command.title, monitor: false };
    }
    if (item.kind === "backgroundStarted") {
      const monitor = item.monitor || proc.monitorCalls?.has(item.id) === true;
      proc.background.set(item.id, { kind: monitor ? "monitor" : "command", title: item.description, since: Date.now() });
      proc.commands.add(item.id);
      this.watch(id, proc);
      this.monitorChanged(proc);
    }
    else if (item.kind === "subagentStarted" && item.background) proc.background.set(item.id, { kind: "agent", title: item.description, since: Date.now() });
    else if (item.kind === "subagentEnded") {
      const gone = proc.background.get(item.id);
      if (proc.background.delete(item.id)) {
        if (proc.held) proc.held.run.emit({ type: "waitingOn", on: this.waitingOn(proc) });
        if (gone?.kind === "monitor" || gone?.kind === "command") { this.watch(id, proc); this.monitorChanged(proc); }
      }
    }
    if (item.kind === "toolResult") {
      const task = proc.background.get(item.id), file = item.launch?.outputFile ?? backgroundOutputFile(item.output);
      // Named only now: a row already saying what it waits for (a wake-up turn's command) is told again, with the file.
      if (task && file && task.outputFile !== file) { task.outputFile = file; if (task.kind !== "agent") this.monitorChanged(proc); }
    }
    if (proc.monitorHold && (item.kind === "init" || item.kind === "delta" || item.kind === "textBlock" || item.kind === "assistantText" || item.kind === "toolUse" || item.kind === "toolResult")) proc.monitorHold.turn = true;
    const run = proc.run;
    if (item.kind === "init") {
      const data = proc.record?.engineData;
      if (!run || !item.sessionId || !UUID.test(item.sessionId)) return;
      if (data?.sessionStarted !== true || data.sessionId !== item.sessionId) run.setEngineData({ sessionStarted: true, sessionId: item.sessionId });
      run.emit({ type: "session", conversationId: item.sessionId });
      return;
    }
    if (!run) {
      // A kept-alive process between runs: an approval it asks has nobody to answer it.
      if (item.kind === "permission") head.answer(item.requestId, false, item.input, "Not now: this worker's run has ended.");
      return;
    }
    const event = proc.stream.event(item);
    if (event) { run.emit(event); return; }
    switch (item.kind) {
      case "command":
        // Its end with no "started": read into the turn under way, before that turn's result (nothing more to wait for).
        if (commandEnded(item.state)) { proc.queued.delete(item.id); return; }
        if (item.state !== "started" || !proc.queued.delete(item.id)) return;
        // "started" after the turn's result: a turn of its own (init follows), the run goes on until its result.
        // Before the result it was read into the turn under way (no init, no result of its own): nothing more to wait for.
        if (proc.pendingResult) { clearTimeout(proc.settle); proc.settle = undefined; proc.pendingResult = undefined; }
        return;
      case "result":
        if (proc.queued.size) {
          // A follow-up sent during this turn was either read into it or gets a turn of its own right after.
          proc.pendingResult = item;
          proc.settle = setTimeout(() => {
            proc.settle = undefined;
            const result = proc.pendingResult;
            proc.pendingResult = undefined;
            proc.queued.clear();
            if (result) this.end(proc, run, result);
          }, this.options.settleMs ?? 1_500);
          proc.settle.unref?.();
          return;
        }
        this.end(proc, run, item);
        return;
      default: return;
    }
  }

  private end(proc: Proc, run: RunHandle, result: Extract<StreamItem, { kind: "result" }>, release = false, lost: string[] = []) {
    if (proc.run !== run) return;
    const head = proc.head;
    // A good report kept back for its Monitor (or carried over an API retry) goes out with this one (the words of both, once).
    const held = proc.monitorHold?.result;
    const earlier = held?.text || proc.carried;
    if (result.ok && earlier && held !== result && earlier !== result.text) result = { ...result, text: result.text ? `${earlier}\n\n${result.text}` : earlier };
    if (result.ok) proc.carried = undefined;
    // Its Monitor still lives: the turn's report waits for it (an error ends the run at once). Not once the oldest
    // Monitor's cap has let the report go: a newer Monitor does not hold it again.
    if (result.ok && !release && head?.running && proc.finishing !== head && !this.closed && !proc.capped && this.liveMonitors(proc).length) {
      this.holdForMonitor(proc, result);
      return;
    }
    if (proc.monitorHold) { clearHold(proc); run.emit({ type: "waitingOn", on: null }); }
    let error = result.ok ? null : result.error || result.text || null;
    // A failure never takes a good report with it: it goes out with the failure (the core joins them), or after the retry.
    const kept = result.ok ? undefined : earlier;
    if (!result.ok && result.apiPassing) {
      // An API error that passes (a Cloudflare block, an overload): the same session goes on after a wait, the run
      // stays at work. Only once every try failed does it end, in plain words.
      const delays = apiRetryDelays();
      const attempt = (proc.apiRetries ?? 0) + 1;
      if (attempt <= delays.length && head?.running && proc.finishing !== head) {
        proc.apiRetries = attempt;
        proc.carried = kept;
        proc.queued.clear();
        const delay = delays[attempt - 1]!;
        run.emit({ type: "waitingOn", on: { kind: "apiRetry", title: apiRetryText(attempt, delays.length, delay), since: Date.now(), queued: 0 } });
        clearApiRetry(proc);
        proc.apiRetry = setTimeout(() => {
          proc.apiRetry = undefined;
          if (proc.run !== run || proc.head !== head || !head.running || this.closed) return;
          run.emit({ type: "waitingOn", on: null });
          head.send(API_RETRY_NOTE, randomUUID());
        }, delay);
        proc.apiRetry.unref?.();
        return;
      }
      error = apiGaveUpText(delays.length, error ?? "");
    }
    proc.run = undefined;
    proc.carried = undefined;
    proc.capped = undefined;
    proc.queued.clear();
    proc.apiRetries = 0;
    clearApiRetry(proc);
    if (head?.running) this.keepAlive(proc, head);
    // This run's own app_wait parks its report and the wake drops it: what ended goes to the owner after the wait.
    const record = proc.record;
    if (result.ok && record?.wait && record.wait.run === record.run && (proc.late.length || lost.length)) {
      const cold = proc.late.length > 0;
      this.handOn(record.id, proc, [...proc.late.splice(0), ...lost].join("\n"), cold, false);
      lost = [];
    }
    let finalText = result.ok ? result.text : kept ? earlierReportText(kept) : null;
    const running = this.window(proc) === null ? [] : this.commandTitles(proc);
    if (proc.late.length || lost.length || running.length) {
      const r = proc.record!;
      const late = proc.late.length ? workerLateNote({ id: r.id, name: r.name, group: r.group, task: r.instructions }, proc.late.join("\n"), true) : null;
      finalText = [late, late && finalText ? `Its last report:\n${finalText}` : finalText, ...lost, running.length ? stillRunningNote(running) : null]
        .filter(Boolean).join("\n\n");
      proc.late = [];
    }
    if (proc.record) this.watch(proc.record.id, proc);
    run.emit({ type: "end", end: {
      how: result.how ?? (result.ok ? "normal" : "error"), finalText, error, detail: result.subtype,
    } });
  }

  private onExit(id: string, head: ClaudeWorkerHead, exit: Parameters<HeadHandlers["onExit"]>[0]) {
    const proc = this.procs.get(id);
    if (!proc || proc.head !== head) return;
    proc.head = undefined;
    proc.finishing = undefined;
    // What goes with the process: commands still running, and words sent into it that it never read.
    const running = this.closed || this.window(proc) === null ? [] : this.commandTitles(proc);
    const lost = [...(running.length ? [neverFinishedNote(running)] : []), ...(proc.queued.size && !this.closed ? [unreadWordsNote([...proc.queued.values()])] : [])];
    proc.background.clear();
    proc.commands.clear();
    proc.foreground.clear();
    proc.monitorCalls?.clear();
    // Hold the next run until the entire previous tree is gone.
    void endTree(head, 1_500).then((gone) => {
      // An earlier tree can finish its check after the session has moved to a new tree.
      const latest = proc.tree === head;
      if (gone && latest) proc.tree = undefined;
      const held = proc.held;
      if (!held || this.closed || !latest) return;
      proc.held = undefined;
      held.run.emit({ type: "waitingOn", on: null });
      const sessionId = nonEmpty(held.record.engineData.sessionId) ?? held.record.conversationId ?? held.record.id;
      try { this.spawn(proc, held.record, held.words.join("\n\n"), held.run, sessionId); } catch (error) {
        held.run.emit({ type: "end", end: { how: "error", finalText: null, error: (error as Error).message, detail: "spawn" } });
      }
    });
    if (proc.keepAlive) { clearTimeout(proc.keepAlive); proc.keepAlive = undefined; }
    clearApiRetry(proc);
    const run = proc.run;
    if (proc.settle) {
      clearTimeout(proc.settle);
      proc.settle = undefined;
      const result = proc.pendingResult;
      proc.pendingResult = undefined;
      if (result && run) { this.end(proc, run, result, false, lost); return; }
    }
    if (this.closed) return;
    if (!run) {
      if (running.length) this.handOn(id, proc, lost.join("\n"), false, false);
      else this.watch(id, proc);
      return;
    }
    if (proc.monitorHold) { this.end(proc, run, proc.monitorHold.result, true, lost); return; }
    proc.run = undefined;
    const carried = proc.carried;
    proc.carried = undefined;
    proc.capped = undefined;
    const late = proc.late.splice(0);
    this.watch(id, proc);
    run.emit({ type: "end", end: {
      how: "exited", finalText: [carried ? earlierReportText(carried) : null, ...late, ...lost].filter(Boolean).join("\n\n") || null, detail: exit.signal ?? `exit ${exit.code}`,
      error: `The worker's process ended before its report${exit.code !== null ? ` (exit ${exit.code})` : ""}.${exit.stderr ? `\n${exit.stderr.slice(-2_000)}` : ""}`,
    } });
  }

  /** Ends its process (its work so far stays in its session); also a worker not at work: its kept-alive process. */
  async stop(r: Readonly<WorkerLedgerRecord>) {
    const proc = this.procs.get(r.id);
    if (!proc) return { cleaned: true };
    // Stopped on purpose: what still runs ends with it; an end already held for its report is still handed on.
    const ended = proc.late.splice(0);
    proc.background.clear();
    proc.commands.clear();
    if (ended.length) this.handOn(r.id, proc, ended.join("\n"), false, false);
    else this.watch(r.id, proc);
    proc.run = undefined;
    proc.held = undefined;
    proc.carried = undefined;
    proc.capped = undefined;
    proc.queued.clear();
    clearApiRetry(proc);
    clearHold(proc);
    if (proc.settle) { clearTimeout(proc.settle); proc.settle = undefined; proc.pendingResult = undefined; }
    if (proc.keepAlive) { clearTimeout(proc.keepAlive); proc.keepAlive = undefined; }
    const tree = proc.tree ?? proc.head;
    if (!tree) return { cleaned: true };
    // Clean only once its tree is confirmed gone; otherwise it is kept, for recovery to end it again.
    const gone = await this.ended(proc, r, tree);
    return { cleaned: gone };
  }

  /**
   * Ends `tree` and confirms it is gone (the process layer's `endTree`, checked live, and no recorded process of it
   * lives on); then it is let go.
   */
  private async ended(proc: Proc, r: Readonly<WorkerLedgerRecord>, tree: ClaudeWorkerHead): Promise<boolean> {
    const gone = await endTree(tree, 1_500) && !r.processes.some(({ pid, started }) => pid === tree.pid && processStartTime(pid) === started);
    if (gone) {
      if (proc.tree === tree) proc.tree = undefined;
      if (proc.head === tree) proc.head = undefined;
    }
    return gone;
  }

  answer(r: Readonly<WorkerLedgerRecord>, nativeId: string, allow: boolean, input: Record<string, unknown>, message?: string) {
    this.procs.get(r.id)?.head?.answer(nativeId, allow, input, message);
  }

  /**
   * An interrupted worker may continue only once its old processes are gone (never two processes on one session). A
   * pid with the recorded start time is that process, still alive.
   */
  recover(r: Readonly<WorkerLedgerRecord>): RecoverResult | Promise<RecoverResult> {
    const proc = this.procs.get(r.id);
    const tree = proc?.tree;
    // Its kept-alive process, at hand and fine: the next run goes into it.
    if (proc && tree && proc.head === tree && tree.running && r.cleanup !== "failed") return { state: "clean" };
    // A tree a stop could not end, or one whose leader exited: ended and confirmed gone first.
    if (proc && tree) {
      return this.ended(proc, r, tree).then((ended): RecoverResult => ended ? { state: "clean" }
        : { state: "blocked", reason: "This worker's earlier process could not be ended; it cannot be resumed until it has." });
    }
    const alive = r.processes.some(({ pid, started }) => processStartTime(pid) === started);
    return alive ? { state: "blocked", reason: "This worker's earlier process is still running; it cannot be resumed until it has ended." } : { state: "clean" };
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.procs.values()].map((proc) => {
      if (proc.settle) clearTimeout(proc.settle);
      if (proc.keepAlive) clearTimeout(proc.keepAlive);
      clearApiRetry(proc);
      clearHold(proc);
      Object.assign(proc, { settle: undefined, keepAlive: undefined, pendingResult: undefined, run: undefined, held: undefined, carried: undefined, capped: undefined });
      const tree = proc.tree ?? proc.head;
      proc.head = undefined;
      return tree?.terminate(1_500);
    }));
  }
}

/**
 * claude-workers.json for a core of its own (no member ledger: tests, tools). A worker the journal still lists at work
 * was cut off by a crash: it goes to the core as running, so the core marks it interrupted and writes that down.
 */
class ClaudeJournal extends ClaudeLegacyStore {
  load(): WorkerLedgerRecord[] {
    return super.load().map((r) => (r.interruptedBy === "crash" ? { ...r, status: "running" as const } : r));
  }
}

/** The status words app_cancel_task answers with (the journal's). */
const statusWord = (status: WorkerLedgerRecord["status"]) => (status === "done" ? "completed" : status);

/** A bot's Claude workers: the shared worker core with the Claude adapter, behind the interface the bot has always used. */
export class ClaudeWorkers implements WorkerHost {
  readonly workerHostKind = "claude-process" as const;
  readonly steersRunning = true;
  /** The shared core that holds these workers (state, runs, reports, approvals). */
  readonly core: WorkerCore;
  private readonly adapter: ClaudeWorkerAdapter;

  constructor(
    options: ClaudeWorkersOptions,
    emit: (item: HeadItem) => void,
    /** Hands a run's report to the coordinator; false: it could not take it now (it stays pending for `redeliver`). */
    report: (id: string, text: string, run: number) => boolean,
    factory: (config: HeadConfig, handlers: HeadHandlers) => ClaudeWorkerHead,
  ) {
    this.adapter = new ClaudeWorkerAdapter(options, factory);
    const core: WorkerCoreOptions = {
      store: new ClaudeJournal(options.file),
      // A Claude coordinator is done with a report once it has it (decision D4: no checkpoint).
      port: { ack: "none", deliver: (r, text) => {
        if (options.reportBatch) return options.reportBatch(this.core, r, text) ? "queued" : "busy";
        return report(r.id, text, r.run) ? "taken" : "busy";
      } },
      sink: { item: emit },
      adapters: [this.adapter],
      ownerSessionId: () => options.ownerSessionId(),
      maxRunning: () => workerLimit(options.maxRunning?.()),
      log: (line) => options.log?.(line),
    };
    this.core = options.core?.(core, { claudeFile: options.file }) ?? new WorkerCore(core);
    this.adapter.wait = (id, args) => this.core.registerWait(id, args);
    this.adapter.host = this.core;
    this.adapter.notify = (id, args) => ({ ...this.core.notifyOwner(id, args), message: "Sent to your owner. Keep working; an answer, if any, joins this run as a message." });
  }

  listWorkers(): WorkerInfo[] { return this.core.listWorkers(); }
  /** `via`: the plugin that sends (plugin-workers.ts): the words reach the worker with a line that says so. */
  sendToWorker(id: string, words: string, via?: StartedBy): WorkerSendResult | Promise<WorkerSendResult> { return this.core.sendToWorker(id, words, "owner", via); }
  stopWorker(id: string, waitNote?: string): Promise<boolean> { return this.core.stopWorker(id, waitNote); }
  cancelManaged(id: string): Promise<boolean> { return this.core.cancelManaged(id); }
  /** settings.json's `claudeWorkerLimit` changed: a raised limit lets waiting workers start now. */
  slotsChanged(): void { this.core.slotsChanged(); }
  /** The bot's allow rules changed: its live worker processes get them. */
  allow(rules: string[]): void { this.adapter.allow(rules); }
  /** workers.ts `setWorkerOwner`: a report still waiting for the coordinator goes to the owner instead. */
  setWorkerOwner(id: string, owner: WorkerOwner | null): WorkerOwnerResult { return this.core.setWorkerOwner(id, owner); }
  /** An approval card's answer (`worker:<task>:<run>:<claude's request id>`). */
  answer(requestId: string, allow: boolean, input: Record<string, unknown>, message?: string): boolean { return this.core.answer(requestId, allow, input, message); }
  /** Reports that did not reach the coordinator (it could not take them, or the app stopped first): handed over again, once each. */
  redeliver() { this.core.redeliver(); }
  get running(): string[] { return this.core.running; }
  /**
   * The app is quitting (or the bot is removed): every worker's process ends. One at work is `interrupted`; it is not
   * replayed, and a later app_send_message resumes its session (`--resume`).
   */
  close(): Promise<void> { return this.core.close(); }

  /** A handoff a plugin asked for (plugin-workers.ts, after its checks): the worker is marked `pluginStarted` (less than a bot's own). */
  startFor(args: Record<string, unknown>, startedBy?: StartedBy): Promise<{ task_id: string; run: number }> {
    return startPluginWorker(this.core, args, startedBy);
  }

  /** Where a worker stands now, for a plugin that was away (restart pickup, plugin-workers.ts); null: no such worker. */
  look(id: string): { run: number; running: boolean; status: string; report: string; botOwed: boolean } | null {
    return pluginWorkerState(this.core.get(id));
  }

  /** The app tools (the coordinator's in-process MCP server). */
  async tool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (name === "app_handoff") {
      // The Agent tool's own names (prompt, description) and "task" are taken too: models carry them over (live check).
      // The head's own call (R12): only it may name a `host`; the symbol cannot come from the model's JSON.
      const route = this.core.route({ ...args, [HEAD_HANDOFF]: true });
      const started = await this.core.handoff(route.kind, route.args);
      if (route.kind !== "claude-process") return started;
      const record = this.core.get(started.task_id);
      const ignored = Array.isArray(record?.engineData.effortIgnored) ? record.engineData.effortIgnored as string[] : [];
      const effort = record ? this.adapter.runtime(record).reasoningEffort : null;
      const notice = ignored.length ? `Effort "${ignored.join('", "')}" ignored: Claude takes ${CLAUDE_EFFORTS.join(", ")}. The worker runs at ${effort ?? "the model's default"} effort.` : undefined;
      return { ...started, effort, ...(notice ? { notice } : {}), message: "The worker runs on its own in this folder. Its report arrives later as an app message (<app_task_result>). Start any other independent workers you need, say in one sentence what you handed off, then finish your turn: do not wait or poll." };
    }
    if (name === "app_send_message") {
      const sent = await this.core.message(args);
      return { ...sent, message: sent.status === "steered" ? "Joined into its run under way." : `Its next run started; its report comes as an app message.${sent.unread_report ? " unread_report is its last run's report, which you had not received; it is not sent again." : ""}` };
    }
    if (name === "app_cancel_task") {
      const id = typeof args.task_id === "string" ? args.task_id : "";
      const { status } = await this.core.cancel(id, args.run as number | undefined);
      return { task_id: id, run: this.core.get(id)?.run, status: statusWord(status) };
    }
    throw new Error(`Unknown app tool ${name}.`);
  }
}

/** claude-workers.json in a bot's store. */
export const claudeWorkersFile = (storeDir: string) => join(storeDir, "claude-workers.json");
