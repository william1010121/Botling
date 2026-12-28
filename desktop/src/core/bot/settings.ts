// BotSettings (M7-S48): heads, engine switching/handoff, model & effort settings.
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { collaborationChanged } from "../prompt-arch/notes";
import { ContractError, type BotSettingsView, type ResultOf } from "../../contract";
import { WorkerRoute } from "../../contract/views-settings";
import { AGY_EXECUTION_BLOCKED } from "../agent/agy";
import { verifyAcpRuntime } from "../agent/agy-acp-verify";
import type { Bot } from "../bot";
import { fromPromise } from "../effect/from-promise";
import { runPromise } from "../effect/runtime";
import { EFFORTS_BY_ENGINE, effortsFor, type EngineEfforts } from "../engine-defaults";
import { ENGINES, displayName, fitted, headsJSON, resolvePrimary, type Engine, type Heads } from "../heads";
import { capabilitiesOf } from "../agent/capabilities";
import { isPlainOK, type BotPrompts } from "../prompts";
import { codexWorkerDefaults, codexWorkersJSON } from "../settings";
import type { BotStore } from "../store/bot-store";
import { newId, toSwiftDate, type ChatRecord } from "../store/records";
import type { BotContext } from "./context";
import { confirmRetiredHead, retireHead } from "./restart";
import type { AgentHead, BotOptions } from "./types";
import { TicketTarget } from "../../contract/tickets";
import { ticketsOf } from "./tickets";

export class BotSettings {
  constructor(private readonly host: Bot, private readonly ctx: BotContext) {}

  // ---- Bridge: shared names via `ctx`, Bot's own via `host` ----
  private get options(): BotOptions { return this.ctx.options; }
  private get store(): BotStore { return this.ctx.store; }
  private get engine(): Engine { return this.ctx.engine; }
  private get owner(): Bot { return this.ctx.owner; }
  private get members(): Bot[] { return this.ctx.members; }
  private get peers(): Bot[] { return this.ctx.peers; }
  private get profile() { return this.ctx.profile; }
  private log(line: string) { this.ctx.log(line); }

  private get conductor() { return this.host.conductor; }
  private get readOnly() { return this.host.readOnly; }
  private get head() { return this.host.head; }
  private get turn() { return this.host.turn; }
  private get tidying() { return this.host.tidying; }
  private get approvals() { return this.host.approvals; }
  private get inHeadSubagents() { return this.host.tasks.inHeadSubagents; }
  private get managedPending() { return this.host.managedPending; }
  private get shuttingDown() { return this.host.shuttingDown; }
  private get session() { return this.host.session; }
  private sessionResumed(sessionId: string) { this.host.headRun.sessionResumed(sessionId); }
  private briefingGiven() { this.host.headRun.briefingGiven(); }

  private appPrimary(): Engine | null { return this.host.group.appPrimary(); }
  private updated() { return this.host.updated(); }
  private headsChanged(): void { return this.host.views.headsChanged(); }
  private add(record: ChatRecord, options?: { archive?: boolean }) { return this.host.add(record, options); }
  private newSession() { return this.host.newSession(); }
  private clearIdle() { return this.host.clearIdle(); }
  private maintenance(...args: Parameters<Bot["maintenance"]>) { return this.host.maintenance(...args); }
  private ensureHead(): AgentHead { return this.host.ensureHead(); }
  private wakeNote(): string { return this.host.delivery.wakeNote(); }
  private componentNote(): string { return this.host.componentNote(); }
  private prompts(): BotPrompts { return this.host.prompts(); }
  private withSavedMemory(prompt: string, switched: boolean) { return this.host.decisions.withSavedMemory(prompt, switched); }
  private showAppReply(raw: string) { return this.host.showAppReply(raw); }
  private scheduleIdle() { return this.host.headRun.scheduleIdle(); }
  private next(): void { return this.host.next(); }

  // ---- Owned state ----
  headsSettings!: Heads;
  switchTo: Engine | null = null;
  clearSwitchTo() { this.switchTo = null; }
  private handingOver = false;
  retiringHead: AgentHead | null = null;
  get switching(): boolean { return this.handingOver || this.retiringHead !== null; }
  setSwitching(value: boolean): void { this.handingOver = value; }

