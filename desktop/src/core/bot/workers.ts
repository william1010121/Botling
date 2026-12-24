import { RoutedWorkerTools } from "./routed-tools";
import { isTabTool } from "../app-tools/tab-tools";
import { isHistoricalInline } from "../../../../Web/src/historical-inline";
// BotWorkers (M7-S49): app-managed workers, worker ledger projection, call-in work routes, and subagent item bookkeeping.
import { workerDefaultFor } from "../../contract/worker-default-model";
import { alternateWorkerDefaults, workerPreset, type WorkerPresetSource } from "./worker-preset";
import { existsSync } from "node:fs";
import { join, basename } from "node:path";
import { type SubagentRowView, type Event } from "../../contract";
import { ClaudeHead } from "../agent/head";
import { capabilitiesOf } from "../agent/capabilities";
import { AgyAcpAdapter } from "../agent/agy-workers";
import { AgyAcpHead } from "../agent/agy-acp-head";
import { CodexHead, CodexThreads, type HeadItem } from "../agent/codex";
import type { StreamItem } from "../agent/stream";
import { isWorkerHost, isWorkerType, type WorkerHost, type WorkerOwner, type WorkerOwnerResult, type WorkerSendResult } from "../agent/workers";
import { ClaudeWorkerAdapter, type ClaudeWorkersOptions, ClaudeWorkers, DEFAULT_CLAUDE_WORKER_LIMIT, claudeWorkersFile } from "../agent/claude-workers";
import { hostKind, type ApprovalAnswerer, type HostFacts, type StartupHost } from "../agent-registry";
import type { BackgroundKind } from "../background-tasks";
import type { Bot, Status } from "../bot";
import { COMPONENT_USAGE_TOOL, LIST_MODELS_TOOL, WORKER_DEFAULT_TOOL, type BotToolName, type ToolCaller } from "../bot-tools";
import { HTML_PREVIEW_TOOL } from "../../contract/html-render";
import { DEFAULT_REPORT_WRITER } from "../../contract/research-tickets";
import { workerCacheWindowMs } from "../../contract/worker-cache-window";
import { workerPreview } from "./worker-preview";
import { isBrowserTool } from "../../browser-bot";
import { runBrowserTool } from "../browser-tools";
import { CallInWorkBook, type CallInRelay, type TurnEnd } from "../call-in-work";
import { UNLISTED_COMPONENTS, componentRoles, ownLine } from "../components/library";
import type { ComponentsContext } from "../components/service";
import { ENGINES, type Engine } from "../heads";
import { connectionErrorLine, isConnectionError } from "../network-resume";
import { isNoteTool, runNoteTool } from "../note-tools";
import { ARCHIVE_SEARCH_TOOL, searchArchive } from "../app-tools/archive-search";
import { APP_SETTINGS_TOOL, runAppSettings } from "../app-tools/app-settings";
import { APP_RESTART_BOT_TOOL, runRestartBot } from "../app-tools/restart-bot";
import { TICKET_TOOL } from "../../contract/tickets";
import { archiveEntry } from "../briefing";
import type { BotPrompts } from "../prompts";
import { pluginWorkerState, startPluginWorker, type WorkerPort } from "../orchestration/plugin-workers";
import type { BotStore } from "../store/bot-store";
import { newId, toSwiftDate, type ChatRecord, type StepRecord } from "../store/records";
import type { SubagentHistory } from "../store/subagent-store";
import { toolCount, type SubagentBook, type SubagentRecord, jobOf } from "../subagents";
import type { RequestEvent } from "../token-speed";
import { totalTokens } from "../usage";
import { resumableRun, resumeRefusal, Satellites, WorkerCore, WorkerLedger, workerNoteLine, workerNoteTail, workerState, type WorkerCoreFactory, type WorkerLedgerRecord, type WorkerNote } from "../worker-core";
import { ledgerAtStart, projectWorker } from "../worker-projection";
import { deliverWorkerReport } from "./worker-report";
import { BotContext } from "./context";
import { NO_LONGER_NEEDED, type AgentHead, type BotOptions, type SessionStart, type Turn } from "./types";
import { subagentView } from "./view-functions";
import { ticketsOf } from "./tickets";
export class BotWorkers {
  private readonly routedTools: RoutedWorkerTools;
  constructor(private readonly host: Bot, private readonly ctx: BotContext = new BotContext(host)) {
    this.routedTools = new RoutedWorkerTools(host);
  }

  private get options(): BotOptions { return this.ctx.options; }
  private get store(): BotStore { return this.ctx.store; }
  private get engine(): Engine { return this.ctx.engine; }
  private get subagents(): SubagentBook { return this.ctx.subagents; }
  private get owner(): Bot { return this.ctx.owner; }
  private get members(): Bot[] { return this.ctx.members; }
  private get id() { return this.ctx.id; }
  private get profile() { return this.ctx.profile; }
  private log(line: string) { this.ctx.log(line); }
  private emit(event: Event) { this.host.emit(event); }

  private get records() { return this.host.records; }
  private get headsSettings() { return this.host.headsSettings; }
  private get problem() { return this.host.problem; }
  private get head() { return this.host.head; }
  private get outage() { return this.host.outage; }
  private get tidying() { return this.host.tidying; }
  private get turn() { return this.host.turn; }
  private get queue() { return this.host.queue; }
  private get approvals() { return this.host.approvals; }
  private get session() { return this.host.session; }
  private get shuttingDown() { return this.host.shuttingDown; }
  private get turns() { return this.host.turns; }
  private get swapHold() { return this.host.swapHold; }
  private get speaker() { return this.host.views.speaker; }
  private get commandFolder() { return this.host.commandFolder; }
  private get context(): ComponentsContext | null { return this.host.cards.context; }
  private get inHeadSubagents() { return this.host.tasks.inHeadSubagents; }
  /** The words name what the restart waits for: the chips of workers in a process of their own are not it. */
  private get backgroundWorkRunning() { return this.host.tasks.headBackgroundWorkRunning; }
  private persist(soon = false) { this.host.persist(soon); }
  private messageView(record: ChatRecord) { return this.host.messageView(record); }
  private changed(record: ChatRecord) { this.host.changed(record); }
  private updated() { this.host.updated(); }
  private rowsChanged(force = false) { this.host.subagentRowBook.rowsChanged(force); }
  private saveSubagents(progress = false, changed?: SubagentRecord) { this.host.saveSubagents(progress, changed); }
  private subagentHistory(subagent: SubagentRecord): SubagentHistory { return this.host.views.subagentHistory(subagent); }
  private routeWorkerApproval(head: ApprovalAnswerer, item: Extract<StreamItem, { kind: "permission" }>) { return this.host.routeWorkerApproval(head, item); }
  private prompts(): BotPrompts { return this.host.prompts(); }
  private sessionStart(resume: boolean, prompts: BotPrompts): SessionStart { return this.host.headRun.sessionStart(resume, prompts); }
  private emitSteps(turn: Turn) { this.host.emitSteps(turn); }
  private recordOutage(arg: Parameters<Bot["progress"]["recordOutage"]>[0]) { this.host.progress.recordOutage(arg); }
  private addBackgroundTask(id: string, kind: BackgroundKind, title: string) { this.host.addBackgroundTask(id, kind, title); }
  private endSubagentTasks(ownerId: string) { this.host.tasks.endSubagentTasks(ownerId); }
  private endBackground(id: string, status: string, summary: string | null) { this.host.endBackground(id, status, summary); }
  private checkSettingsHold() { this.host.checkSettingsHold(); }
  private noteProgressOf(item: HeadItem) { this.host.progress.noteProgressOf(item); }
  private noteRequest(event: RequestEvent) { this.host.views.noteRequest(event); }
  private scheduleIdle() { this.host.headRun.scheduleIdle(); }
  private ownComponents() { return this.host.cards.ownComponents(); }
  private ask(head: AgentHead, item: Extract<StreamItem, { kind: "permission" }>, turn: Turn | null) { this.host.ask(head, item, turn); }
  private noteToolCall(item: Extract<StreamItem, { kind: "toolUse" }>) { this.host.questions.noteToolCall(item); }
  private showDenial(denial: Extract<StreamItem, { kind: "permissionDenied" }>) { this.host.questions.showDenial(denial); }
  private settle(id: string, answer: string, deny: boolean) { this.host.settle(id, answer, deny); }

