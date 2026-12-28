import { runPromise } from "../effect/runtime";
import { ticketsOf } from "./tickets";
import { confirmRetiredHead, retireHead } from "./restart";
import { HTML_PREVIEW_TOOL, isHtmlVisualTool, type HtmlRenderRef } from "../../contract/html-render";
import { previewChatHtml } from "../app-tools/html-preview";
import { readHtmlRender, removeHtmlRender } from "../app-tools/html-render-store";
import { HtmlDrafts } from "./html-drafts";
import { isTabTool, tabMcpTools } from "../app-tools/tab-tools";
// BotHead (M7-S51): the process of a bot and its session. Starting the head (`ensureHead`: which CLI, which session, a new one
// when its prompt changed), what a head starts with (`sessionStart`, `settingsTarget`), taking a new model or effort in place
// (`canSwitchInPlace`, `switchInPlace`), a new session (`newSession`), the reply line a turn writes (`place`), and sleeping:
// the idle timer, the tidy, `maintenance` and `internal` turns. It owns the fields of that state (`head`, `session`,
// `briefing`, `tidying`, `idleTimer`, `startedFresh` ...). It follows the bridge convention of `core/bot/context.ts`: the moved
// bodies are what they were in `Bot` and say `this.options`, `this.restartPending`, `this.onItem(...)`; the BRIDGE BLOCK below is
// every name it borrows, one forwarder each: the shared names through `ctx`, `Bot`'s own (and BotRestart's, through `Bot`) through
// `host`. A forwarder that sets another owner's field is allowed only until the refinement cards replace it by a named
// transition on the owner. `Bot` keeps a one-line delegate (and accessors for the fields) for every name moved here.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ContractError } from "../../contract";
import { workerCacheWindowMs } from "../../contract/worker-cache-window";
import { AGY_EXECUTION_BLOCKED } from "../agent/agy";
import { AGY_GROUP_UNCONFIRMED, AgyAcpHead } from "../agent/agy-acp-head";
import { CLAUDE_AGENT_GUARD, CLAUDE_APP_SERVER, CLAUDE_APP_TOOLS, CLAUDE_ROUTINE_TOOLS, type ClaudeWorkers } from "../agent/claude-workers";
import { CodexHead, type HeadItem } from "../agent/codex";
import { ClaudeHead, type HeadExit } from "../agent/head";
import { appTools, supportsHtmlReplies } from "../app-tools/registry";
import { chartForKind } from "../chart-skill";
import { capabilitiesOf } from "../agent/capabilities";
import type { HotSettings } from "../agent/hot-settings";
import type { Bot } from "../bot";
import { isBotTool, WORKER_DEFAULT_TOOL, type BotToolName, type ToolCaller } from "../bot-tools";
import { APP_SETTINGS_TOOL } from "../app-tools/app-settings";
import { APP_RESTART_BOT_TOOL } from "../app-tools/restart-bot";
import type { BotContext } from "./context";
import type { Engine, Heads } from "../heads";
import { CACHE_TTL_MS, WARM_WINDOW_MS, type Outage } from "../network-resume";
import { isPlainOK, type BotPrompts } from "../prompts";
import { ruleAsNote } from "../prompt-arch/notes";
import { GRAPHIC_REPLY_RULE, visualReplyNote } from "../prompt-arch/words";
import type { BotSettingsView } from "../../contract";
import type { GraphicModeBlocked } from "../../contract/views-settings";
import { markGraphicReply, newId, toSwiftDate, type ChatRecord } from "../store/records";
import type { BotStore, HeadState } from "../store/bot-store";
import type { SubagentRecord } from "../subagents";
import { reportOwed, Satellites, type WorkerCoreFactory } from "../worker-core";
import { PROMPT_SESSION_DIVIDER, type AgentHead, type Approval, type BotOptions, type Origin, type PresetTurnIds, type SessionStart, type Turn } from "./types";
import { sleep } from "./view-functions";

export class BotHead {
  constructor(private readonly host: Bot, private readonly ctx: BotContext) {}