  // ---- Moved from `Bot` ----
  /** One head or two (1.x's Settings → Heads). An awake head that goes away tidies first. */
  async setHeads(engines: Engine[]): Promise<ResultOf<"heads.set">> {
    if (this.options.primary) return this.options.primary.setHeads(engines);
    const kept = ENGINES.filter((engine) => engines.includes(engine));
    if (!kept.length) throw new ContractError("bad_request", "A bot needs a head.");
    if (kept.includes("codex") && !this.options.codexConfig) throw new ContractError("conflict", "Codex is not available here.");
    if (kept.length > 3) throw new ContractError("bad_request", "Choose at most three engines.");
    if (kept.includes("agy")) {
      const config = this.options.agyConfig?.(this.profile, {command:"agy",cwd:this.profile.folder,sessionId:this.session.sessionId,resume:this.session.started});
      if (config?.transport !== "acp") throw new ContractError("conflict", AGY_EXECUTION_BLOCKED);
      verifyAcpRuntime(config.command);
    }
    const settings = this.headsSettings;
    // Its own head goes (1.x's `setHeads` / `switchEngine`): it runs on the other one, through a handoff.
    const target = kept.includes(this.engine) ? this.engine : kept[0]!;
    if (target === this.engine) this.switchTo = null;
    const switching = target !== this.engine ? target : null;
    settings.engines = kept;
    // A bot with no primary of its own keeps following the app's; one it has is kept if it still has that engine.
    if (settings.answerWith && !kept.includes(settings.answerWith as Engine)) settings.answerWith = fitted(settings, settings.answerWith, this.appPrimary());
    this.conductor.settings = settings;
    this.saveHeads(switching ?? undefined);
    for (const partner of this.peers.filter(peer => !kept.includes(peer.engine) || peer.engine === switching)) {
      if (target === partner.engine && capabilitiesOf(target).keepsConversationRecord) {
        const saved = partner.store.loadSettings();
        if (typeof saved.agyConversation === "string") this.store.saveSetting("agyConversation", saved.agyConversation);
        if (saved.agyRecovery) this.store.saveSetting("agyRecovery", saved.agyRecovery);
      }
      await partner.shutdown();
      this.host.group.dropPartner(partner.engine);
    }
    if (switching) this.switchEngine(switching);
    for (const bot of this.members) if (bot.head?.running) bot.pendingNote = [bot.pendingNote, collaborationChanged(settings.engines.join(", "))].filter(Boolean).join("\n\n");
    this.updated();
    this.headsChanged();
    if (this.retiringHead) await this.retryHandoff();
    else if (!this.switchTo && this.host.queue.length) this.next();
    return { engines: settings.engines };
  }

  /** Its own choices in bot.json (1.x's `model`, `effort`, `subagentModel`, `codexWorkers`). */
  choices(): { model: string | null; effort: string | null; efforts: EngineEfforts; subagentModel: string | null; subagentEffort: string | null; codexWorkers: { model: string | null; effort: string | null; fast: boolean | null } | null; agyWorkerModel: string | null; agyWorkerEffort: string | null; workerRoute: WorkerRoute | null } {
    const settings = this.store.loadSettings();
    const pick = (value: unknown, list: readonly string[]) => (typeof value === "string" && list.includes(value) ? value : null);
    const workers = codexWorkerDefaults(settings.codexWorkers);
    const parsedRoute = WorkerRoute.safeParse(settings.workerRoute);
    return {
      model: typeof settings.model === "string" ? settings.model : null,
      effort: pick(settings.effort, ["low", "medium", "high", "xhigh", "max"]),
      // Each engine's own effort, the old single one standing in where an engine has none.
      efforts: effortsFor(settings),
      subagentModel: typeof settings.subagentModel === "string" ? settings.subagentModel : null,
      subagentEffort: pick(settings.subagentEffort, EFFORTS_BY_ENGINE.claude),
      // None set: Codex's own config (~/.codex/config.toml).
      codexWorkers: workers.model || workers.effort || workers.fast !== null ? workers : null,
      // Antigravity workers' own model and effort; none: the same as its Antigravity head (agy-workers.ts).
      agyWorkerModel: typeof settings.agyWorkerModel === "string" && settings.agyWorkerModel.trim() ? settings.agyWorkerModel.trim() : null,
      agyWorkerEffort: pick(settings.agyWorkerEffort, EFFORTS_BY_ENGINE.agy),
      workerRoute: parsedRoute.success ? parsedRoute.data : null,
    };
  }