  // ---- Moved from `Bot` ----
  /**
   * Worker return routes (1.x's `managedTaskHandoffs`, `managedHandbackIDs`): a Codex worker started for
   * handed-over work owns that hand-off; the coordinator's turn that only accepted it does not hand back,
   * the worker's report turn does.
   */
  managedTaskHandoffs = new Map<string, string>();
  managedHandbacks = new Set<string>();
  /** Worker `task` ended: the hand-off it owned (if any) is no longer routed to it; returns that hand-off's id. */
  endTaskHandoff(task: string): string | undefined {
    const handoff = this.managedTaskHandoffs.get(task);
    if (handoff) this.managedTaskHandoffs.delete(task);
    return handoff;
  }
  /** The hand-off `handoff` is answered by its worker's report: whether it was waiting for one. */
  takeManagedHandback(handoff: string) { return this.managedHandbacks.delete(handoff); }
  /** Codex: workers at work or their reports waiting (the bot stays awake). */
  managedPending = false;
  /** The head's process is gone: nothing it managed is pending. */
  managedEnded() { this.managedPending = false; }
  /** Subagents whose last line was claude's connection error (1.x's `cutOffByNetwork`). */
  cutOffByNetwork = new Set<string>();
  /** The connection of subagent `id` was lost: the network is what cut it off. */
  lostToNetwork(id: string) { this.cutOffByNetwork.add(id); }

  /** Each head's session, this one first (null: none started yet), for plugins' `workspace.current`. */
  headSessions(): { engine: Engine; sessionId: string | null }[] {
    return this.members.map((bot) => ({ engine: bot.engine, sessionId: bot.session.started ? bot.session.sessionId : null }));
  }

  /** Where this head's subagents live, for the agent registry. */
  hostFacts(): HostFacts {
    return { botId: this.owner.profile.id, engine: this.engine, sessionId: this.session.sessionId, folder: this.commandFolder, kind: hostKind(this.engine) };
  }

  /** The engines this bot's heads run on. */
  get headEngines(): Engine[] { return [...this.headsSettings.engines]; }

  /** What the registry (and C1) reads of one of its subagents, whichever head holds it. */
  agentFacts(nativeId: string): { status: SubagentRecord["status"]; steps: StepRecord[]; result: string; execution: SubagentRecord["execution"] | null; agentID: string | null; background: boolean } | null {
    for (const bot of this.members) {
      const found = bot.subagents.get(nativeId);
      if (!found) continue;
      const steps = found.steps.length ? found.steps : bot.views.subagentHistory(found).steps;
      return { status: found.status, steps: [...steps], result: found.result ?? "", execution: found.execution ?? null, agentID: typeof found.agentID === "string" ? found.agentID : null, background: found.background };
    }
    return null;
  }

  /** Its heads' subagent lists as they are now, for the registry's reconcile at start. */
  hostBooks(): StartupHost[] {
    return this.members.map((bot) => ({ ...bot.workers.hostFacts(), running: bot.head?.running ?? false, list: bot.subagents.list, workers: bot.workers.workerViews }));
  }

  /** One of its own rows by native id (for the owner's list when another bot owns it), with the head that holds it. */
  subagentRowFor(nativeId: string): SubagentRowView | null {
    for (const bot of this.members) {
      if (!bot.subagents.get(nativeId)) continue;
      return bot.subagents.rows(bot.engine).find((row) => row.id === nativeId) ?? null;
    }
    return null;
  }

  /** Joins `text` into the turn of a worker at work (an agent move's word to it; false: not sent: it is not at work, not a worker, or its engine cannot be steered). */
  askForHandoff(subagentId: string, text: string): boolean {
    const holder = this.members.find((bot) => bot.subagents.find(subagentId));
    const found = holder?.subagents.find(subagentId);
    const host = found ? holder?.workerHostFor(found.id) : null;
    if (!host?.steersRunning || !found) return false;
    if (host.listWorkers().find((worker) => worker.id === found.id)?.state !== "running") return false;
    const sent = host.sendToWorker(found.id, text);
    return !(sent instanceof Promise) && sent.ok && sent.how === "steered";
  }

  /** Claude's app-managed workers (claude-workers.ts), made when first needed; they belong to this bot, not to its head process. */
  claudeWorkerHost: ClaudeWorkers | null = null;
  /** Answers worker approval cards through this member's worker host (the bot's approvals keep the head that asked; a worker's is its manager). */
  private readonly workerApprovals = { running: true, answer: (requestId: string, allow: boolean, input: Record<string, unknown>, message?: string) => { this.workerHost?.answer(requestId, allow, input, message); } } as unknown as AgentHead;

  /** <member store>/worker-ledger.json: the one record of this member's app-managed workers (shared-core spec 3.2). */
  get workerLedgerFile() { return join(this.store.directory, "worker-ledger.json"); }
  /** What each of its workers' ledger records last said (the registry's and the rows' state come from it). */
  workerViews = new Map<string, WorkerLedgerRecord>();
  /** Workers whose row `projectLedgerAtStart` changed without telling anyone (see `projectWorker`). */
  private readonly changedAtStart = new Set<string>();

  /**
   * This member's worker core, as its facade makes it (ClaudeWorkers, its Codex or Antigravity head): the member's
   * ledger (the old journals imported once, then never written), every transition projected, and a restart told from
   * a quit. One live core per member: a head's core goes with its head.
   */
  readonly workerCore: WorkerCoreFactory = (options, legacy) => {
    const coordinator = options.adapters[0]!.engine;
    const extra = ENGINES.filter(engine => engine !== coordinator)
      .map(engine => this.foreignAdapter(engine, options.ownerSessionId, options.sink.item));
    const satellite = Satellites.adapterFor(coordinator, this.ctx);
    const core = new WorkerCore({ ...options, adapters: [...options.adapters, ...extra, ...satellite.adapters],
      advertisedModel: (engine, id) => this.routedTools.advertised(engine, id),
      workerRoute: () => this.routedTools.activeRoute(coordinator),
      reportWriter: () => this.options.launch?.().reportWriter ?? DEFAULT_REPORT_WRITER,
      cacheWindowMs: (engine, model) => workerCacheWindowMs(this.options.launch?.().workerCacheWindow, engine, model),
      alternateWorkerDefaults: engine => alternateWorkerDefaults(engine, this.presets),
      workerPreset: engine => workerPreset(engine, this.presets),
      store: new WorkerLedger(this.workerLedgerFile, legacy),
      projected: (record) => this.projectWorker(record),
      note: (note, text) => this.host.workerNote(note, text),
      waits: {
        create: (worker, request) => this.host.createWorkerWait(coordinator, worker, request, this.owner.options.worktree?.()?.cwd ?? this.commandFolder),
        cancel: (routine) => this.host.cancelWorkerWait(routine),
      },
      closeReason: () => (this.swapHold ? "restart" : "quit"),
      log: (line) => this.log(line),
      // M7-O05: the turn's plugin (set when it was made), not the bot's last heard one.
      pluginTurn: () => !!this.turn?.plugin,
      messaged: id => this.turn && (this.turn.followed ??= []).push(id),
      canBatchReport: ({ id, run }) => !this.managedTaskHandoffs.has(id) && !this.callInWork.relay(id, "report", run),
      appReportsUnresolved: reports => {
        this.owner.notice(`Worker report delivery failed twice. Evidence is retained for task ${reports.map(report => report.id).join(", ")}.`);
        for (const { id, run } of reports) {
          const relay = this.callInWork.relay(id, "report", run);
          if (relay) this.sendCallInFollowUp(relay, { status: "failed", visible: false, error: "worker report delivery failed twice" }, null);
        }
      },
      ...(this.options.workerAdmit ? { admit: (kind, args, run) => this.options.workerAdmit!(kind, args, run, this.turn?.plugin) } : {}),
      ...(this.options.workerGate ? { gateMessage: (taskId, words, receiving) => this.options.workerGate!(taskId, words, this.turn?.plugin, receiving) } : {}),
    });
    for (const adapter of extra) {
      adapter.notify = (id, args) => core.notifyOwner(id, args);
      // A Claude worker is asked about app_wait by its CLI; an ACP or Codex one is told whether the app must ask.
      if (adapter instanceof ClaudeWorkerAdapter) adapter.wait = (id, args) => core.registerWait(id, args);
      else adapter.wait = (id, args, ask) => core.registerWait(id, args, { ask });
    }
    satellite.bind(core);
    queueMicrotask(() => core.projectAll());
    return core;
  };