  // ---- Bridge: the names borrowed from `Bot` (one line each) ----
  private get options(): BotOptions { return this.ctx.options; }
  private get store(): BotStore { return this.ctx.store; }
  private get engine(): Engine { return this.ctx.engine; }
  private get owner(): Bot { return this.ctx.owner; }
  private get profile() { return this.ctx.profile; }
  private get heads(): Heads { return this.ctx.heads; }
  private get sharesChat(): boolean { return this.ctx.sharesChat; }
  private requireEngineRoute(head: Engine, from?: Engine) { this.ctx.requireEngineRoute(head, from); }
  private log(line: string) { this.ctx.log(line); }
  private get readOnly(): boolean { return this.host.readOnly; }
  private get approvals(): Map<string, Approval> { return this.host.approvals; }
  private get draining() { return this.host.draining; }
  private get managedPending(): boolean { return this.host.managedPending; }
  private get outage(): Outage | null { return this.host.outage; }
  private get queue(): Turn[] { return this.host.queue; }
  private get shuttingDown(): boolean { return this.host.shuttingDown; }
  private get steered(): Map<string, Turn> { return this.host.steered; }
  private get allowRules(): string[] { return this.host.allowRules; }
  private get backgroundWorkRunning(): boolean { return this.host.tasks.backgroundWorkRunning; }
  private get inHeadSubagents(): SubagentRecord[] { return this.host.tasks.inHeadSubagents; }
  private get routineStorePath(): string | null { return this.host.routines.routineStorePath; }
  private get workerCore(): WorkerCoreFactory { return this.host.workers.workerCore; }
  private get turn(): Turn | null { return this.host.turn; }
  private get turns() { return this.host.turns; }
  private get ignoreResults(): number { return this.host.ignoreResults; }
  private add(record: ChatRecord, options?: { archive?: boolean }) { this.host.add(record, options); }
  private begin(turn: Turn, head?: AgentHead) { this.host.begin(turn, head); }
  private async botTool(head: AgentHead, name: BotToolName, args: Record<string, unknown>, caller?: ToolCaller): Promise<unknown> {
    // A worker's preview only draws (no reply to attach to): its own files, answered by the bot's workers (workers.ts).
    if (name === HTML_PREVIEW_TOOL && caller === "worker") return this.host.botTool(name, args, caller);
    if (isHtmlVisualTool(name)) {
      // The call belongs to the turn current when it arrives. html-render.ts (parse5, KaTeX) is loaded on the first chart tool
      // call, not at startup (startup-budget.test.ts); live() runs after that await, so a turn that ended or was replaced
      // meanwhile refuses, and no await falls between that check and the attach below (CS-02).
      const turn = this.turn;
      const { attachHtmlRender } = await import("../app-tools/html-render");
      const live = () => caller !== "worker" && !this.readOnly && !this.shuttingDown &&
        this.head === head && this.turn === turn && turn?.open === true && turn.head === head && turn.origin !== "tidy";
      if (!turn || !live()) {
        throw new Error("HTML attachments require the current coordinator reply.");
      }
      const workspace = args.file === undefined ? undefined : {
        project: this.profile.folder, artifacts: this.ctx.paths.artifacts, worktree: this.owner.options.worktree?.()?.cwd,
      };
      if (name === HTML_PREVIEW_TOOL) {
        const drafts = (turn.drafts ??= new HtmlDrafts());
        const started = drafts.start();
        const output = await previewChatHtml(args, this.options.htmlPreviewTheme?.() ?? "dark", live, workspace);
        if (live()) {
          const shot = { ...output.metadata, document: output.document };
          const code = drafts.keep(args, shot);
          if (code) output.metadata.preview = code;
          // claude's own turn shows nothing until it ends, and may end with nothing for the user: no draft to come and go.
          if (turn.origin !== "background" && drafts.preview(turn.messageId, args, started, shot)) this.host.emitSteps(turn);
        }
        return output;
      }
      const refs = turn.record?.htmlRenders ?? [];
      const warnings: string[] = [];
      const preview = (code: string) => turn.drafts?.kept(code);
      const copying: Array<() => Promise<void>> = [];
      const ref = attachHtmlRender(this.owner.store.directory, turn.messageId, refs, args, workspace, { warnings, preview, copying });
      if (copying.length) {
        // A data copy across volumes is slow and runs beside the daemon; the reply may have ended meanwhile (CS-02).
        for (const copy of copying) await copy();
        if (!live()) {
          removeHtmlRender(this.owner.store.directory, ref.id);
          throw new Error("HTML attachments require the current coordinator reply.");
        }
      }
      if (!refs.includes(ref)) {
        // Read again: another attachment may have joined the line during a copy.
        const held = turn.record?.htmlRenders ?? [];
        // The page learns which draft this card takes over before the line carries it.
        const document = turn.drafts && readHtmlRender(this.owner.store.directory, turn.messageId, ref.id);
        // By code, the draft to take over is the one that shows that preview (or its file's), never just the latest.
        const kept = args.preview === undefined ? undefined : turn.drafts?.kept(String(args.preview));
        const source = args.preview === undefined ? args : { file: kept?.file, data: kept?.data };
        if (document && turn.drafts!.adopt(source, Buffer.from(document, "base64").toString("utf8"), ref.id)) this.host.emitSteps(turn);
        if (turn.record) {
          turn.record.htmlRenders = [...held, ref];
          this.host.changed(turn.record);
        } else this.place(turn, ref);
      }
      return {
        ...ref, ...(warnings.length ? { warnings } : {}),
        message: `Shown where you write <render id="${ref.id}"/> in your reply; without a tag it is shown above your reply. Do not restate what the chart shows; write only what it doesn't.`,
      };
    }
    if (isTabTool(name) && caller !== "worker" && (this.head !== head || this.turn?.head !== head)) {
      throw new Error("The tab tool's coordinator turn is no longer active.");
    }
    if (isTabTool(name) && (this.head !== head || this.hasChangedTabTools())) {
      throw new Error("The tab tool inventory changed. Start another turn after the bot reloads it.");
    }
    if ((name === APP_SETTINGS_TOOL || name === APP_RESTART_BOT_TOOL) && this.head !== head) throw new Error(`${name} requires the active coordinator head.`);
    if (name === WORKER_DEFAULT_TOOL && (this.head !== head || this.turn?.origin === "tidy")) {
      throw new Error("Project default worker requires the active coordinator head outside a tidy turn.");
    }
    return this.host.botTool(name, args, caller);
  }
  private claudeWorkersOn(): boolean { return this.host.workers.claudeWorkersOn(); }
  private ensureClaudeWorkers(): ClaudeWorkers { return this.host.ensureClaudeWorkers(); }
  private newTurn(origin: Origin, words: string, userId: string | null, ids?: PresetTurnIds): Turn { return this.host.newTurn(origin, words, userId, ids); }
  private next() { this.host.next(); }
  private onExit(head: AgentHead, exit: HeadExit) {
    if (exit.groupUnconfirmed && head.groupConfirmedGone) this.retiringAcp = head;
    this.host.onExit(head, exit);
  }
  private onItem(head: AgentHead, item: HeadItem) { this.host.onItem(head, item); }
  private onWorkerOutput(item: HeadItem) { this.host.onWorkerOutput(item); }
  private prompts(): BotPrompts { return this.host.prompts(); }
  private promptHash(): string { return this.host.promptHash(); }
  private routinesTool(args: Record<string, unknown>) { return this.host.routines.routinesTool(args); }
  private settingsView(): BotSettingsView { return this.host.settingsView(); }
  private syncWorkerOwners() { this.host.syncWorkerOwners(); }
  private updated() { this.host.updated(); }
  // The restart state it reads is BotRestart's (through `Bot`); it clears it through `Bot`'s named transitions:
  private get settingsGeneration(): number { return this.host.settingsGeneration; }
  private get settingsHold() { return this.host.settingsHold; }
  private get restartRecovery(): boolean { return this.host.restartRecovery; }
  private get restartProviderTurn() { return this.host.restartProviderTurn; }
  private get restartWorkerRecords() { return this.host.restartWorkerRecords; }
  private get restartWorkersSince() { return this.host.restartWorkersSince; }