  /**
   * "Apply to all bots": this bot's engine set, models, effort and primary become the app's defaults
   * (its own primary is cleared, so it follows the app's). Heads go away or start as with Settings → Engines in
   * this bot; a head already running keeps its model until it next wakes, as with its own settings.
   */
  async applyEngineChoices(choices: { engines: Engine[]; model: string | null; efforts: EngineEfforts; codexModel: string | null; agyModel: string | null }) {
    const owner = this.owner;
    if (owner.readOnly) throw new ContractError("conflict", owner.problem ?? "Read-only.");
    if (owner.headsSettings.engines.join() !== choices.engines.join()) await owner.setHeads(choices.engines);
    // The old single effort goes: every engine has exactly the app's value for it (or its own default).
    owner.configure({ model: choices.model, effort: null, efforts: choices.efforts, codexModel: choices.codexModel, agyModel: choices.agyModel, primary: null });
  }

  /**
   * The app's engine defaults changed (1.x's `setSubagentModelDefault` / `setCodexWorkerDefaults`, which
   * set every bot): written into its bot.json and its other head's; a head already running keeps its own
   * until it next wakes, as with its own settings.
   */
  applyEngineDefaults(change: { codexWorkerFast?: boolean | null; subagentModel?: string | null; subagentEffort?: string | null; codexWorkers?: Record<string, unknown> | undefined; agyWorkerModel?: string | null; agyWorkerEffort?: string | null }) {
    const owner = this.owner;
    if (owner.readOnly) return;
    for (const store of owner.members.map(bot => bot.store)) {
      if (change.subagentModel !== undefined) store.saveSetting("subagentModel", change.subagentModel ?? undefined);
      if (change.subagentEffort !== undefined) store.saveSetting("subagentEffort", change.subagentEffort ?? undefined);
      if (change.codexWorkerFast !== undefined) this.saveWorkerFast(store, change.codexWorkerFast);
      if ("codexWorkers" in change) store.saveSetting("codexWorkers", change.codexWorkers);
      if (change.agyWorkerModel !== undefined) store.saveSetting("agyWorkerModel", change.agyWorkerModel ?? undefined);
      if (change.agyWorkerEffort !== undefined) store.saveSetting("agyWorkerEffort", change.agyWorkerEffort ?? undefined);
    }
  }

  private saveWorkerFast(store: BotStore, fast: boolean | null) {
    const current = codexWorkerDefaults(store.loadSettings(true).codexWorkers);
    if (current.fast !== fast) store.saveSetting("codexWorkers", codexWorkersJSON({ ...current, fast }));
  }

  graphicMode = false;
  ticketMode = false;
  /** Refinements of visual replies (they act only on a turn that is given the visual note). */
  polishedMode = false;
  slidesMode = false;
  /** Where the composer says the next message goes; null: wherever the bot files it. */
  ticketTarget: string | null = null;
  /** The bot has filed or reorganised tickets, so its replies may carry a ticket's label. */
  ticketUsed = false;

  loadModes(saved: Readonly<Record<string, unknown>>) {
    this.graphicMode = saved.graphicMode === true;
    this.ticketMode = saved.ticketMode === true;
    this.polishedMode = saved.polishedMode === true;
    this.slidesMode = saved.slidesMode === true;
    this.ticketTarget = TicketTarget.safeParse(saved.ticketTarget).data ?? null;
    this.ticketUsed = saved.ticketUsed === true;
  }

  private setDrawingMode(key: "polishedMode" | "slidesMode", on: boolean) {
    if (on === this[key]) return;
    this.owner.store.saveSetting(key, on);
    this[key] = on;
    this.owner.updated();
  }

  private setTicketMode(on: boolean) {
    if (on === this.ticketMode) return;
    this.owner.store.saveSetting("ticketMode", on);
    this.ticketMode = on;
    if (!on) this.setTicketTarget(null);
    ticketsOf(this.owner).forget();
    this.owner.updated();
  }