  /** Whether this bot's Claude subagents are app-managed workers (the default) or native Agent calls (settings.json `claudeWorkers: "native"`). */
  claudeWorkersOn(): boolean {
    return this.options.launch?.().claudeWorkers !== "native";
  }

  ensureClaudeWorkers(): ClaudeWorkers {
    if (this.claudeWorkerHost) return this.claudeWorkerHost;
    this.claudeWorkerHost = new ClaudeWorkers(this.claudeOptions(), (item) => this.onWorkerOutput(item), (id, text, run) => this.workerReport(text, id, run), (config, handlers) => new ClaudeHead(config, handlers));
    this.syncWorkerOwners();
    return this.claudeWorkerHost;
  }

  /** Resolve the live core only after admission. Looking up an old report must not wake a sleeping head. */
  pluginWorkerPort(): WorkerPort | string {
    const plugins = () => capabilitiesOf(this.engine);
    if (!plugins().pluginWorkers || (plugins().workersRunIn === "own-process" && !this.claudeWorkersOn())) return "That bot does not support plugin workers.";
    const core = () => {
      if (this.shuttingDown) throw new Error("The bot is stopping.");
      if (plugins().workersRunIn === "own-process" && this.claudeWorkersOn()) return this.ensureClaudeWorkers().core;
      if (plugins().workersRunIn === "head" && plugins().pluginWorkers) { const core = this.host.ensureHead().session?.core; if (core) return core; }
      throw new Error("That bot does not support plugin workers.");
    };
    return {
      id: this.id,
      start: (args, by) => startPluginWorker(core(), args, by),
      send: async (id, text, by) => core().sendToWorker(id, text, "owner", by),
      stop: async id => core().stopWorker(id),
      look: id => plugins().workersRunIn === "own-process" ? this.ensureClaudeWorkers().look(id) : pluginWorkerState(this.workerViews.get(id)),
    };
  }

  private claudeOptions(): ClaudeWorkersOptions {
    return {
      file: claudeWorkersFile(this.store.directory),
      core: this.workerCore,
      ownerSessionId: () => this.session.sessionId,
      base: () => {
        try {
          const start = this.sessionStart(false, this.prompts());
          const bare = capabilitiesOf(this.engine).launchCarriesUserRules ? {} : { allowRules: [], externalMcp: {} };
          const base = this.options.headConfig(this.profile, { ...start, effort: this.owner.choices().efforts.claude, ...bare });
          const tree = this.owner.options.worktree?.() ?? null;
          return tree ? { ...base, cwd: tree.cwd, addDirs: [...new Set([...(base.addDirs ?? []), ...tree.addDirs])] } : base;
        } catch (error) { this.log(`claude workers: no head config: ${(error as Error).message}`); return null; }
      },
      cwd: () => this.owner.options.worktree?.()?.cwd ?? this.commandFolder,
      rules: () => this.options.orchestrationRules?.(),
      shotCommand: () => this.options.shotCommand?.() ?? null,
      coordinatorName: () => this.profile.name,
      subagentModel: () => this.owner.choices().subagentModel,
      subagentEffort: () => this.owner.choices().subagentEffort,
      pluginDirs: () => this.options.plugins?.().dirs ?? [],
      processStarted: (pid) => this.options.ledger.record(pid),
      maxRunning: () => this.options.launch?.().claudeWorkerLimit ?? DEFAULT_CLAUDE_WORKER_LIMIT,
      reportBatch: (core, report, text) => !this.problem && !this.profile.problem && deliverWorkerReport(this.host, core, report, text),
      extraDirs: () => this.options.launch?.().workerExtraDirs ?? [],
      keepAliveFor: (model) => workerCacheWindowMs(this.options.launch?.().workerCacheWindow, "claude", model),
      siteToolsFolder: () => this.options.siteToolsFolder,
      tabTools: this.options.tabTools,
      browser: (name, args, caller) => this.botTool(name, args, caller),
    };
  }

  private readonly presets: WorkerPresetSource = {
    choices: () => this.owner.choices(), codexModel: () => this.ctx.heads.codexModel, agyModel: () => this.owner.settingsView().agyModel ?? null,
  };

  private foreignAdapter(engine: Engine, ownerSessionId: () => string, item: (i: HeadItem) => void) {
    if (engine === "claude") return new ClaudeWorkerAdapter(this.claudeOptions(), (c,h) => new ClaudeHead(c,h));
    const home = join(this.store.directory, "worker-profiles", engine);
    return new AgyAcpAdapter({
      command: "", acpHome: home, workerEngine: engine, cwd: this.owner.options.worktree?.()?.cwd ?? this.commandFolder,
      cacheWindowMs: (workerEngine, model) => workerCacheWindowMs(this.options.launch?.().workerCacheWindow, workerEngine, model),
      get sessionId() { return ownerSessionId(); }, resume: false,
      processStarted: pid => this.options.ledger.record(pid),
      workerBypassPermissions: () => {
        const launch = this.options.launch?.();
        return launch?.agyWorkerBypassPermissions ?? launch?.agyBypassPermissions === true;
      },
      workerInstructionsFor: () => engine === "codex" ? this.options.codexWorkerInstructions?.() ?? this.prompts().codexWorkerSystem ?? "" : this.options.agyWorkerInstructions?.(this.options.orchestrationRules?.()) ?? "",
      extraTools: this.options.tabTools?.(),
      browser: (name,args) => this.botTool(name,args,"worker"),
    }, (worker,handlers) => {
      const start = this.sessionStart(worker.resume, this.prompts());
      if (engine === "agy") {
        const config = this.options.agyConfig?.(this.profile, worker);
        if (config?.transport !== "acp" || !config.acpHome) throw new Error("Antigravity worker runtime unavailable.");
        return new AgyAcpHead({
          ...config, acpHome: join(config.acpHome, "workers", basename(worker.acpHome!)),
          env: { ...config.env, ...worker.env }, extraTools: worker.extraTools, skillRoots: start.skillRoots, addDirs: this.owner.options.worktree?.()?.addDirs,
        }, handlers);
      }
      const base = this.options.codexConfig?.(this.profile, { ...start, sessionId: worker.sessionId, resume: worker.resume, systemPrompt: worker.systemPrompt ?? "", workerInstructions: worker.systemPrompt ?? "", codexModel: worker.model ?? null, effort: worker.effort ?? null, routinesFile: null });
      if (!base || !worker.workerNotify) throw new Error("Codex worker runtime unavailable.");
      const head = new CodexHead({ ...base, cwd: worker.cwd, threads: new CodexThreads(worker.acpHome!), strictResume: worker.resume,
        instructions: worker.systemPrompt ?? "", workerInstructions: null, model: worker.model, effort: worker.effort, componentEditor: null,
        env: { ...base.env, ...worker.env },
        workerNotify: worker.workerNotify, workerWait: worker.workerWait, browser: worker.browser, extraTools: worker.extraTools,
      }, { ...handlers,
        onItem: item => {
          if (item.kind === "inserted" || item.kind === "init" || item.kind === "delta" || item.kind === "result" || item.kind === "permission" || item.kind === "permissionCancelled" || item.kind === "usage" || item.kind === "textBlock" || item.kind === "toolUse" || item.kind === "toolResult") handlers.onItem(item);
        } });
      return {
        start() { head.start(); if (!head.pid) throw new Error("Codex worker did not start."); worker.processStarted?.(head.pid); },
        offerInsert: (id, text) => head.steer(text, id),
        send: (text, id) => head.send(text,id), answer: head.answer.bind(head), terminate: head.terminate.bind(head),
      };
    }, {
      item,
      defaults: () => workerPreset(engine, this.presets),
    });
  }