  // ---- Fields owned here (`Bot` reads and writes them through accessors) ----
  head: AgentHead | null = null;
  private retiringAcp?: AgentHead;
  startupActive = false;
  /** Tidying memory.md before it sleeps. */
  tidying = false;
  session!: HeadState;
  /** The next head is a new session: its first message carries the wake briefing. */
  briefing = true;
  /** The plugins' Claude parts its process started with (1.x's `loadedPluginStamp`). */
  loadedPluginStamp: string[] | null = null;
  /** What its process has cost so far (claude's `total_cost_usd`, a running total; 1.x's `sessionCost`). */
  sessionCost = { last: 0 };
  idleTimer: NodeJS.Timeout | null = null;
  /** While tidying, what `maintenance` waits for: a report turn's reply, or no words when it should look again (`tidyLooksAgain`). */
  tidyFollowUp: ((text?: string) => void) | null = null;
  /** No worker is owed any more, or a message waits: the tidy looks at what is left. A turn under way ends the wait with its reply. */
  tidyLooksAgain() { if (!this.turn) this.tidyFollowUp?.(); }
  /** The workers a tidy started, by the run it started: only these it waits for, and only their reports are hidden, also after it. */
  private tidyWorkers = new Map<string, number | undefined>();
  /** Whether what the maintenance turn under way starts is its own (not a new head's first turn: that goes on with your work). */
  private takesWorkers = true;
  /** You sent a worker a follow-up since the tidy began: the sleep is put off, as for a message. */
  private followedUp = false;
  /** A worker's run began (`byPlugin`: a plugin's). In a tidy's turn it is the tidy's; a later run begun elsewhere no longer is. */
  workerStarted(id: string, run: number | undefined, byPlugin: boolean) {
    const turn = this.turn;
    // An @ call-in's turn is a "tidy" too, but no tidy is under way then; the turn of a tidy worker's late report counts.
    const own = turn?.origin === "tidy" && (this.tidying ? this.takesWorkers : !!turn.reportOf && this.isTidyWorker(turn.reportOf));
    if (own && !byPlugin) this.tidyWorkers.set(id, run);
    else if (this.tidyWorkers.get(id) !== run) this.tidyWorkers.delete(id);
  }
  /** Your follow-up reached worker `id`: what it reports is for you, whichever turn was under way. */
  workerFollowedUp(id: string) { this.tidyWorkers.delete(id); this.followedUp = true; this.tidyLooksAgain(); }
  isTidyWorker(id: string): boolean { return this.tidyWorkers.has(id); }
  private get tidyWorkerOwed(): boolean {
    return [...this.tidyWorkers.keys()].some((id) => {
      const r = this.host.workers.workerViews.get(id);
      return !!r && (r.status === "running" || !!r.cleanup || reportOwed(r.report.state));
    });
  }
  /** The next start opens a fresh session even if the current session still looks resumable. */
  freshSessionPending = false;
  /** ensureHead began a new session for the message being sent (its briefing says it all; no restart note). */
  startedFresh = false;
  /** The new session has been served its first message. */
  endFresh() { this.startedFresh = false; }

  /**
   * When the coordinator itself last made a model call (ms), on every engine: its session's prompt cache is warm only for WARM_WINDOW_MS
   * after it (Claude's has a 1-hour TTL). It lives in `session` (so head.json keeps it and a restart or core swap hands it over with
   * the session); a new session clears it. Null: not known (a session from an older head.json, or one Codex or Antigravity ran before
   * their clock was kept), which forces nothing.
   */
  get lastModelAt(): number | null { return this.session.lastModelAt ?? null; }
  /** Puts the model clock to `at` (null forgets it); `modelCalled` is the live transition, this one is for a restore and for tests. */
  setModelClock(at: number | null) { if (at === null) delete this.session.lastModelAt; else this.session.lastModelAt = at; }
  /** When head.json last got the clock (it is written at most once a minute while the model works, and at every handover). */
  private lastModelSavedAt = 0;
  /** The coordinator's own model call came in just now. */
  modelCalled() {
    const now = Date.now();
    this.setModelClock(now);
    if (now - this.lastModelSavedAt >= 60_000 || now < this.lastModelSavedAt) { this.lastModelSavedAt = now; this.store.saveHead(this.session); }
  }
  /**
   * The session's prompt cache is cold: its last model call is older than the warm window, so resuming would send the whole
   * conversation again at the full price. The one exception, kept narrow: a session handed over by a restart or a core swap (`adopted`: a
   * cut-off turn or its workers were in flight) is resumed as it is while the cache's real TTL has not passed; past CACHE_TTL_MS nothing
   * of it is warm, so even that starts afresh. Unknown age (null) forces nothing. Never cold while the session holds work only it can
   * reach (`sessionHoldsWork`): a new one would lose it.
   */
  cacheCold(adopted = this.adoptedSession): boolean {
    if (!capabilitiesOf(this.engine).idleSessionEnds || !this.session.started || this.briefing || this.lastModelAt === null) return false;
    if (Date.now() - this.lastModelAt <= (adopted ? CACHE_TTL_MS : WARM_WINDOW_MS)) return false;
    return !this.sessionHoldsWork();
  }