  setTicketTarget(target: string | null) {
    if (target === this.ticketTarget) return;
    this.owner.store.saveSetting("ticketTarget", target ?? undefined);
    this.ticketTarget = target;
    this.owner.updated();
  }

  markTicketUsed() {
    if (this.ticketUsed) return;
    this.owner.store.saveSetting("ticketUsed", true);
    this.ticketUsed = true;
  }

  private setGraphicMode(on: boolean) {
    const owner = this.owner;
    if (on === this.graphicMode) return;
    owner.store.saveSetting("graphicMode", on);
    this.graphicMode = on;
    const text = on ? "Graphic mode enabled · This bot only" : "Graphic mode disabled";
    const last = owner.records.at(-1);
    if (last?.role === "divider" && typeof last.graphicMode === "boolean") {
      // Toggled back with nothing in between: the divider said the state that is now undone.
      if (last.graphicMode !== on) owner.remove(last);
      else {
        Object.assign(last, { text, date: toSwiftDate() });
        owner.changed(last);
      }
    } else {
      owner.add({ id: newId(), role: "divider", text, date: toSwiftDate(), graphicMode: on }, { archive: false });
    }
    owner.updated();
  }

  /** What the bot's settings page shows. */
  settingsView(): BotSettingsView {
    const owner = this.owner;
    const choices = owner.choices();
    const workerRoutes = owner.options.launch?.().workerRoutes;
    return {
      ...(workerRoutes ? { workerRoutes } : {}),
      ...(choices.workerRoute ? { workerRoute: choices.workerRoute } : {}),
      graphicMode: owner.settings.graphicMode,
      ...(owner.settings.polishedMode ? { polishedMode: true } : {}),
      ...(owner.settings.slidesMode ? { slidesMode: true } : {}),
      botId: owner.id, engines: [...owner.headsSettings.engines] as Engine[],
      primary: owner.headsSettings.answerWith && owner.headsSettings.answerWith !== "both" ? owner.headsSettings.answerWith : null,
      primaryEffective: resolvePrimary(owner.headsSettings, owner.group.appPrimary()),
      model: choices.model as BotSettingsView["model"], effort: choices.effort as BotSettingsView["effort"], efforts: choices.efforts as BotSettingsView["efforts"],
      subagentModel: choices.subagentModel as BotSettingsView["subagentModel"], subagentEffort: choices.subagentEffort as BotSettingsView["subagentEffort"], codexModel: owner.headsSettings.codexModel ?? null,
      agyModel: typeof owner.store.loadSettings().agyModel === "string" ? owner.store.loadSettings().agyModel as string : null,
      codexWorkers: choices.codexWorkers as BotSettingsView["codexWorkers"],
      agyWorkerModel: choices.agyWorkerModel, agyWorkerEffort: choices.agyWorkerEffort as BotSettingsView["agyWorkerEffort"],
    };
  }