  /** A head's or worker's bot tool call (core/bot-tools.ts); a worker only reads Notes. */
  async botTool(name: BotToolName, args: Record<string, unknown>, caller: ToolCaller = "coordinator"): Promise<unknown> {
    if (isTabTool(name)) return this.routedTools.tab(name, args, caller);
    if (name === LIST_MODELS_TOOL) return this.routedTools.models(args, caller, to => workerDefaultFor(this.engine, this.routedTools.activeRoute(this.engine), to, workerPreset(to, this.presets)));
    if (name === WORKER_DEFAULT_TOOL) return this.routedTools.setWorkerDefault(args, caller, to => workerPreset(to, this.presets));
    if (name === TICKET_TOOL) return ticketsOf(this.owner).tool(args, caller, this.engine, this.turn);
    if (isNoteTool(name)) return runNoteTool(name, args, { botId: this.owner.profile.id, caller });
    if (name === ARCHIVE_SEARCH_TOOL) return this.archiveSearch(args, caller);
    if (name === APP_SETTINGS_TOOL) return runAppSettings(args, caller, this.options.appSettings);
    if (name === APP_RESTART_BOT_TOOL) return runRestartBot(args, caller, this.options.appSettings);
    if (name === COMPONENT_USAGE_TOOL) return this.componentUsage(args, caller);
    if (name === HTML_PREVIEW_TOOL && caller === "worker") return workerPreview(args, { project: this.profile.folder, artifacts: this.ctx.paths.artifacts,
      worktree: this.owner.options.worktree?.()?.cwd, theme: this.options.htmlPreviewTheme?.() ?? "dark", live: () => !this.shuttingDown });
    if (!isBrowserTool(name)) throw new Error(`Unknown app tool ${name}.`);
    return runBrowserTool(name, args, { botId: this.owner.profile.id, folder: this.owner.profile.folder });
  }

  /**
   * app_archive_search: this bot's own chat archive (`paths.archive`; a sub bot's is its own under .bot/sub-bots/<id>/), never
   * another's. The user's line the head's turn answers was archived when it came in, so it is left out (research #7: a search
   * found only the line just sent). A head's tool; a worker reads the archive files itself.
   */
  private archiveSearch(args: Record<string, unknown>, caller: ToolCaller): unknown {
    if (caller !== "coordinator") throw new Error("Workers read the chat archive's files directly; app_archive_search is the bot's own.");
    const userId = this.host.turn?.userId;
    const line = userId ? this.owner.records.find((record) => record.id === userId) : undefined;
    const current = line ? archiveEntry(line, { speakerName: this.owner.options.archiveSpeakerName }) : null;
    return searchArchive(this.ctx.paths.archive, args, { exclude: current ? [current] : [] });
  }

  /** app_component_usage: list available components (when name is omitted, "" or "*"), or return one component's whole usage (its about.md). */
  componentUsage(args: Record<string, unknown>, caller: ToolCaller): Record<string, unknown> {
    if (caller !== "coordinator") throw new Error("Only the bot itself reads component usage; a worker does not show components.");
    const library = this.context?.library;
    if (!library) throw new Error("The component library is not available here.");
    if (args.name !== undefined && args.name !== null && typeof args.name !== "string") {
      throw new Error("Component name must be a string.");
    }
    const wanted = typeof args.name === "string" ? args.name.trim() : "";
    // A pin-only component (only the pin strip offers it) is not the bot's to know: it is neither answered nor listed.
    if (!wanted || wanted === "*") {
      const roles = componentRoles(library);
      const mine = new Set(this.ownComponents());
      const own = roles.order(roles.usable.filter((each) => mine.has(each)));
      const shared = roles.usable.filter((each) => !mine.has(each));
      return {
        own: own.map((each) => ownLine(library, each)),
        shared: shared.map((each) => ownLine(library, each)),
        ...(shared.length
          ? { note: "Shared components are not on your list yet: ask Maintainer with <component name=\"...\">add it to my list</component> before you show one, or call app_component_usage with its name to inspect its usage." }
          : own.length === 0 ? { note: "No components in the library yet." } : {}),
      };
    }
    const known = library.names.filter((each) => !isHistoricalInline(each) && !library.pinOnly(each));
    const name = known.find((each) => each === wanted) ?? known.find((each) => each.toLowerCase() === wanted.toLowerCase());
    if (!name) throw new Error(`No component named "${wanted}". The library has: ${known.join(", ")}.`);
    // The bot's list and the tagged built-ins (`ownComponents`); `choices` is the core's own interaction protocol, whatever a tag says. No other name is kept here.
    const yours = this.ownComponents().includes(name) || UNLISTED_COMPONENTS.includes(name);
    return {
      name, yours, command: library.command(name), usage: library.catalog([name]),
      ...(yours ? {} : { note: `Not on your list yet: ask Maintainer with <component name="${name}">add it to my list</component> before you show it.` }),
    };
  }

  /**
   * M7-O05: the plugin that stands behind worker `id` (the one that started it, or the bot started it for that plugin's message), as the extra of the turn that takes
   * its report or note: that turn is checked as the plugin's, as the run it came from was. Nothing for a worker nobody's plugin started.
   */
  pluginBehind(id: string | null | undefined): { plugin?: string } {
    const plugin = id ? (this.workerViews.get(id) ?? this.claudeWorkerHost?.core.get(id))?.startedBy?.plugin : undefined;
    return plugin ? { plugin } : {};
  }

  /** A Claude worker's run ended: its report goes to this head as the app's message (waking it, or queued behind its turn). */
  workerReport(text: string, workerId?: string, run?: number): boolean {
    if (this.shuttingDown || this.problem || this.profile.problem) return false;
    try {
      const turn = (this.options.primary ?? this.host).deliverTo(this.engine, text, null, { origin: "app", report: true, ...this.pluginBehind(workerId) });
      if (workerId) turn.reportOf = workerId;
      this.relayIfCallInWork(turn, workerId, "report", run);
      return true;
    }
    catch (error) { this.log(`claude worker report not delivered: ${(error as Error).message}`); return false; }
  }

  /** Call-in routes in the owner bot's settings. */
  get callInWork(): CallInWorkBook {
    const bot = this.owner;
    bot.workers.callInWorkBook ??= new CallInWorkBook({ load: () => bot.store.loadSettings().callInWork, save: (work) => bot.store.saveSetting("callInWork", work) });
    return bot.workers.callInWorkBook;
  }
  callInWorkBook: CallInWorkBook | null = null;

  linkCallInWork(workerId: string, run?: number, interruptedRun?: number) {
    const turn = this.turn ?? this.owner.turn;
    if (turn?.open && turn.callIn && turn.callInAsked) {
      this.callInWork.link(workerId, turn.callIn, turn.callInAsked, turn.callInBy, run, turn.callInMention);
    } else if (run !== undefined && interruptedRun !== undefined) {
      try { this.callInWork.continueInterrupted(workerId, interruptedRun, run); }
      catch (error) { this.log(`continued call-in route not saved: ${(error as Error).message}`); }
    }
  }