  /**
   * Work that lives in this session and that a new session could not reach. A coordinator whose workers run in its head (the Codex
   * thread, the Antigravity ACP head) sees only its own conversation's workers (`sessionScoped`), so the session is kept while one of
   * them (by the member's ledger) is at work, owes its report (pending or being handed over), or waits for the restart's next head to
   * resume it (interrupted by the restart whose hand-over no head has taken yet, or in the old journal's hand-over). The coordinator's
   * own turn the restart cut off (`restartProviderTurn`, not yet taken up by a head) holds it too: only this thread can continue it
   * (`restartCoordinatorRead`), and a new thread would drop the queued message as "Restart continuation paused". A Claude worker
   * is its own process and seen from any session: nothing is held, nor for a worker that waits (app_wait: every later
   * conversation sees it). CS-19 shortcut: a report already delivered (waiting for a
   * checkpoint decision), an unresolved one and a crash's interruption hold nothing, so a stuck record never pins a session for good.
   */
  sessionHoldsWork(keepsSessionKey = false): boolean {
    if (capabilitiesOf(this.engine).workersRunIn !== "head") return false;
    if (this.restartProviderTurn) return true;
    if (this.restartWorkerRecords?.some((w) => w.wasActive || w.reportPending)) return true;
    const owner = this.session.sessionId.toLowerCase();
    const since = this.restartWorkersSince;
    for (const r of this.host.workers.workerViews.values()) {
      if ((r.ownerSessionId ?? "").toLowerCase() !== owner) continue;
      // A replacement under the same app session key (a new Codex thread) still sees a Claude worker and its report.
      if (keepsSessionKey && r.adapter === "claude-process") continue;
      if (r.status === "running" || r.status === "new" || r.report.state === "pending" || r.report.state === "dispatching") return true;
      if (since !== undefined && r.status === "interrupted" && r.interruptedBy === "restart" && (r.endedAt ?? 0) >= since) return true;
    }
    return false;
  }

  /**
   * The head an idle sleep (not a quit) is ending: its exit ends the session (`head-events.ts` `onExit`). It stays set until that exit
   * takes it, even past `sleep()`'s own wait (an Antigravity head reports its exit up to ACP_EXIT_DEADLINE_MS after `terminate`).
   */
  private sleepingHead: AgentHead | undefined;
  /** Whether `head` is exiting because the bot went to sleep while idle (a quit's tidy is no sleep: it keeps what the engine keeps); clears it. */
  takeSlept(head: AgentHead): boolean {
    if (this.sleepingHead !== head) return false;
    this.sleepingHead = undefined;
    return true;
  }

  /** A session handed over by the old core is resumed as it is once (a cut-off turn goes on exactly where it stopped). */
  adoptedSession = false;

  // ---- Transitions (M7-S57): the only way another part of the bot changes `head`, `session`, `briefing` or `tidying` ----
  /** Its process is running: this is the head now. */
  attach(head: AgentHead) { this.head = head; }
  /** Its process is gone: there is no head. */
  detach() { this.head = null; }
  /** The session's first line came: it has started. */
  sessionStarted() { this.session.started = true; }
  /** The session goes by this id from now on (the id its process reported). */
  sessionRenamed(sessionId: string) { this.session.sessionId = sessionId; }
  /** An earlier session goes on as it was (a conversation saved, or the one a lost network cut off): it is resumed, so no wake briefing. */
  sessionResumed(session: string | Readonly<HeadState>) {
    if (typeof session === "string") {
      const { tabToolStamp } = this.host.restarts.savedPromptHash(session);
      const { lastModelAt } = this.session;
      this.session = { sessionId: session, started: true, ...(tabToolStamp ? { tabToolStamp } : {}), ...(lastModelAt !== undefined ? { lastModelAt } : {}) };
    } else this.session = { ...session };
    this.briefing = false;
  }
  /** An earlier session goes on as `session` says (a restart or a core swap handed it over). */
  sessionAdopted(session: HeadState) { this.session = session; }
  /** The session was handed over (`adopted`): its first message goes as it is, once. */
  adoptedAs(adopted: boolean) { this.adoptedSession = adopted; }
  /** The next head starts the session afresh even if it looks unchanged (a manual restart). */
  freshSessionAsked() { this.freshSessionPending = true; }
  /** The briefing is due again, unless the session never started (an exit that keeps the session). */
  briefingDue() { this.briefing = !this.session.started; }
  /** The wake briefing has been given. */
  briefingGiven() { this.briefing = false; }
  /** It tidies its notes: nothing goes to sleep or switches meanwhile. */
  tidyStart() { this.tidying = true; }
  /** The tidy is over (or it goes back to what it was before a nested one: `was`). */
  tidyEnd(was = false) { this.tidying = was; }

  private harmlessHead?: AgentHead;
  /** Why this head cannot render HTML replies now (graphic mode), or null when it can. */
  get htmlBlocked(): GraphicModeBlocked | null {
    if (this.readOnly) return "readOnly";
    if (!supportsHtmlReplies(this.engine) || (this.head && this.head === this.harmlessHead)) return "unsupported";
    return null;
  }
  get canRenderHtml(): boolean { return this.htmlBlocked === null; }
  /** Graphic mode's rule as a note for a turn a head starts itself (a worker's report), null while graphic replies are off. */
  graphicRule(): string | null { return this.graphicReplies ? this.visualNote(true) : null; }
  /** What ticket mode has to say in a report turn a head opens itself; not in the tidy's. */
  dueNote(): string | null { return this.tidying ? null : ticketsOf(this.owner).running.headNote(); }
  /** The per-turn visual note as the polished and slides switches stand now; `report`: the turn brings a worker's report. */
  visualNote(report: boolean): string {
    const { slidesMode: slides, polishedMode: polished } = this.owner.settings;
    if (!slides && !polished) return ruleAsNote(this.options.graphicReplyRule?.() ?? GRAPHIC_REPLY_RULE);
    const root = this.options.bundledSkillsRoot;
    // A head offered app_read has no other file reader: the note names the selectors that tool serves (`drawingMethod`).
    const appRead = appTools(this.engine).some((tool) => tool.name === "app_read");
    return ruleAsNote(visualReplyNote({ slides, polished, report, appRead, skillFolder: root ? join(root, "chart") : undefined }));
  }
  /** `CodexConfig.drawingMethod`: a drawing method's text for app_read, while the visual note has a switch on; else null. */
  drawingMethod(path: string): string | null {
    const { slidesMode, polishedMode } = this.owner.settings;
    if ((path !== "method:polished" && path !== "method:slides") || !this.graphicReplies || !(slidesMode || polishedMode)) return null;
    try {
      const { chart } = chartForKind(this.options.bundledSkillsRoot, "recipe");
      return chart === "index" ? null : chart.read(path);
    } catch { return null; }
  }
  /**
   * Graphic mode for a turn the head starts itself (a worker's report; config `graphicRule`), as `Delivery.compose` decides it for the others.
   * Off while tidying: that report turn is the tidy's (`HeadEvents.backgroundTurn`), and compose gives a tidy turn no rule.
   */
  get graphicReplies(): boolean { return !this.tidying && this.owner.settings.graphicMode && this.canRenderHtml; }