  /** Changes its own choices; a head already running keeps its own until it next wakes. */
  configure(change: { polishedMode?: boolean; slidesMode?: boolean; ticketMode?: boolean; ticketTarget?: string | null; graphicMode?: boolean; codexWorkerFast?: boolean | null; agyModel?: string | null; agyWorkerModel?: string | null; agyWorkerEffort?: string | null; codexWorkers?: { model: string | null; effort: string | null; fast: boolean | null } | null; model?: string | null; effort?: string | null; subagentModel?: string | null; subagentEffort?: string | null; codexModel?: string | null; primary?: Engine | null; efforts?: Partial<Record<Engine, string | null>>; workerRoute?: WorkerRoute | null }): BotSettingsView {
    const owner = this.owner;
    if (owner.readOnly) throw new ContractError("conflict", owner.problem ?? "Read-only.");
    const before = owner.settingsView();
    // Turning it off is always allowed; turning it on needs a head that can render HTML now.
    if (change.graphicMode === true && !owner.settings.graphicMode) {
      const reasons = owner.members.map(bot => bot.headRun.htmlBlocked);
      if (!reasons.includes(null)) {
        throw new ContractError("conflict", "This bot's engine session has no html_render.");
      }
    }
    if (change.primary !== undefined) {
      // Its own primary engine, or null to follow the app's; one the bot does not have is refused.
      if (change.primary !== null && !owner.headsSettings.engines.includes(change.primary)) throw new ContractError("bad_request", `This bot does not have ${displayName(change.primary)}.`);
      owner.headsSettings.answerWith = change.primary;
      owner.settings.saveHeads();
      owner.views.headsChanged();
    }
    if (change.efforts) {
      for (const [engine, level] of Object.entries(change.efforts) as [Engine, string | null | undefined][]) {
        if (level && !(EFFORTS_BY_ENGINE[engine] as readonly string[]).includes(level)) throw new ContractError("bad_request", `${displayName(engine)} has no ${level} effort.`);
      }
    }
    // The subagents' effort is read when each worker starts: nothing to restart.
    if (change.subagentEffort && !(EFFORTS_BY_ENGINE.claude as readonly string[]).includes(change.subagentEffort)) throw new ContractError("bad_request", `Claude has no ${change.subagentEffort} effort.`);
    if (change.agyWorkerEffort && !(EFFORTS_BY_ENGINE.agy as readonly string[]).includes(change.agyWorkerEffort)) throw new ContractError("bad_request", `Antigravity has no ${change.agyWorkerEffort} effort.`);
    if (change.workerRoute !== undefined && change.workerRoute !== null) {
      const parsedRoute = WorkerRoute.safeParse(change.workerRoute);
      if (!parsedRoute.success) throw new ContractError("bad_request", "Invalid project worker route.");
    }
    if (change.graphicMode !== undefined) owner.settings.setGraphicMode(change.graphicMode);
    if (change.ticketMode !== undefined) owner.settings.setTicketMode(change.ticketMode);
    if (change.polishedMode !== undefined) owner.settings.setDrawingMode("polishedMode", change.polishedMode);
    if (change.slidesMode !== undefined) owner.settings.setDrawingMode("slidesMode", change.slidesMode);
    if (change.ticketTarget !== undefined) owner.settings.setTicketTarget(change.ticketTarget);
    // The Antigravity workers' model and effort are read when each worker starts, and the Codex workers' choice at a
    // Codex head's next wake (as the app's own Codex workers setting): nothing to restart.
    for (const key of ["model", "effort", "subagentModel", "subagentEffort", "agyModel", "agyWorkerModel", "agyWorkerEffort"] as const) {
      if (change[key] !== undefined) owner.store.saveSetting(key, change[key] ?? undefined);
    }
    if (change.codexWorkerFast !== undefined) this.saveWorkerFast(owner.store, change.codexWorkerFast);
    if (change.codexWorkers !== undefined) owner.store.saveSetting("codexWorkers", change.codexWorkers ? codexWorkersJSON(change.codexWorkers) : undefined);
    if (change.workerRoute !== undefined) owner.store.saveSetting("workerRoute", change.workerRoute ? WorkerRoute.parse(change.workerRoute) : undefined);
    if (change.codexModel !== undefined) {
      owner.headsSettings.codexModel = change.codexModel ?? null;
      owner.settings.saveHeads();
    }
    // Switching (1.x's `switchModel`, `setEffort`, `setSubagentModel`, a Codex model): awake, each head goes on in
    // the same session on it just before its next message; asleep, the next wake has it.
    const heads = owner.members;
    const name = (model: string) => ({ haiku: "Haiku", sonnet: "Sonnet", opus: "Opus" } as Record<string, string>)[model] ?? model;
    const effortName = (level: string | null) => (level ? ({ low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" } as Record<string, string>)[level] ?? level : "default");
    if (change.model !== undefined && change.model !== before.model) {
      const claude = heads.find((bot) => bot.engine === "claude");
      const model = change.model ? name(change.model) : "Claude's default model";
      if (claude?.head?.running) claude.restartFor({ told: model, shown: model }, true);
      else if (claude) owner.add({ id: newId(), role: "divider", text: `Switched to ${model}`, date: toSwiftDate() });
    }
    if (change.efforts) {
      const saved = owner.store.loadSettings(true).efforts;
      const merged: Record<string, unknown> = { ...(saved && typeof saved === "object" && !Array.isArray(saved) ? saved as Record<string, unknown> : {}) };
      for (const [engine, level] of Object.entries(change.efforts)) { if (level === undefined) continue; if (level === null) delete merged[engine]; else merged[engine] = level; }
      owner.store.saveSetting("efforts", Object.keys(merged).length ? merged : undefined);
    }
    // An engine whose effort (its own, or the old one it uses) changed: only its heads are told.
    const after = owner.settingsView();
    for (const engine of ENGINES) {
      const was = before.efforts?.[engine] ?? null, now = after.efforts?.[engine] ?? null;
      if (was === now) continue;
      for (const bot of heads) if (bot.engine === engine) bot.restartFor({ told: `${now ?? "default"} effort`, shown: `${effortName(now)} effort` }, true);
    }
    if (change.subagentModel !== undefined && change.subagentModel !== before.subagentModel) {
      const model = change.subagentModel;
      for (const bot of heads) if (bot.engine === "claude") bot.restartFor({ told: `subagents on ${model ? name(model) : "the same model"}`, shown: model ? `subagents on ${name(model)}` : "subagents on the same model" });
    }
    if (change.codexModel !== undefined && change.codexModel !== before.codexModel) {
      for (const bot of heads) if (bot.engine === "codex") bot.restartFor({ told: `Codex model ${change.codexModel ?? "default"}`, shown: change.codexModel ?? "Codex's default model" }, true);
    }
    if (change.agyModel !== undefined && change.agyModel !== before.agyModel) {
      for (const bot of heads) if (bot.engine === "agy") bot.restartFor({ told: `Antigravity model ${change.agyModel ?? "default"}`, shown: change.agyModel ?? "Antigravity default" }, true);
    }
    return owner.settingsView();
  }

  saveHeads(engine: Engine = this.switchTo ?? this.engine) {
    if (!this.readOnly) {
      this.store.saveSetting("heads", headsJSON(this.headsSettings));
      this.store.saveSetting("engine", engine);
    }
  }

  /**
   * Runs on the other CLI from now on (1.x's `switchEngine`). Asleep: the next wake starts on it
   * ("Switched to …"). Awake: just before its next message, a handoff — it writes what it is doing
   * into memory.md, ends, and a new session on the other engine reads it (one CLI cannot resume the
   * other's conversation). A running turn or a subagent at work is not cut off.
   */
  switchEngine(to: Engine) {
    if (to === this.engine && !this.switchTo) return;
    if (to === this.engine) { this.switchTo = null; return; }
    this.switchTo = to;
    if (!this.applySleepingSwitch()) return;
    this.add({ id: newId(), role: "divider", text: `Switched to ${displayName(to)}`, date: toSwiftDate() });
  }

  /** A live runner, retiring head or claimed routine keeps the switch pending. A missing target ends it. */
  applySleepingSwitch(): boolean {
    const to = this.switchTo;
    if (!to || this.retiringHead || this.head?.running || this.turn?.routineEngine) return false;
    this.clearSwitchTo();
    if (!this.headsSettings.engines.includes(to)) return false;
    this.becomeEngine(to);
    return true;
  }

  /** Its head is `to` now; the next head is a new session. */
  becomeEngine(to: Engine) {
    (this.host as { engine: Engine }).engine = to;
    const saved = capabilitiesOf(to).keepsConversationRecord ? this.store.loadSettings().agyConversation : null;
    if (typeof saved === "string" && /^[0-9a-f-]{36}$/i.test(saved)) {
      this.sessionResumed(saved);
    } else this.newSession();
    this.store.saveHead(this.session);
    this.saveHeads(to);
  }

  /** The switch can be done now: nothing would be lost (`restartsBeforeMessage`). */
  get switchReady(): boolean {
    return !!this.switchTo && !this.turn && !this.tidying && !this.switching && !!this.head?.running && !this.approvals.size
      && !this.inHeadSubagents.length && !this.managedPending && !this.shuttingDown && !this.host.draining;
  }

  /**
   * 1.x's `handOver(reason: .engine)`: the old head writes the handoff, ends, a divider "Handoff → …",
   * the new engine's head starts in a new session and reads it (its resume note, with the wake
   * briefing; Codex is given the memory and recent chat, `withSavedMemory`); a reply that is more than
   * OK shows. Then the messages that waited go on.
   */
  async handOver(): Promise<void> {
    const to = this.switchTo;
    const old = this.head;
    if (!to || !old || !this.switchReady) return;
    await this.runHandoff(to, old, false);
  }

  /** Recheck a paused retirement on the next send, queue advance or settings change. */
  async retryHandoff(): Promise<void> {
    const old = this.retiringHead;
    if (!old || this.handingOver || this.shuttingDown || this.host.swapHold) return;
    await this.runHandoff(this.switchTo, old, true);
  }

  private async runHandoff(to: Engine | null, old: AgentHead, retry: boolean): Promise<void> {
    this.setSwitching(true);
    // Remember the group before asking the old head to write. It can exit while that turn is running.
    this.retiringHead = old;
    let retirementStarted = retry;
    let completed = false;
    try {
      this.clearIdle();
      this.updated();
      if (!retry && to) this.log(`handing over to ${displayName(to)}: writing a handoff into memory.md`);
      await runPromise(this.handoff(to, old, retry, () => { retirementStarted = true; }));
      completed = true;
    } catch {
      this.add({ id: newId(), role: "error", text: "Handoff could not finish. A later message can retry it.", date: toSwiftDate() });
    } finally {
      // An error writing the handoff does not retire a head that is still running.
      if (!retirementStarted && old.running) this.retiringHead = null;
      this.setSwitching(false);
      this.updated();
      // A failed check waits for the next external trigger instead of retrying in a loop.
      if (!this.retiringHead && !this.shuttingDown && (completed || this.switchTo !== to)) this.next();
    }
  }

  private readonly handoff = Effect.fn("BotSettings.handoff")(function* (
    this: BotSettings, to: Engine | null, old: AgentHead, retry: boolean, retirementStarted: () => void,
  ) {
    const timeout = this.options.tidyTimeoutMs ?? 5 * 60_000;
    if (!retry && !this.shuttingDown && this.head === old && old.running) {
      const written = yield* fromPromise(() => this.maintenance(this.prompts().handoff, timeout, old));
      if (written !== null && !isPlainOK(written)) this.log(`its handoff reply was not a plain OK: ${written.slice(0, 200)}`);
    }

    if (this.shuttingDown) return;
    retirementStarted();
    const retired = yield* Effect.result(retry ? confirmRetiredHead(old) : retireHead(old));
    if (Result.isFailure(retired)) {
      if (!retry) yield* Effect.sync(() => this.add({ id: newId(), role: "error", text: retired.failure.message, date: toSwiftDate() }));
      // Keep the old group in the ledger and the waiting messages behind the switch.
      return;
    }
    yield* Effect.sync(() => {
      if (old.pid > 0) this.options.ledger.forget(old.pid);
      this.retiringHead = null;
    });
    const nextHead = yield* Effect.sync(() => {
      if (!to || this.switchTo !== to || !this.headsSettings.engines.includes(to)) return null;
      // Confirmation can finish after shutdown has drained the bot. Release the old ledger row, but leave the switch pending.
      if (this.shuttingDown) return null;
      this.clearSwitchTo();
      this.becomeEngine(to);
      this.add({ id: newId(), role: "divider", text: `Handoff → ${displayName(to)}`, date: toSwiftDate() });
      try {
        return this.ensureHead();
      } catch (error) {
        if (!this.shuttingDown) this.add({ id: newId(), role: "error", text: `Restart after handoff failed: ${(error as Error).message}`, date: toSwiftDate() });
        return null;
      }
    });
    if (!nextHead) return;
    const reply = yield* fromPromise(() => {
      this.briefingGiven();
      const briefing = [this.wakeNote(), this.componentNote()].filter(Boolean).join("\n\n");
      const resume = this.prompts().resume;
      const { words, briefed } = this.withSavedMemory(briefing ? `${resume}\n\n${briefing}` : resume, true);
      // Nothing ends after this one: what its workers do goes on as after any turn.
      return this.maintenance(words, timeout, nextHead, briefed, () => false);
    });
    yield* Effect.sync(() => {
      if (reply && !isPlainOK(reply) && !this.shuttingDown) this.showAppReply(reply);
      if (nextHead.running) this.scheduleIdle();
    });
  });
}