  /** `turn` takes a worker's report or note: if that worker was started for a bot's @, its reply goes back there too. */
  relayIfCallInWork(turn: Turn, workerId: string | null | undefined, news: CallInRelay["news"], run?: number) {
    const relay = this.callInWork.relay(workerId, news, run);
    if (relay && turn.open && turn.origin !== "tidy") turn.relayTo = relay;
  }

  relayFollowUp(turn: Turn, status: Status, record: ChatRecord | null, error?: string) {
    const relay = turn.relayTo;
    if (!relay || turn.reportReceived) return;
    this.sendCallInFollowUp(relay, { status: status === "done" ? "done" : status === "stopped" ? "stopped" : "failed", visible: !!record, error }, record);
  }

  private sendCallInFollowUp(relay: CallInRelay, end: TurnEnd, record: ChatRecord | null) {
    const told = this.callInWork.followUp(relay, end);
    if (!told) return;
    if (told.kind === "reply" && record) this.owner.options.callInFollowUp?.(relay.caller, relay.asked, record, relay.by, relay.mention);
    else if (told.kind === "noReply") this.owner.options.callInFollowUpMissed?.(relay.caller, relay.asked, told.why, relay.by, relay.mention);
    try { this.callInWork.finishReport(relay); }
    catch (error) { this.log(`call-in route not saved: ${(error as Error).message}`); }
  }

  /** Show a worker note in the owner's chat and deliver it to the head: this one (its own worker), or for a worker moved here
   * from another bot (`engine`: the worker's engine) the head of that engine when the chat has it, else the main head (`headOr`). */
  workerNote(note: Pick<WorkerNote, "kind" | "name" | "message" | "files"> & Partial<Pick<WorkerNote, "id" | "run" | "stillRunning">>, text: string, engine?: Engine): boolean {
    const bot = this.options.primary ?? this.host;
    if (this.shuttingDown || this.problem || this.profile.problem || bot.shuttingDown) return false;
    try {
      bot.add({ id: newId(), role: "relay", text: workerNoteLine(note), date: toSwiftDate() });
      // Plugins hear what a worker said, not the app's still-running note.
      if (!note.stillRunning) this.owner.options.workerNoted?.({ ...(note.id ? { id: note.id } : {}), kind: note.kind, message: note.message });
      this.relayIfCallInWork(bot.deliverTo(engine ? bot.recordsBook.headOr(engine) : this.engine, text, null, { origin: "app", ...this.pluginBehind(note.id),
        ...(note.stillRunning ? {} : { workerNote: { kind: note.kind, tail: workerNoteTail(text) } }) }), note.id, "note", note.run);
      return true;
    } catch (error) { this.log(`worker note not delivered: ${(error as Error).message}`); return false; }
  }

  /**
   * The one entry for every app-managed worker's items, whatever engine runs it (shared-core spec S4b). Workers are
   * not the head's: their items come whether or not the head is awake (never dropped as an old head's), and only
   * their own bookkeeping happens here (the book, the step that started one, approvals, usage, speed),
   * never the coordinator's turn. Their state is the ledger's (`projectWorker`).
   */
  onWorkerOutput(item: HeadItem) {
    if (this.shuttingDown && item.kind !== "subagentEnded" && item.kind !== "permissionCancelled") return;
    switch (item.kind) {
      // Each usage's own spend (the core's), never a running total.
      case "usage": if (item.totalCost > 0 || totalTokens(item.tokens) > 0) this.options.usage?.(this.owner.profile.name, item.totalCost, item.tokens); return;
      case "request": this.noteRequest(item.request); return;
      case "rateLimits": this.options.rateLimits?.(item.engine, item.limits); return;
      case "connectionLost": if (item.parent) this.cutOffByNetwork.add(item.parent); return;
      case "permissionDenied": this.showDenial(item); return;
      case "workerReport": this.workerReported(item); return;
      case "workerNote": this.workerNoted(item); return;
      case "managedPending": this.onItemPending(item.pending); return;
      case "permission":
        if (this.routeWorkerApproval(this.workerApprovals, item)) return;
        return this.ask(this.workerApprovals, item, null);
      case "permissionCancelled":
        for (const [id, approval] of this.approvals) if (approval.head === this.workerApprovals && approval.requestId === item.requestId) this.settle(id, NO_LONGER_NEEDED, false);
        this.options.agents?.approvalCancelled?.(this.hostFacts(), item.requestId);
        return;
    }
    this.noteProgressOf(item);
    if (item.kind === "toolUse") this.noteToolCall(item);
    const handled = this.onSubagentItem(item);
    // A run whose end reached the ledger before its opening items did (Codex hands them over after the call that ended
    // it, e.g. a start that failed at once): its end shows now, over the opening's "running".
    const opened = item.kind === "subagentStarted" ? this.workerViews.get(item.id) : undefined;
    if (opened && opened.status !== "running") this.projectWorker(opened);
    if (handled) return;
    // The step in the coordinator's turn that started it.
    const turn = this.turn;
    if (item.kind === "toolUse" && item.parent === null && turn?.open && turn.origin !== "tidy") {
      turn.steps.push({ id: item.id, kind: "subagent", tool: item.tool, title: item.title, detail: item.detail, failed: false, done: false });
      this.emitSteps(turn);
    }
  }

  /**
   * The turn a worker is handed off in, as its job: workers handed off in one turn are listed as one job unless their
   * bot named one (app_handoff's `group`). Titled by the user's words (else the turn's), first 20 characters. In a turn
   * about a matter (ticket mode's wake-up, a worker's report) it joins that matter; a report's text titles nothing.
   */
  jobOfTurn(): { turnId: string; title: string; group?: string } | undefined {
    const turn = this.turn ?? (this.options.primary as Bot | undefined)?.turn;
    if (!turn) return undefined;
    const report = turn.report || turn.reportOf;
    // A report's own worker says the matter: the turn may also have been told of another one.
    const of = (turn.reportOf ? jobOf(this.subagents.get(turn.reportOf) ?? {}).group : undefined) ?? turn.matter;
    if (of) return of.id.startsWith("t:") ? { turnId: of.id.slice(2), title: of.title } : { turnId: turn.id, title: of.title, group: of.title };
    const said = turn.userId ? this.owner.records.find((record) => record.id === turn.userId)?.text : undefined;
    const words = (typeof said === "string" && said.trim() ? said : report ? "" : turn.words).replace(/\s+/g, " ").trim();
    return { turnId: turn.id, title: [...words].length > 20 ? `${[...words].slice(0, 20).join("")}…` : words };
  }

  /** Whether a Codex or Antigravity head keeps work it must stay awake for (its workers, a report turn to come). */
  onItemPending(pending: boolean) {
    this.managedPending = pending;
    // A line held for a report that will not come goes on.
    if (!this.turn && this.queue.length) this.host.next();
    if (!pending && !this.turn && !this.queue.length) this.scheduleIdle();
    if (!pending) this.checkSettingsHold();
  }