  /** Review R13: the head whose app_handoff has `host` (and so may be told the places, routed-tools.ts). */
  private hostHead?: AgentHead;
  /** Whether the head running now was given app_handoff's `host` (CS-18: app_list_models lists places only then). */
  get offersHost(): boolean { return !!this.head && this.head === this.hostHead; }
  private retiringTabHead?: AgentHead;

  hasChangedTabTools(): boolean {
    return this.options.tabToolStamp?.() !== this.session.tabToolStamp;
  }

  retiringTabProcess(head: AgentHead): boolean { return this.retiringTabHead === head; }

  get tabRetirementPending(): boolean { return !!this.retiringTabHead; }

  async finishTabRetirement(head?: AgentHead): Promise<void> {
    const old = this.retiringTabHead ?? head;
    if (!old) return;
    const retry = this.retiringTabHead === old;
    this.retiringTabHead = old;
    await runPromise(retry ? confirmRetiredHead(old) : retireHead(old));
    if (old.pid > 0) this.options.ledger.forget(old.pid);
    this.retiringTabHead = undefined;
  }

  /** The tools changed: the next head is a new conversation, said in the chat, and its first message carries the wake briefing. */
  private replaceForChangedTools() {
    this.owner.appNotice("This bot's tools changed. This message will start a new conversation. The previous conversation is still in your chat history.");
    if (capabilitiesOf(this.engine).toolTransport === "dynamicTools") {
      // Keep the app session key so CodexThreads.save records the replaced provider thread in its lineage.
      this.briefing = true;
    } else this.newSession();
    this.startedFresh = true;
  }