  /**
   * One of its workers' ledger records changed (WorkerCore `projected`): its row (subagents.json), its chip, its
   * registry entry and the step that started it follow, through status.ts and nothing else. The end of a run is told
   * once, here (`subagentEnded`): the step is done, a silent turn reports it, its cards stop being at work.
   */
  projectWorker(record: WorkerLedgerRecord, atStart = false) {
    this.workerViews.set(record.id, record);
    // A chip still in the turn under way (not yet in a reply) is the newest.
    const pending = this.turn?.tasks?.some((task) => task.id === record.id) ? { backgroundTasks: this.turn.tasks } as unknown as ChatRecord : null;
    const projected = projectWorker(this.subagents, pending ? [...this.records, pending] : this.records, record);
    if (projected.chip && projected.chip !== pending) this.changed(projected.chip);
    const row = projected.row;
    // A row the start itself changed (a worker cut off by a crash, or a row older than its ledger) was told to nobody:
    // the log, the plugins and the windows still hold the old state, so the next projection of it tells it in full.
    if (row && atStart && (projected.rowChanged || projected.ended)) this.changedAtStart.add(record.id);
    if (!row || atStart || (!projected.rowChanged && !this.options.agents && !this.changedAtStart.has(record.id))) return;
    if (projected.ended) this.subagentEnded(record.id);
    else if (projected.rowChanged) this.markWorkerStep(record.id, projected.stepFailed);
    // A row that did not change (every old worker, re-projected when its head starts) is told to the registry and
    // nothing else: no save, no view, no `subagent.updated` (the log holds this state; 230 of them at one start made
    // runtime.start wait about 5 s), and the line that sent it is not drawn again.
    if (!projected.rowChanged && !projected.ended && !this.changedAtStart.delete(record.id)) {
      if (!row.parentID) this.options.agents?.observed(this.hostFacts(), row, this.workerViews.get(row.id));
      return;
    }
    this.subagentChanged(row, false, true);
  }

  /** The step that started a worker shows how its latest run ended (a report left unresolved later fails it too). */
  markWorkerStep(id: string, failed: boolean) {
    const mark = (steps: StepRecord[] | undefined) => {
      const step = steps?.findLast((candidate) => candidate.id === id);
      if (!step || step.failed === failed) return !!step;
      step.failed = failed;
      return true;
    };
    if (mark(this.turn?.steps)) { if (this.turn) this.emitSteps(this.turn); return; }
    for (let i = this.records.length - 1; i >= Math.max(0, this.records.length - 80); i--) {
      if (mark(this.records[i]!.steps)) { this.persist(true); return; }
    }
  }

  /**
   * At start: what its ledger says of its workers, before any core is up (a Codex or Antigravity core comes with its
   * head). One it still lists at work was cut off when the app went away: it is interrupted, in the ledger too.
   */
  projectLedgerAtStart() {
    const ledger = ledgerAtStart(this.workerLedgerFile, this.subagents, (line) => this.log(line));
    if (!ledger) return;
    const { records, restored } = ledger;
    for (const record of records) {
      if (restored.has(record.id)) this.changedAtStart.add(record.id);
      this.projectWorker(record, true);
    }
    // Historical worker cards left in running/starting state in old chat.json records are marked interrupted so they never spin forever.
    let orphaned = false;
    for (const line of this.records) for (const card of line.workerCards ?? []) {
      if (card.status !== "running" && card.status !== "starting") continue;
      card.status = "interrupted";
      card.error = "The worker's record is gone; the app went away while it was at work.";
      orphaned = true;
    }
    if (records.length || orphaned) { this.saveSubagents(); this.persist(true); }
  }

  /** What the constructor of `Bot` does about workers (M7-S60, moved from it in the same order): the ledger first, then the Claude workers. */
  restoreAtStart() {
    // Subagents that were running when the app went away went with their process. App-managed workers are their
    // ledger's: shown as it says (one it still lists at work was cut off), until their core is up.
    this.projectLedgerAtStart();
    // A worker its ledger does not have yet (an old journal not imported until its core is up) stopped, as before.
    if (this.subagents.stopRunning(undefined, (subagent) => this.workerViews.has(subagent.id))) this.saveSubagents();
    // Claude workers in the ledger (or still only in claude-workers.json): restored (one at work when the app went away
    // is interrupted), and a report that never reached this head is handed over again once the bot is up.
    if (capabilitiesOf(this.engine).workersRunIn === "own-process" && (existsSync(this.workerLedgerFile) || existsSync(claudeWorkersFile(this.store.directory)))) {
      const workers = this.ensureClaudeWorkers();
      setTimeout(() => { if (!this.shuttingDown) workers.redeliver(); }, 0).unref?.();
    }
  }

  /** This head's app-managed workers, whatever the engine (workers.ts): its Codex or Antigravity head, or its Claude workers. */
  get workerHost(): WorkerHost | null {
    if (capabilitiesOf(this.engine).workersRunIn === "own-process") return this.claudeWorkerHost;
    const head = this.head as (AgentHead & { workerHost?: unknown }) | null;
    if (isWorkerHost(head?.workerHost)) return head.workerHost;
    return isWorkerHost(head) ? head : null;
  }

  /** The worker host holding this subagent of its own, when it is an app-managed worker (`load`: Claude's workers are read from their journal if they are not yet). */
  workerHostFor(nativeId: string, load = false): WorkerHost | null {
    const record = this.subagents.get(nativeId);
    if (!record || !isWorkerType(record.type)) return null;
    if (load && capabilitiesOf(this.engine).workersRunIn === "own-process" && !this.claudeWorkerHost && this.claudeWorkersOn() && !this.shuttingDown) this.ensureClaudeWorkers();
    const host = this.workerHost;
    return host?.listWorkers().some((worker) => worker.id === record.id) ? host : null;
  }

  /** Its worker host told who owns each of its workers, as the registry has it (a move made while the host was not up). */
  syncWorkerOwners() {
    const host = this.workerHost;
    const port = this.options.agents;
    if (!host || !port) return;
    const moved = port.movedOut(this.engine);
    for (const worker of host.listWorkers()) {
      const entry = moved.get(worker.id);
      const wanted: WorkerOwner | null = entry ? { botId: entry.owner.botId, name: entry.ownerName, agentId: entry.agentId } : null;
      if ((worker.owner?.botId ?? null) === (wanted?.botId ?? null)) continue;
      const set = host.setWorkerOwner(worker.id, wanted);
      if (!set.ok) this.log(`worker ${worker.id}: owner not set yet (${set.reason})`);
    }
  }

  /**
   * Gives one of its workers to another bot (or back: null), through its worker host. Null: it is no worker of a host that is up
   * now; its host is told when it starts (`syncWorkerOwners`).
   */
  setWorkerOwner(nativeId: string, owner: WorkerOwner | null): WorkerOwnerResult | null {
    for (const bot of this.members) {
      if (!bot.subagents.get(nativeId)) continue;
      return bot.workerHostFor(nativeId, true)?.setWorkerOwner(nativeId, owner) ?? null;
    }
    return null;
  }

  /**
   * The owner's follow-up or stop for one of the workers this bot hosts (any engine, through its WorkerHost). A follow-up to a
   * worker whose Codex or Antigravity head is asleep wakes that head first (the worker lives in it).
   */
  async commandWorker(nativeId: string, action: { kind: "message"; text: string; resumeRun?: number } | { kind: "stop" }): Promise<WorkerSendResult | { ok: true; how: "stopped" }> {
    const holder = this.members.find((bot) => bot.subagents.get(nativeId));
    if (!holder) return { ok: false, reason: "No such agent here." };
    let host = holder.workerHostFor(nativeId, true);
    // A waiting worker is stopped through its host too: its head may have gone to sleep meanwhile.
    if (!host && (action.kind === "message" || holder.workers.workerViews.get(nativeId)?.wait) && capabilitiesOf(holder.engine).workersRunIn === "head" && isWorkerType(holder.subagents.get(nativeId)?.type)) {
      try { holder.ensureHead(); }
      catch (error) { return { ok: false, reason: `Its host could not start: ${(error as Error).message}` }; }
      host = holder.workerHostFor(nativeId);
    }
    if (!host) return { ok: false, reason: action.kind === "stop" ? "It is not at work." : "It is not an app-managed worker this bot can reach now." };
    if (action.kind === "stop") return (await host.stopWorker(nativeId)) ? { ok: true, how: "stopped" } : { ok: false, reason: "It is not at work." };
    // No await from here to the send.
    const refused = action.resumeRun === undefined ? null : resumeRefusal(host.listWorkers().find((w) => w.id === nativeId), action.resumeRun);
    if (refused) return { ok: false, reason: refused };
    return await host.sendToWorker(nativeId, action.text);
  }

  /** The run a Resume continues (null: none). */
  resumeRunOf(id: string): number | null {
    const record = this.workerViews.get(id);
    return record ? resumableRun({ ...record, state: workerState(record) }) : null;
  }

  // ---- Worker waits (app_wait): what the bot's wait routines ask of its workers ----

  private waitHolder(engine: Engine, id: string) {
    return this.members.find((bot) => bot.engine === engine && bot.subagents.get(id)) ?? this.members.find((bot) => bot.subagents.get(id));
  }

  /** Where the worker a wait routine is for stands: still in the run that asked, waiting, moved on, or unknown. */
  waitingWorker(engine: Engine, id: string, routine: string): "running" | "waiting" | "dropped" | "gone" {
    const record = this.waitHolder(engine, id)?.workers.workerViews.get(id);
    if (!record) return "gone";
    if (record.wait?.routine !== routine) return record.status === "running" ? "running" : "dropped";
    // A report on its way to the coordinator goes first: a wake now would start a run that drops it.
    return record.status === "running" || record.cleanup === "pending" || record.report.state === "pending" || record.report.state === "dispatching" ? "running" : "waiting";
  }

  /** Every member's workers that wait. */
  waitingWorkers(): { engine: Engine; id: string; routine: string }[] {
    return this.members.flatMap((bot) => [...bot.workers.workerViews.values()]
      .filter((record) => record.wait && record.status !== "running")
      .map((record) => ({ engine: bot.engine, id: record.id, routine: record.wait!.routine })));
  }

  /** What a fresh worker is told of the one that waited. */
  waitingTask(engine: Engine, id: string): { name: string; group?: string; instructions: string } | null {
    const record = this.waitHolder(engine, id)?.workers.workerViews.get(id);
    return record ? { name: record.name, ...(record.group ? { group: record.group } : {}), instructions: record.instructions } : null;
  }

  /** Resumes it in its own session ("cold": its cache window has passed; "gone": it cannot be; "dropped": it moved on). */
  async wakeWorker(engine: Engine, id: string, routine: string, words: string): Promise<"sent" | "busy" | "cold" | "gone" | "dropped"> {
    const state = this.waitingWorker(engine, id, routine);
    if (state !== "waiting") return state === "running" ? "busy" : state;
    try {
      const sent = await this.commandWorker(id, { kind: "message", text: words });
      if (sent.ok) return "sent";
      if ("cold" in sent && sent.cold) return "cold";
      this.log(`worker ${id}: not woken after its wait: ${sent.reason}`);
      return "busy" in sent && sent.busy ? "busy" : "gone";
    } catch (error) {
      this.log(`worker ${id}: not woken after its wait: ${(error as Error).message}`);
      return "gone";
    }
  }

  /** Ends its wait with no resume, its report going to its owner with `note` in front. False: no core holds that wait. */
  async endWorkerWait(engine: Engine, id: string, note: string, routine?: string): Promise<boolean> {
    const holder = this.waitHolder(engine, id);
    const record = holder?.workers.workerViews.get(id);
    if (!holder || !record?.wait || (routine && record.wait.routine !== routine)) return false;
    try {
      const host = holder.workers.reachWorkerHost(id);
      return host ? await host.stopWorker(id, note) : false;
    } catch (error) {
      this.log(`worker ${id}: its wait could not be ended: ${(error as Error).message}`);
      return false;
    }
  }

  /** Its wait was checked: the row says when. */
  workerWaitChecked(engine: Engine, id: string, routine: string, at: number, broken: boolean): void {
    const holder = this.waitHolder(engine, id);
    const row = holder?.subagents.get(id);
    if (!holder || row?.wait?.routine !== routine) return;
    row.wait = { ...row.wait, lastCheck: toSwiftDate(at), broken };
    holder.workers.subagentChanged(row, false, false);
  }

  /** The host of one of this member's workers, its Codex or Antigravity head woken for it when it sleeps. */
  reachWorkerHost(id: string): WorkerHost | null {
    const host = this.workerHostFor(id, true);
    if (host || capabilitiesOf(this.engine).workersRunIn !== "head" || !isWorkerType(this.subagents.get(id)?.type)) return host;
    this.host.ensureHead();
    return this.workerHostFor(id);
  }

  /** A worker another bot owns ended a run: its report goes to the registry, which hands it to the owner. */
  workerReported(item: Extract<HeadItem, { kind: "workerReport" }>) {
    const port = this.options.agents;
    if (port?.report) { port.report(this.hostFacts(), { nativeId: item.id, run: item.run, status: item.status, text: item.report }); return; }
    this.log(`worker ${item.id} reported for an owner, but there is no registry: its report stays in its row`);
  }

  /** A worker another bot owns sent a note: the registry hands it to the owner. */
  workerNoted(item: Extract<HeadItem, { kind: "workerNote" }>) {
    const port = this.options.agents;
    if (port?.note) { port.note(this.hostFacts(), { nativeId: item.id, run: item.run, kind: item.noteKind, name: item.name, message: item.message, files: item.files, ...(item.stillRunning ? { stillRunning: true as const } : {}) }); return; }
    this.log(`worker ${item.id} sent a note for an owner, but there is no registry: it was dropped`);
  }

  /** Subagent bookkeeping (subagents.json). True when the item was the subagent's own (not the turn's). */
  onSubagentItem(item: HeadItem): boolean {
    switch (item.kind) {
      case "toolUse":
        if (this.subagents.toolUse(item)) this.host.subagentChanged(this.subagents.get(item.parent ?? item.id));
        return item.parent !== null;
      case "toolResult": {
        const wasRunning = this.subagents.get(item.id)?.status === "running";
        if (this.subagents.toolResult(item)) {
          // A nested Agent result changes both the parent's tool step and the child's record.
          this.host.subagentRowBook.markDirty(item.id);
          this.host.subagentChanged(this.subagents.get(item.parent ?? item.id));
        }
        if (wasRunning && this.subagents.get(item.id)?.status !== "running") this.host.subagentEnded(item.id);
        // The call that started it (not a SendMessage call's result) came back with claude's connection error.
        if (this.subagents.get(item.id)?.id === item.id) this.noteSubagentEnd(item.id, item.output);
        return item.parent !== null;
      }
      case "subagentRuntime":
        if (this.subagents.runtime(item.id, item.runtime, item.model)) this.host.subagentChanged(this.subagents.get(item.id), true);
        return true;
      case "subagentWaitingOn":
        if (this.subagents.waitingOn(item.id, item.on)) this.host.subagentChanged(this.subagents.get(item.id), true);
        return true;
      case "subagentOutput":
        if (this.subagents.output(item.id, item.counter, item.tokens)) this.host.subagentChanged(this.subagents.get(item.id), true);
        return true;
      case "subagentExecution":
        if (this.subagents.execution(item.id, item.execution)) this.host.subagentChanged(this.subagents.get(item.id));
        return true;
      case "subagentText":
        if (this.subagents.text(item.parent, item.text)) this.host.subagentChanged(this.subagents.get(item.parent), true);
        return true;
      case "subagentUser":
        if (this.subagents.said(item.parent, item.text, item.from)) this.host.subagentChanged(this.subagents.get(item.parent), true);
        return true;
      case "subagentStarted":
        // Initial ownership comes from the Agent call, never from whichever turn is now visible.
        if (this.subagents.started(item, undefined, isWorkerType(item.type) ? this.jobOfTurn() : undefined)) this.host.subagentChanged(this.subagents.get(item.id));
        if (item.background) this.addBackgroundTask(this.subagents.get(item.id)?.id ?? item.id, "agent", item.description);
        // A worker started for a bot's @: its news goes back to that bot (`callInWork`).
        if (isWorkerType(item.type)) this.linkCallInWork(item.id, item.execution?.run, item.interruptedRun);
        // A worker for handed-over work: its report carries the hand-back.
        if (capabilitiesOf(this.engine).workersRunIn === "head" && this.turn?.conducted && this.turn.handoffId && (item.type === "codex-worker" || item.type === "agy-worker" || item.type === "ccb-core:component-editor")) {
          this.managedTaskHandoffs.set(item.id, this.turn.handoffId);
        }
        return true;
      case "subagentEnded": {
        const known = this.subagents.get(item.id)?.id ?? this.subagents.list.find(child=>child.agentID===item.id)?.id;
        // A worker's chip is its ledger's (`projectWorker`); other background work ends here.
        if (!isWorkerType((known ? this.subagents.get(known) : undefined)?.type)) this.endBackground(known ?? item.id, item.status, item.summary);
        const ended = this.subagents.ended(item);
        // A notification says more than the error, so a failed one counts if any line is it.
        if (known && (item.status.toLowerCase() === "failed" || item.status.toLowerCase() === "error" || this.cutOffByNetwork.has(known) || isConnectionError(item.summary ?? ""))) {
          this.noteSubagentEnd(known, connectionErrorLine(item.summary ?? ""));
        }
        if (ended) {
          this.host.subagentEnded(ended.id);
          this.host.subagentChanged(ended);
        }
        return true;
      }
      case "subagentWaiting":
        return true;
      default:
        return false;
    }
  }