  ensureHead(): AgentHead {
    this.requireEngineRoute(this.engine, this.owner.engine);
    if (this.retiringAcp) {
      if (!this.retiringAcp.groupConfirmedGone?.()) throw new Error(AGY_GROUP_UNCONFIRMED);
      this.options.ledger.forget(this.retiringAcp.pid);
      this.retiringAcp = undefined;
    }
    if (this.retiringTabHead) throw new Error("The old tab bot process tree is still stopping.");
    if (this.head?.retiring) throw new Error("ACP is stopping. Wait for process group exit.");
    if (this.head?.running) return this.head;
    if (this.shuttingDown) throw new ContractError("core_unavailable", "The core is shutting down.");
    if (this.host.settings.retiringHead) throw new ContractError("conflict", "The previous head's process tree has not finished.");
    // It fell asleep before its switch of engine was done: it wakes on the new one.
    this.host.settings.applySleepingSwitch();
    this.requireEngineRoute(this.engine, this.owner.engine);
    this.host.restarts.release();
    this.loadedPluginStamp = this.options.pluginStamp?.() ?? null;
    const extraTools = this.options.tabTools?.() ?? [];
    const tabToolStamp = this.options.tabToolStamp?.();
    const toolsChanged = tabToolStamp !== this.session.tabToolStamp;
    const capability = capabilitiesOf(this.engine);
    if (this.session.started && toolsChanged && !capability.toolInventoryKeepsSession && !this.restartRecovery) {
      this.replaceForChangedTools();
    }
    const prompts = this.prompts();
    // claude keeps the system prompt a session was created with (--resume ignores a new one): when the app's
    // has changed since (or "Restart bot" asks, or head.json has no hash yet), this is a new session, and its
    // first message carries the wake briefing. Codex refreshes its instructions on resume, and agy is given
    // them again on session/load, so only claude is told apart.
    const adopted = this.adoptedSession;
    this.adoptedSession = false;
    const fixedPrompt = capabilitiesOf(this.engine).launchPromptFixed;
    if (this.session.started && !this.briefing && (this.freshSessionPending || (fixedPrompt && !adopted && this.session.promptHash !== this.promptHash()))) {
      this.newSession();
      this.startedFresh = true;
      if (fixedPrompt) this.owner.add({ id: newId(), role: "divider", text: PROMPT_SESSION_DIVIDER, date: toSwiftDate() });
    }
    // Its last model call is older than the cache's warm window: resuming would write the whole conversation again at the full
    // price (eeg, 2026-11-17: 243,988 tokens written, none read), so it starts afresh from memory.md and the chat instead, as a
    // wake does. A session handed over by a restart (a cut-off turn) is resumed as it was until the cache's real TTL has passed.
    else if (this.cacheCold(adopted)) {
      this.log(`its prompt cache is cold (last model call ${Math.round((Date.now() - this.lastModelAt!) / 60_000)} min ago): a new session instead of resuming`);
      this.newSession();
      this.startedFresh = true;
    }
    this.freshSessionPending = false;
    const resume = this.session.started && !this.briefing;
    if (!resume) this.session.promptHash = this.promptHash();
    if (tabToolStamp) this.session.tabToolStamp = tabToolStamp;
    else delete this.session.tabToolStamp;
    const launch = this.options.launch?.() ?? { subagentHourCache: false };
    const start = this.sessionStart(resume, prompts);
    // An app-made worktree: the session starts there; the project's .bot (memory, inbox) stays reachable.
    const tree = this.owner.options.worktree?.() ?? null;
    let head: AgentHead;
    if (this.engine === "agy") {
      if (!this.options.agyConfig) throw new Error("Antigravity is not available here.");
      const config = this.options.agyConfig(this.profile, { command: "agy", extraTools,
        cacheWindowMs: (engine, model) => workerCacheWindowMs(this.options.launch?.().workerCacheWindow, engine, model),
        cwd: tree?.cwd ?? this.profile.folder, ...(tree ? { addDirs: tree.addDirs } : {}), sessionId: start.sessionId, resume: start.resume,
        bypassPermissions: launch.agyBypassPermissions === true, workerBypassPermissions: () => { const now = this.options.launch?.(); return now?.agyWorkerBypassPermissions ?? now?.agyBypassPermissions === true; }, model: this.settingsView().agyModel, effort: start.effort, workerChoice: () => { const choices = this.owner.choices(); return { model: choices.agyWorkerModel, effort: choices.agyWorkerEffort }; }, systemPrompt: prompts.system, workerInstructions: prompts.codexWorkerSystem, ...(this.options.agyWorkerInstructions ? { workerInstructionsFor: ({ rules }: { rules?: import("../orchestration/default-rules").OrchestrationRules }) => this.options.agyWorkerInstructions!(rules) } : {}), skillRoots: start.skillRoots ?? [], processStarted: pid => this.options.ledger.record(pid), browser: (name, args, caller) => this.botTool(head, name, args, caller), routines: (args) => this.routinesTool(args), canStartReport: (taskId) => this.canStartReport(taskId), graphicRule: () => this.graphicRule(), dueNote: () => this.dueNote(), });
      if (config.transport !== "acp") throw new ContractError("conflict", AGY_EXECUTION_BLOCKED);
      const restarted = this.restartWorkersSince;
      head = new AgyAcpHead(config, { onItem: item => this.onItem(head, item), onExit: exit => this.onExit(head, exit) }, undefined,
        { core: this.workerCore, sink: (item) => this.onWorkerOutput(item), ...(restarted === undefined ? {} : { restart: { since: restarted, taken: () => this.host.restarts.restartResumed() } }) });
    } else if (this.engine === "codex") {
      if (!this.options.codexConfig) throw new Error("Codex is not available here.");
      const base = this.options.codexConfig(this.profile, { ...start, workerInstructions: prompts.codexWorkerSystem, ...(this.options.codexWorkerInstructions ? { workerInstructionsFor: () => this.options.codexWorkerInstructions!() } : {}), codexModel: this.heads.codexModel, routinesFile: this.routineStorePath });
      const config = tree ? { ...base, cwd: tree.cwd, writableRoots: [...new Set([...(base.writableRoots ?? []), ...tree.addDirs])] } : base;
      if (this.restartRecovery && config.resume) {
        const thread = config.threads.thread(config.sessionId);
        if (!thread || (config.workerInstructions && !config.threads.isManaged(config.sessionId, thread, { extraTools, tabToolStamp }))) {
          // Read before restartResumed() drops the restart's records.
          const refuse = !thread || this.sessionHoldsWork(true);
          this.host.restarts.restartResumed();
          this.host.restarts.recoveryEnded();
          if (refuse) {
            this.freshSessionAsked();
            throw new Error("Mixed Codex conversation mapping unavailable; identity retained, no replacement or replay.");
          }
          // Nothing only the old thread can reach: an ordinary tool change.
          this.replaceForChangedTools();
          if (tabToolStamp) this.session.tabToolStamp = tabToolStamp;
          else delete this.session.tabToolStamp;
          return this.ensureHead();
        }
      }
      const restartWorkers=this.restartWorkerRecords;
      const restartTurn=this.restartProviderTurn;
      const restartRecovery=this.restartWorkersSince;
      this.host.restarts.restartResumed();
      head = new CodexHead({...config, extraTools, tabToolStamp, graphicRule: () => this.graphicRule(), dueNote: () => this.dueNote(), drawingMethod: (path: string) => this.drawingMethod(path),
        browser: (name, args, caller) => this.botTool(head, name, args, caller), restartWorkers, restartRecovery, restartTurn, strictResume:this.restartRecovery && config.resume,
        workerCore: this.workerCore, workerSink: (item) => this.onWorkerOutput(item)}, { onItem: item => {
        this.onItem(head, item);
      }, onExit: exit => this.onExit(head, exit) });
    } else {
      const base = this.options.headConfig(this.profile, start);
      const config = tree ? { ...base, cwd: tree.cwd, addDirs: [...new Set([...(base.addDirs ?? []), ...tree.addDirs])] } : base;
      // Claude's subagents are app-managed workers (claude-workers.ts): the app's tools come in over the control channel
      // and the native Agent/Task tool is gone. The hidden settings.json `claudeWorkers: "native"` keeps the native one.
      const workers = !config.harmless && this.claudeWorkersOn() ? this.ensureClaudeWorkers() : null;
      const siteTools = this.options.siteToolsFolder ? { siteToolsGuard: { folder: this.options.siteToolsFolder } } : {};
      // app_routines comes on the same server, also for the native fallback (which gets only that tool).
      // R13: `host` and app_list_models' places only while this head may name one,
      // and only when its worker core has the satellite adapter (made with the switch on). CS-19 shortcut: fixed for this
      // head's life (a switch toggle restarts no head): turned on later, it shows once this bot's worker core and head
      // start with it on (botlingd's next start, R12-wire); turned off, a `host` this head still offers is refused.
      const satellites = !!workers && Satellites.handoffOn(this.engine, this.options) && Satellites.takesHost(workers.core);
      const tools = satellites ? appTools("claude", { satellites }) : CLAUDE_APP_TOOLS;
      const available = [...(workers ? tools : [...CLAUDE_ROUTINE_TOOLS, ...tools.filter(tool => isHtmlVisualTool(tool.name))]), ...tabMcpTools(extraTools)];
      const appMcp = config.harmless ? null : { server: CLAUDE_APP_SERVER, tools: available };
      head = new ClaudeHead({ ...config, ...siteTools, ...(appMcp ? { appMcp } : {}), ...(workers ? { agentGuard: CLAUDE_AGENT_GUARD } : {}) }, {
        onItem: (item) => this.onItem(head, item), onExit: (exit) => this.onExit(head, exit),
        ...(appMcp ? { onAppTool: async (name: string, args: Record<string, unknown>) => name === "app_routines" ? this.routinesTool(args)
          : isBotTool(name) ? this.botTool(head, name, args, "coordinator") : workers ? workers.tool(name, args) : Promise.reject(new Error(`Unknown app tool ${name}.`)) } : {}),
      });
      this.harmlessHead = config.harmless ? head : undefined;
      this.hostHead = satellites ? head : undefined; // its app_handoff has `host` (`satellites` needs `workers`, so not harmless)
    }
    head.start();
    this.attach(head);
    // Workers it hosts for another bot: their host learns who owns them before any report goes out (a move made while it slept).
    if (capabilitiesOf(this.engine).workersRunIn === "head") this.syncWorkerOwners();
    this.sessionCost = { last: 0 };
    // ACP registers before its first RPC and takes ownership of registration failure itself.
    if (head.pid > 0 && !head.capabilities.registersOwnPid) {
      try { this.options.ledger.record(head.pid); }
      catch { this.log(`could not record head pid ${head.pid} for crash cleanup`); }
    }
    this.log(`head started pid ${head.pid} session ${this.session.sessionId}${resume ? " (resumed)" : " (new)"}`);
    this.store.saveHead(this.session);
    this.updated();
    return head;
  }

  /** What a head of this bot starts with now (its settings, plugins, instructions). */
  sessionStart(resume: boolean, prompts: BotPrompts): SessionStart {
    const plugins = this.options.plugins?.() ?? { dirs: [], env: {} };
    const choices = this.owner.choices();
    const launch = this.options.launch?.() ?? { subagentHourCache: false };
    return {
      sessionId: this.session.sessionId, resume, systemPrompt: prompts.system, pluginDirs: plugins.dirs, pluginEnv: plugins.env, pluginTools: plugins.tools ?? [], skillRoots: plugins.skillRoots ?? [], pluginMcp: plugins.mcpServers ?? {}, externalMcp: plugins.externalMcp ?? {},
      model: choices.model, effort: choices.efforts[this.engine], subagentModel: choices.subagentModel,
      subagentHourCache: launch.subagentHourCache, codexWorkers: choices.codexWorkers,
      addDirs: this.owner.options.addDirs?.() ?? [],
      // 1.x's "Auto-approve safe actions": on unless turned off.
      autoMode: launch.autoMode !== false, allowRules: this.allowRules,
      claudeBypassPermissions: launch.claudeBypassPermissions === true,
      codexBypassPermissions: launch.codexBypassPermissions === true,
    };
  }

  /** The model and effort a head of this engine would start with now (what a hot switch moves a running one to). */
  private settingsTarget(): HotSettings {
    if (this.engine === "agy") return { model: this.settingsView().agyModel, effort: this.owner.choices().efforts.agy ?? null };
    const prompts = this.prompts();
    const start = this.sessionStart(this.session.started, prompts);
    if (this.engine === "codex") {
      if (!this.options.codexConfig) return {};
      const config = this.options.codexConfig(this.profile, { ...start, workerInstructions: prompts.codexWorkerSystem, codexModel: this.heads.codexModel, routinesFile: this.routineStorePath });
      return { model: config.model ?? null, effort: config.effort ?? null };
    }
    const config = this.options.headConfig(this.profile, start);
    return { model: config.model ?? null, effort: config.effort ?? null };
  }

  /** Whether the running head would take the pending model/effort change in place (no restart needed). */
  canSwitchInPlace(head: AgentHead): boolean {
    const can = (head as { canApplySettings?: (target: HotSettings) => boolean }).canApplySettings;
    try { return typeof can === "function" && can.call(head, this.settingsTarget()); }
    catch { return false; }
  }

  /**
   * The running head takes its new model/effort in place, without a restart (Claude: `set_model`; Codex: the
   * next turn/start's override; Antigravity: `session/set_model`, where on). True: done, a divider says so,
   * and no restart is needed for it. False: not supported, refused or failed; the restart path applies.
   */
  async switchInPlace(head: AgentHead): Promise<boolean> {
    const apply = (head as { applySettings?: (target: HotSettings) => Promise<boolean> }).applySettings;
    if (typeof apply !== "function") return false;
    const generation = this.settingsGeneration;
    let switched = false;
    try { switched = await apply.call(head, this.settingsTarget()); }
    catch (error) { this.log(`switching its model/effort in place failed: ${(error as Error).message}`); }
    if (!switched || this.head !== head || !head.running) {
      this.log("its model/effort could not be switched in place: it restarts for it instead");
      return false;
    }
    // Changed again meanwhile: the newer change still waits (a later message applies it).
    if (generation !== this.settingsGeneration) return true;
    const shown = this.host.restarts.switchedInPlace();
    this.owner.add({ id: newId(), role: "divider", text: `Switched → ${shown}`, date: toSwiftDate() });
    this.log(`switched to ${shown} in place, without a restart`);
    return true;
  }

  /** A new session for the next wake (after a sleep, or a resume claude no longer had). */
  newSession() {
    if (capabilitiesOf(this.engine).keepsConversationRecord && !this.readOnly) {
      this.store.saveSetting("agyConversation", undefined);
      this.store.saveSetting("agyRecovery", undefined);
    }
    this.host.delivery.forgetQueuedNote();
    this.freshSessionPending = false;
    // A new object: the old session's model clock (`lastModelAt`) stays behind with it.
    this.session = { sessionId: randomUUID(), started: false };
    this.briefing = true;
    this.host.recordsBook.forgetReactions();
    this.host.cards.forgetBriefed();
  }

  /** The turn's reply line, put in the chat once it has something to show. */
  place(turn: Turn, render?: HtmlRenderRef): ChatRecord {
    if (turn.record) return turn.record;
    const record: ChatRecord = { id: turn.messageId, role: "bot", text: "", date: toSwiftDate(), turnID: turn.id, state: "streaming", engine: this.engine };
    markGraphicReply(record, turn.graphicMode);
    if (this.sharesChat) record.seenBy = [this.engine];
    if (render) record.htmlRenders = [render];
    turn.record = record;
    this.add(record, { archive: false });
    return record;
  }