  /** Earlier runs of a resumed subagent are immutable once a run ends; cache them per (record, runs count). */
  private readonly earlierRunsCache = new WeakMap<SubagentRecord, { count: number; runs: SubagentHistory["runs"] }>();
  /** Last step-visible state emitted for a top-level subagent (`turn.steps` / `message.updated`), keyed by subagent id. */
  private readonly stepViewStamp = new Map<string, string>();

  private earlierRuns(subagent: SubagentRecord): SubagentHistory["runs"] {
    const count = subagent.runs ?? 0;
    if (!count) return [];
    const cached = this.earlierRunsCache.get(subagent);
    if (cached && cached.count === count) return cached.runs;
    try {
      const runs = this.store.readSubagentSteps(subagent.id).runs;
      this.earlierRunsCache.set(subagent, { count, runs });
      return runs;
    } catch (error) {
      this.log(`subagent ${subagent.id} steps cannot be read: ${String(error)}`);
      return [];
    }
  }

  /** It changed: saved, its view sent, and the step that sent it (status, count) drawn again. */
  subagentChanged(subagent: SubagentRecord | undefined, progress = false, redrawLine = true) {
    if (!subagent) return;
    this.saveSubagents(progress && subagent.status === "running", subagent);
    if (!subagent.parentID) this.options.agents?.observed(this.hostFacts(), subagent, this.workerViews.get(subagent.id));
    this.rowsChanged();
    // The current run's tail is in memory; earlier runs (immutable once ended) are cached per run count.
    const live = subagent.runs ? { runs: this.earlierRuns(subagent), steps: subagent.steps } : undefined;
    this.emit({ type: "subagent.updated", botId: this.id, subagent: subagentView(subagent, this.speaker, this.subagents, this.engine, live, this.resumeRunOf(subagent.id)) });
    const top = subagent.parentID ? this.subagents.get(subagent.parentID) ?? subagent : subagent;
    const turnStep = this.turn?.steps.findLast((step) => step.id === top.id);
    let record: ChatRecord | undefined;
    let recStep: StepRecord | undefined;
    if (redrawLine) {
      for (let i = this.records.length - 1, seen = 0; i >= 0 && seen < 80; i--, seen++) {
        const candidate = this.records[i]!;
        if (candidate === this.turn?.record) continue;
        const found = candidate.steps?.findLast((step) => step.id === top.id);
        if (found) { record = candidate; recStep = found; break; }
      }
    }
    if (!turnStep && !recStep) return;
    // Skip emitting `turn.steps` / `message.updated` when nothing the step chip shows changed (so EventTap coalescing holds, CS-19).
    const sat = this.subagents.satelliteOf?.(top.id);
    const stamp = `${turnStep ? `t:${this.turn!.id}:${turnStep.done ? 1 : 0}:${turnStep.failed ? 1 : 0}` : ""}|${recStep ? `m:${record!.id}:${recStep.done ? 1 : 0}:${recStep.failed ? 1 : 0}` : ""}|${top.description}|${top.status}|${toolCount(top)}|${top.wait ? 1 : 0}|${sat ? `${sat.place}:${sat.state}` : ""}`;
    if (this.stepViewStamp.get(top.id) === stamp) return;
    if (this.stepViewStamp.size > 500) this.stepViewStamp.clear();
    this.stepViewStamp.set(top.id, stamp);
    if (turnStep && this.turn) this.emitSteps(this.turn);
    if (record) this.emit({ type: "message.updated", botId: this.id, message: this.messageView(record) });
  }

  /** A subagent ended: the step that sent it is done, and a silent turn will have to say what came of it. */
  subagentEnded(id: string) {
    const subagent = this.subagents.get(id);
    if (!subagent) return;
    if (!subagent.parentID) this.options.agents?.ended(this.hostFacts(), subagent, this.workerViews.get(subagent.id));
    // One another bot owns: its news is that bot's (its report is routed there), so no turn of this head reports it.
    const moved = !subagent.parentID && (this.options.agents?.movedOut(this.engine).has(subagent.id) ?? false);
    this.endSubagentTasks(subagent.id);
    const mark = (steps: StepRecord[] | undefined) => {
      const step = steps?.findLast((candidate) => candidate.id === id);
      if (!step) return false;
      step.done = true;
      step.failed = subagent.status === "failed";
      return true;
    };
    if (!mark(this.turn?.steps)) {
      for (let i = this.records.length - 1; i >= Math.max(0, this.records.length - 80); i--) {
        if (mark(this.records[i]!.steps)) { this.persist(true); break; }
      }
    }
    if (moved) { /* routed to its owner */ }
    else if (this.turn && this.turn.origin !== "tidy") this.turn.ended.push(id);
    else this.turns.subagentEnded(id);
    if (!this.turn && !this.queue.length && !this.tidying) this.scheduleIdle();
    this.checkSettingsHold();
  }

  /** Whether this turn hands its work back now (`takeHandback`): not while a worker it started for the hand-off owns it. */
  takeHandback(turn: Turn): boolean {
    const id = turn.handoffId;
    if (capabilitiesOf(this.engine).workersRunIn === "head" && turn.conducted && id && [...this.managedTaskHandoffs.values()].includes(id)) {
      this.managedHandbacks.add(id);
      return false;
    }
    return turn.conducted;
  }

  /** The return routes of a hand-off that stopped (or of all of them) are gone. */
  forgetReturnRoutes(handoffId?: string) {
    for (const [task, id] of [...this.managedTaskHandoffs]) if (!handoffId || id === handoffId) this.managedTaskHandoffs.delete(task);
    if (handoffId) this.managedHandbacks.delete(handoffId); else this.managedHandbacks.clear();
  }

  /** A subagent's call returned or it ended with claude's connection error: then it waits for the network like the bot. */
  noteSubagentEnd(id: string, text: string) {
    const subagent = this.subagents.get(id);
    if (!subagent || subagent.status === "running" || !(this.cutOffByNetwork.has(id) || isConnectionError(text))) return;
    this.cutOffByNetwork.delete(id);
    this.recordOutage({ subagents: [id] });
  }

  /** Words for the work that holds a model/effort restart back (the queue card). */
  ownWorkWords(): string {
    const parts: string[] = [];
    const subagents = this.inHeadSubagents.length;
    if (subagents) parts.push(`${subagents} ${capabilitiesOf(this.engine).nativeSubagents ? "subagent" : "worker"}${subagents === 1 ? "" : "s"}`);
    else if (this.managedPending) parts.push("its workers");
    if (this.backgroundWorkRunning) parts.push("background tasks");
    if (this.outage) parts.push("the network to come back");
    return parts.join(", ") || "its work";
  }
}