  scheduleIdle() {
    this.clearIdle();
    if (!this.head?.running || this.turn || this.queue.length || this.approvals.size || this.tidying || this.shuttingDown || this.managedPending) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.sleep();
    }, this.options.idleMs);
  }

  clearIdle() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  /**
   * Whether a report turn the head keeps itself may go out now. The tidy takes the report on its own memory update, whatever
   * waits in line and while quitting too (`maintenance`); any other worker's waits until the tidy is over.
   */
  private canStartReport(taskId: string): boolean {
    if (this.turn || this.draining) return false;
    if (this.tidying) return this.isTidyWorker(taskId);
    return !this.shuttingDown && (!this.queue.length || !!this.settingsHold || this.turns.reportGoesFirst);
  }

  /** `Bot.sleep(tidy: true)`: memory.md is tidied, then the head ends. Nothing under way is cut off. */
  async sleep({ tidyMs = this.options.tidyTimeoutMs ?? 5 * 60_000 } = {}): Promise<void> {
    const head = this.head;
    if (!head?.running || this.turn || this.queue.length || this.approvals.size || this.tidying) return;
    // A subagent (or a Codex worker) at work in the background would end with the process: wait for it.
    // So would a command or Monitor it left running in the background (1.x's `hasBackgroundWorkRunning`).
    // Cut off by the network, it keeps its session for when the network is back.
    if ((this.inHeadSubagents.length || this.managedPending || this.backgroundWorkRunning || this.outage || this.steered.size) && !this.shuttingDown) { this.scheduleIdle(); return; }
    this.clearIdle();
    this.followedUp = false;
    this.tidyStart();
    this.updated();
    this.log("idle: tidying its notes, then going to sleep");
    if (tidyMs > 0 && !this.profile.ephemeral) {
      const reply = await this.maintenance(this.prompts().tidy, tidyMs, head, undefined, () => !this.followedUp && !this.queue.some((turn) => turn.open));
      if (reply !== null && !isPlainOK(reply)) this.log(`its tidy reply was not a plain OK: ${reply.slice(0, 200)}`);
    }
    // A worker is still at work (the time is over, or you wrote meanwhile), or its report is being shown: it stays awake for it, as before any sleep.
    const now = this.host.turn;
    if (this.head === head && head.running && !this.shuttingDown && (now ? now.origin !== "tidy" : this.managedPending)) {
      this.log("a worker is still at work: sleeping later");
      this.tidyEnd();
      this.updated();
      this.next();
      return;
    }
    if (this.head === head && head.running) {
      // An idle sleep, not a quit (shutdown sleeps too): the exit it causes ends the session on every engine, as Claude's always did.
      if (!this.shuttingDown) this.sleepingHead = head;
      try {
        head.finish();
        const exited = await Promise.race([head.exited.then(() => true), sleep(5_000).then(() => false)]);
        if (!exited) await head.terminate(1_000);
      } finally {
        // A head still running has not reported its exit yet: that exit takes the mark (`takeSlept`) when it comes.
        if (this.sleepingHead === head && !head.running) this.sleepingHead = undefined;
      }
    }
    this.tidyEnd();
    this.updated();
    // What the user said meanwhile wakes it again, in a new session.
    if (!this.shuttingDown) this.next();
  }

  /**
   * An app turn nobody sees that updates memory.md (the tidy, a handoff): its reply, or null when it did
   * not end in time. A head that hosts its workers hands the update to one and ends its turn: it is done when the
   * worker's report turn answers (1.x keeps its `internalReply` open while work is pending), or when no worker is
   * owed any more. Only for workers it started itself (`tidyWorkers`). `waits`: whether it still waits, asked each time something changed;
   * null: what it starts is no maintenance (`takesWorkers`), and nothing is waited for.
   */
  async maintenance(text: string, timeoutMs: number, head: AgentHead, briefed?: string[], waits: (() => boolean) | null = () => true): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    const wasTidying = this.tidying;
    this.tidyStart();
    this.takesWorkers = !!waits;
    try {
      let reply = await this.internal(text, timeoutMs, briefed);
      const owed = () => this.head === head && head.running && (this.turn?.origin === "tidy"
        // A Codex head shows another worker's report meanwhile: it is not cut off, but a quit does not wait for it.
        || (!!waits?.() && (this.turn ? !this.shuttingDown : this.managedPending && this.tidyWorkerOwed)));
      while (capabilitiesOf(this.engine).workersRunIn === "head" && reply !== null && owed() && Date.now() < deadline) {
        const said = await new Promise<string | null | undefined>((resolve) => {
          const timer = Number.isFinite(deadline) ? setTimeout(() => { this.tidyFollowUp = null; resolve(null); }, Math.max(0, deadline - Date.now())) : undefined;
          this.tidyFollowUp = (text) => { clearTimeout(timer); this.tidyFollowUp = null; resolve(text); };
        });
        if (said !== undefined) reply = said;
      }
      return reply;
    } finally {
      this.tidyEnd(wasTidying);
    }
  }

  /** An app turn nobody sees (the tidy): its reply, or null when it did not end in time. */
  private internal(text: string, timeoutMs: number, briefed?: string[]): Promise<string | null> {
    return new Promise((resolve) => {
      const turn = this.newTurn("tidy", text, null);
      turn.briefed = briefed;
      let settled = false;
      const settle = (value: string | null) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
      // No limit (quitting, as in 1.x): it takes as long as it takes.
      const timer = Number.isFinite(timeoutMs) ? setTimeout(() => {
        this.log("the tidy did not end in time");
        if (turn.open) {
          turn.open = false;
          if (this.turn === turn) this.turns.close();
          turn.resolve("stopped");
          // Its result, if it comes, belongs to nobody.
          if (turn.sent && turn.head?.running) { this.turns.ignoreNext(); turn.head.interrupt(); }
        }
        settle(null);
      }, timeoutMs) : undefined;
      turn.onReply = (reply) => settle(reply);
      void turn.done.then(() => settle(""));
      this.begin(turn, this.head ?? undefined);
    });
  }
}
