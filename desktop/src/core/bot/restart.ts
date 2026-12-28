// BotRestart (M7-S51): when and how its head starts again, and the core hot swap. A restart that waits for its next message
// (`restartFor`, `restartBeforeNextMessage`, `folderMoved`, `restartNow`, `reloadPlugins`), the held message while its own work
// runs (`holdForSettings` ... `checkSettingsHold`), the plugin stamp and prompt hash a head is compared by, and the hand-over
// to a new core: `holdForSwap`, `swapEntries`, `restartEntries`, `restartPaused`, `adoptRestart`, `adoptSwap`. It owns the
// fields of that state (`restartPending`, `settingsHold`, `swapHold`, `restartRecovery` ...). It follows the bridge convention
// of `core/bot/context.ts`: the moved bodies are what they were in `Bot` and say `this.owner`, `this.head`, `this.next()`;
// the BRIDGE BLOCK below is every name it borrows, one forwarder each: the shared names through `ctx`, `Bot`'s own through
// `host`. `Bot` keeps a one-line delegate (and accessors for the fields) for every name moved here.
import { TicketRequestId } from "../../contract/research-tickets";
import { ContractError } from "../../contract";
import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { nativeRestartContext } from "../claude-restart";
import { chartForKind, type ChartKind } from "../chart-skill";
import { restartInterruptedAppWorkers, restartInterruptedWorkers } from "../prompt-arch/notes";
import { claudeConfigFolder } from "../claude-files";
import { capabilitiesOf } from "../agent/capabilities";
import { HEAD_CAPABILITIES } from "../agent/head-adapter";
import { isWorkerType, ownProcessWorker } from "../agent/workers";
import type { Bot } from "../bot";
import { fromPromise } from "../effect/from-promise";
import { endTree, type TreeHandle } from "../process/tree";
import type { BotContext } from "./context";
import { displayName, type Engine } from "../heads";
import { CONTINUE_NOTE, ticketOf, workerNoteOf, type SwapEntry, type SwapQueued } from "../hot-swap";
import { PLUGINS_RESTART, type AgentHead, type BotOptions, type Origin, type Turn } from "./types";
import { RESTART_NOTE, resendWaitingLabel, restartPausedNotice, type RestartEntry } from "../restart-continuation";
import { newId, toSwiftDate } from "../store/records";
import type { BotStore } from "../store/bot-store";
import type { SubagentBook } from "../subagents";
import type { WorkerLedgerRecord } from "../worker-core";
import { liveRecord } from "../worker-core/satellite";

/** The card's two ways out (`holdCard`); the chat page draws the card with these labels as icons (Web/src/restart-hold.ts). */
/**
 * A bot's workers this restart interrupted, as its ledger says (an entry from before the ledger names them itself). A
 * satellite run is taken up again when its core is made: its live record says (R12-wire, worker-core/satellite.ts).
 */
export function restartedWorkers(views: Iterable<WorkerLedgerRecord>, host: Parameters<typeof liveRecord>[1], entry: RestartEntry): WorkerLedgerRecord[] {
  const at = entry.restartedAt;
  if (at === undefined) return [];
  return [...views].filter((r) => liveRecord(r, host).status === "interrupted" && r.interruptedBy === "restart" && (r.endedAt ?? 0) >= at);
}

export const HOLD_RESTART_NOW = "Restart now";
export const HOLD_SEND_NOW = "Send on current settings";
export type HoldExit = "restart" | "current";

function chartSnapshot(turn: Turn | null): { chart?: ChartKind } {
  return turn?.chart ? { chart: turn.chart === "index" ? "index" : "recipe" } : {};
}

function queuedSnapshot(turn: Turn): SwapQueued {
  return { words: turn.words, userId: turn.userId, origin: turn.origin,
    ...(turn.tabRequestId ? { tabRequestId: turn.tabRequestId } : {}),
    ...(turn.automaticRecovery ? { automaticRecovery: true } : {}),
    ...(turn.report ? { report: true as const } : {}), ...(turn.workerNote ? { workerNote: turn.workerNote } : {}),
    ...(turn.plugin ? { plugin: turn.plugin } : {}), ...(turn.routineEngine ? { routineEngine: turn.routineEngine } : {}),
    ...chartSnapshot(turn), ...ticketOf(turn.ticket) };
}

/** Older queued entries follow their owning session. A saved target identifies an already-routed routine. */
function restoredRoutine(saved: SwapQueued) {
  return saved.routineEngine ? { routineEngine: saved.routineEngine, routine: true, released: true } : {};
}

class HeadExitUnconfirmed extends Schema.TaggedError<HeadExitUnconfirmed>()("HeadExitUnconfirmed", {
  cause: Schema.Defect(),
}) {
  override get message(): string { return "The previous head's process tree has not finished. Handoff is paused; waiting messages were not sent."; }
}

/** A direct-child exit is insufficient on its own when provider descendants can still be alive. */
export const retireHead = Effect.fn("BotRestart.retireHead")(function* (head: AgentHead) {
  const unconfirmed = (cause: unknown) => new HeadExitUnconfirmed({ cause });
  if (head.running) yield* Effect.try({ try: () => head.finish(), catch: unconfirmed });
  const exited = yield* fromPromise(() => head.exited, unconfirmed).pipe(Effect.timeoutOption(5_000));
  const tree: TreeHandle = head;
  const gone = Option.isSome(exited) && (yield* Effect.try({ try: () => tree.gone?.(), catch: unconfirmed }));
  if (gone === true) return;
  yield* confirmRetiredHead(head);
});

export const confirmRetiredHead = Effect.fn("BotRestart.confirmRetiredHead")(function* (tree: TreeHandle) {
  const unconfirmed = (cause: unknown) => new HeadExitUnconfirmed({ cause });
  // When the head has a group probe, an unknown result keeps the handoff paused.
  const gone = tree.gone && (() => tree.gone?.() === true);
  if (gone && (yield* Effect.try({ try: gone, catch: unconfirmed }))) return;
  const confirmed = yield* fromPromise(() => endTree({
    gone,
    terminate: (graceMs) => tree.terminate(graceMs),
  }, 1_000), unconfirmed).pipe(Effect.uninterruptible);
  if (!confirmed) return yield* unconfirmed(undefined);
});

export class BotRestart {
  constructor(private readonly host: Bot, private readonly ctx: BotContext) {}

  // ---- Bridge: the names borrowed from `Bot` (one line each) ----
  private get options(): BotOptions { return this.ctx.options; }
  private get store(): BotStore { return this.ctx.store; }
  private get subagents(): SubagentBook { return this.ctx.subagents; }
  private get engine(): Engine { return this.ctx.engine; }
  private get owner(): Bot { return this.ctx.owner; }
  private get members(): Bot[] { return this.ctx.members; }
  private get partner(): Bot | null { return this.ctx.partner; }
  private get peers(): Bot[] { return this.ctx.peers; }
  private botFor(head: Engine): Bot | null { return this.ctx.botFor(head); }
  private log(line: string) { this.ctx.log(line); }
  private get head(): AgentHead | null { return this.host.head; }
  private get loadedPluginStamp(): string[] | null { return this.host.headRun.loadedPluginStamp; }
  private get tidying(): boolean { return this.host.tidying; }
  private get claimHold() { return this.host.claimHold; }
  private get deferred(): Turn | null { return this.host.deferred; }
  private get guestTurn(): boolean { return this.host.guestTurn; }
  private get managedPending(): boolean { return this.host.managedPending; }
  private get queue(): Turn[] { return this.host.queue; }
  private get switching(): boolean { return this.host.switching; }
  private get turn(): Turn | null { return this.host.turn; }
  private get paused() { return this.host.paused; }
  private get restartWorkRunning(): boolean { return this.host.restartWorkRunning; }
  private ownWorkWords(): string { return this.host.workers.ownWorkWords(); }
  private appNotice(text: string, choices?: { label: string; recommended?: boolean; detail?: string }[], onPick?: (index: number) => void): string { return this.host.appNotice(text, choices, onPick); }
  private deliverTo(...args: Parameters<Bot["deliverTo"]>): Turn { return this.host.deliverTo(...args); }
  private next() { this.host.next(); }
  private persist(soon?: boolean) { this.host.persist(soon); }
  private prompts() { return this.host.prompts(); }
  private updated() { this.host.updated(); }

  // ---- Fields owned here (`Bot` reads and writes them through accessors) ----
  /** Its next message starts its process again in the same session (1.x's `restart(_:)`, e.g. "may read …"). */
  restartPending = false;
  modelSettingsPending = false;
  /**
   * The restart waiting is for a new working folder (a plugin's `sessions.folder`): your message never goes to the process
   * still in the old one; while its own work runs it waits, as for a model change.
   */
  folderPending = false;
  /** The restart waiting is also for something other than its model or effort (plugins, folders, subagents' model): a hot switch cannot stand in for it. */
  restartNonModel = false;
  /** Counts model/effort changes, so a hot switch that finishes after a newer one leaves that one waiting. */
  settingsGeneration = 0;
  /**
   * Your message waits for this head's own work (its subagents, workers, background tasks) to finish, so a
   * model or effort change that needs a restart can be applied first; it is sent then, never on the old
   * settings. `noticeId`: the chat card that says so.
   */
  settingsHold: { noticeId: string; timer: ReturnType<typeof setInterval> } | null = null;
  /**
   * The turns let go from that card, and how (`holdPicked`): a restart that stops its work first, or the current settings. Only for
   * the restart that card was about: emptied when that restart is done (`consumed`, `release`), so a later change asks again.
   */
  private holdExits = new WeakMap<Turn, HoldExit>();
  /** Why it starts again before its next message (1.x's `RestartReason`): what it is told, what its divider says. */
  restartReason: { told: string; shown: string } | null = null;
  /** The restart waiting is only for plugins: when they changed back, it is not needed (1.x's `pendingRestartForPluginsOnly`). */
  restartForPluginsOnly = false;
  /** A model/effort change can be applied in place, leaving just the plugin reload. */
  private pluginsAfterSwitch = false;
  /** A head ended for such a restart: its session carries on. */
  restarting: AgentHead | null = null;
  /** The core is being swapped: no turn begins (hot-swap.ts). */
  swapHold = false;
  /** Captured before the swap interrupts a turn and clears it from the head. */
  private interruptedChart?: ChartKind;
  restartRecovery = false;
  restartProviderTurn?: string;
  restartWorkerRecords?: import('../agent/codex').WorkerRecord[];
  /** The restart's time: its next Codex or Antigravity head resumes the workers its ledger says that restart interrupted. */
  restartWorkersSince?: number;
  /** The restart's recovery is on: a lost resume starts no new session. */
  recoveryStarted() { this.restartRecovery = true; }
  /** The recovered session has retired or its strict resume was refused. */
  recoveryEnded() { this.restartRecovery = false; }
  /** The restart hands the head its ledger: the workers, the time of the restart, the provider turn. */
  restartAdopted(workers: BotRestart["restartWorkerRecords"], since: number | undefined, providerTurn: string | undefined) { this.restartWorkerRecords = workers; this.restartWorkersSince = since; this.restartProviderTurn = providerTurn; }
  /** A head took up the restart's hand-over: providerTurn, workerRecords, workersSince (in that order) are used up. */
  restartResumed() { this.restartProviderTurn = undefined; this.restartWorkerRecords = undefined; this.restartWorkersSince = undefined; }

  /**
   * Its process starts again, in the same session, before its next message (1.x's `restart(_:)` for
   * "may read <folder>": a folder you allowed is one more `--add-dir`). Asleep, the next wake has it anyway.
   */
  restartBeforeNextMessage(reason: { told: string; shown: string } | null = null) {
    if (this.options.primary) { this.options.primary.restarts.restartBeforeNextMessage(reason); return; }
    this.request(reason);
  }

  /** Its session's folder moved (a plugin's `sessions.folder`): it starts again there before your next message, never answering it from the old one. */
  folderMoved(reason: { told: string; shown: string }) {
    if (this.options.primary) { this.options.primary.folderMoved(reason); return; }
    this.request(reason, false, true);
  }

  /**
   * This head starts again in the same session before its next message, for `reason` (`restart(_:)`). Asleep: the next wake has it.
   * The first of the transitions (M7-S58): the nine restart flags change only in `request`, `consumed`, `dropPluginsOnly`, `release`,
   * `switchedInPlace`, `ended` and `requestPluginReload`. `restartPending` and `restartForPluginsOnly` have five writers each
   * (`Bot.restartFor`, `reloadPlugins`, `deliver`, `ensureHead`, `switchInPlace`), and `restarting` has two (`deliver`, `onExit`).
   * `request` and `requestPluginReload` can set `pluginsAfterSwitch`. `request`, `consumed`, `dropPluginsOnly`, `release` and
   * `switchedInPlace` can clear it.
   */
  request(reason: { told: string; shown: string } | null, modelSettings = false, folder = false) {
    this.pluginsAfterSwitch = !!this.head?.running && modelSettings && !folder && (this.restartForPluginsOnly || this.pluginsAfterSwitch);
    this.restartForPluginsOnly = false;
    if (!this.head?.running) { this.restartPending = false; this.restartNonModel = false; this.folderPending = false; return; }
    this.restartPending = true;
    this.folderPending ||= folder;
    this.modelSettingsPending ||= modelSettings;
    if (modelSettings) this.settingsGeneration += 1;
    else this.restartNonModel = true;
    if (reason) this.restartReason = reason;
    // An effort change that required a restart may just have been undone. Give the running head
    // one chance at the revised target. Delivery still checks the actual switch result.
    if (modelSettings && this.settingsHold) this.checkSettingsHold(true);
  }

  /** `deliver` ends the head for the restart that waited: nothing waits any more, `old` is the head that ends for it. The reason it was for. */
  consumed(old: AgentHead): { told: string; shown: string } | null {
    this.restartPending = false;
    this.folderPending = false;
    this.restartNonModel = false;
    this.pluginsAfterSwitch = false;
    this.restartForPluginsOnly = false;
    this.restarting = old;
    this.holdExits = new WeakMap();
    const reason = this.restartReason;
    this.restartReason = null;
    return reason;
  }

  /** The head that ended for such a restart is gone (`onExit`): its session carries on. */
  ended() { this.restarting = null; }

  /** The restart waiting was only for plugins and they came back to what its session has (`deliver`, `reloadPlugins`): it is not needed. */
  dropPluginsOnly() {
    this.restartPending = false;
    this.restartNonModel = false;
    this.pluginsAfterSwitch = false;
    this.restartForPluginsOnly = false;
    this.restartReason = null;
  }

  /** A head starts (`ensureHead`): it has the restarts that waited, so none waits any more. */
  release() {
    this.restartPending = false;
    this.restartNonModel = false;
    this.pluginsAfterSwitch = false;
    this.modelSettingsPending = false;
    this.folderPending = false;
    this.restartForPluginsOnly = false;
    this.holdExits = new WeakMap();
  }

  /** The running head took the new model/effort in place (`switchInPlace`): that change no longer waits. What it was for, to say so. */
  switchedInPlace(): string {
    this.modelSettingsPending = false;
    const shown = this.restartReason?.shown ?? "new settings";
    if (this.pluginsAfterSwitch) {
      this.pluginsAfterSwitch = false;
      this.restartForPluginsOnly = true;
      this.restartReason = PLUGINS_RESTART;
      if (this.hasCurrentPlugins()) this.dropPluginsOnly();
    } else if (!this.restartNonModel) {
      this.restartPending = false;
      this.restartReason = null;
    }
    return shown;
  }

  /**
   * "Restart bot": every head of this conversation starts again before its next message (the way a model
   * change does, so a running turn, subagents or workers are never cut off). A claude head starts a NEW
   * session with the wake briefing (memory.md and the recent chat): claude keeps a session's first system
   * prompt on --resume, so only a new session has the app's current instructions. Asleep, nothing runs now;
   * the next wake starts the new session.
   */
  restartNow(): { restart: "next-message" | "asleep" } {
    const owner = this.owner;
    if (owner.readOnly) throw new ContractError("conflict", owner.problem ?? "Read-only.");
    let awake = false;
    for (const bot of owner.members) {
      if (capabilitiesOf(bot.engine).launchPromptFixed) bot.headRun.freshSessionAsked();
      bot.restartFor({ told: "restarted at your user's request", shown: "manual restart" });
      awake ||= bot.restartPending;
    }
    return { restart: awake ? "next-message" : "asleep" };
  }


  /** The prompt hash and the last model call head.json kept for this session (the old core wrote them): none for an older file or another session. */
  savedPromptHash(sessionId: string): { promptHash?: string; lastModelAt?: number; tabToolStamp?: string } {
    const saved = this.store.loadHead();
    if (saved?.sessionId !== sessionId) return {};
    return {
      ...(saved.tabToolStamp ? { tabToolStamp: saved.tabToolStamp } : {}),
      ...(saved.promptHash ? { promptHash: saved.promptHash } : {}),
      ...(saved.lastModelAt !== undefined ? { lastModelAt: saved.lastModelAt } : {}),
    };
  }

  /** A hash of the system prompt this head's session would be created with now (engine differences included). */
  promptHash(): string {
    return createHash("sha256").update(this.prompts().system).digest("hex").slice(0, 16);
  }

  /** Its process has the plugins' Claude parts as they are now. */
  hasCurrentPlugins(): boolean {
    const stamp = this.options.pluginStamp?.();
    return !!stamp && JSON.stringify(stamp) === JSON.stringify(this.loadedPluginStamp);
  }

  /** Each running head reloads before its next idle turn. Its own work keeps the process alive,
   * but a plugin change alone never puts a user message on hold. */
  reloadPlugins() {
    if (this.options.primary) return;
    for (const bot of this.members) bot.restarts.requestPluginReload();
  }

  private requestPluginReload() {
    if (!this.head?.running) return;
    if (this.hasCurrentPlugins()) {
      if (this.restartForPluginsOnly) this.dropPluginsOnly();
      return;
    }
    // A folder move, manual restart or other pending restart will load the plugins too.
    if (this.restartNonModel) return;
    this.restartPending = true;
    this.restartNonModel = true;
    if (this.modelSettingsPending) {
      this.pluginsAfterSwitch = true;
    } else {
      this.restartForPluginsOnly = true;
      this.restartReason = PLUGINS_RESTART;
    }
  }

  /** `turn` (your message) waits for this head's own work to finish before its model/effort restart; a card says so. */
  holdForSettings(turn: Turn) {
    this.host.turns.enqueueFirst(turn);
    if (!this.settingsHold) {
      const settings = this.restartReason?.shown ?? "the new model or effort";
      const id = this.holdCard(turn.origin === "user");
      // Work whose end the app hears of without an event (a background task too old to hold the bot) is seen here.
      const timer = setInterval(() => this.checkSettingsHold(), 15_000);
      timer.unref?.();
      this.settingsHold = { noticeId: id, timer };
      this.log(`your message waits for its own work to finish before restarting for ${settings}`);
    }
    this.updated();
  }

  /**
   * The card that says a message waits, with its two ways out (2026-12-15): restart now (its active work is stopped) or send now on
   * the current settings (the restart still waits). A folder move offers only the first: nothing may go to the old folder's process.
   */
  private holdCard(yours: boolean): string {
    const settings = this.restartReason?.shown ?? "the new model or effort";
    const what = this.modelSettingsPending ? "Model or effort change" : "Moving to its new working folder";
    const after = this.modelSettingsPending ? `on ${settings}` : "there";
    const text = `${what} is waiting for active work to finish (${displayName(this.engine)}: ${this.ownWorkWords()}). ${yours ? "Your message is" : "Its next message is"} queued and is sent ${after} as soon as that work finishes.`;
    const choices = [{ label: HOLD_RESTART_NOW, detail: "Stops its active work" }, ...(this.folderPending ? [] : [{ label: HOLD_SEND_NOW, detail: "The restart still waits" }])];
    let id = "";
    id = this.appNotice(text, choices, (index) => this.holdPicked(id, index));
    return id;
  }

  /** A way out of the card was picked: the messages waiting now go, after a restart that stops its work or on the current settings. */
  private holdPicked(id: string, index: number) {
    const hold = this.settingsHold;
    // A card whose hold already ended (its work finished meanwhile): nothing is left to let go.
    if (!hold || hold.noticeId !== id) return;
    const exit: HoldExit = index === 0 ? "restart" : "current";
    // Made again where it happens (CS-02): its folder may have moved since the card was drawn; the old folder's process never gets it.
    if (exit === "current" && this.folderPending) {
      this.closeHoldCard(hold);
      this.settingsHold = { noticeId: this.holdCard(true), timer: hold.timer };
      this.updated();
      return;
    }
    // Only the messages waiting now (each once: they stay where they are in line); a later one waits again with a card of its own.
    const waiting = this.queue.filter((turn) => turn.open && this.waitsForRestart(turn));
    for (const turn of exit === "restart" ? this.queue.filter((turn) => turn.open) : waiting) this.holdExits.set(turn, exit);
    clearInterval(hold.timer);
    this.settingsHold = null;
    this.closeHoldCard(hold);
    this.log(exit === "restart" ? "restart now: its active work is stopped and the queued message goes on the new settings"
      : `the ${waiting.length} queued message(s) go now on the current settings; the restart waits for its work to finish`);
    this.updated();
    if (!this.turn && !this.tidying && !this.switching) this.next();
  }

  /** The way out picked for `turn` on the card it waited behind, if any. */
  holdExit(turn: Turn): HoldExit | undefined { return this.holdExits.get(turn); }

  /** The card goes from the chat; nothing waits for its buttons any more. */
  private closeHoldCard(hold: { noticeId: string }) {
    const owner = this.owner;
    owner.appQuestions.delete(hold.noticeId);
    owner.appAnswers.delete(hold.noticeId);
    const card = owner.records.find((record) => record.id === hold.noticeId);
    if (card) owner.remove(card);
  }

  /** The app quits with a message held (`Bot.shutdown`): the card says it was not sent, with no buttons left. */
  abandonSettingsHold() {
    const hold = this.settingsHold;
    if (!hold) return;
    clearInterval(hold.timer);
    this.settingsHold = null;
    const owner = this.owner;
    owner.appQuestions.delete(hold.noticeId);
    owner.appAnswers.delete(hold.noticeId);
    const card = owner.records.find((record) => record.id === hold.noticeId);
    if (!card) return;
    card.text = "Model or effort change was waiting for active work to finish; the app quit first, so the queued message was not sent.";
    delete card.choices;
    delete card.appQuestion;
    owner.changed(card);
  }

  /**
   * Whether `turn` waits for this head's own work before the restart it owes. Yours always; after a move every turn but
   * the tidy (a routine, a worker's report, a follow-up, the resume note): none may go to the process in the old folder.
   * A turn let go from the card (`holdPicked`) waits no more.
   */
  waitsForRestart(turn: Turn): boolean {
    if (this.holdExits.has(turn)) return false;
    return turn.origin === "user" || (this.folderPending && turn.origin !== "tidy");
  }

  /** Lets the held message go once this head's own work is done (or nothing waits any more). True: let go. */
  releaseSettingsHold(settingsChanged = false): boolean {
    const hold = this.settingsHold;
    if (!hold) return true;
    const waiting = this.queue.some((turn) => turn.open && this.waitsForRestart(turn));
    if (waiting && (this.modelSettingsPending || this.folderPending) && this.head?.running && this.restartWorkRunning) {
      if (!settingsChanged || this.folderPending || !this.host.headRun.canSwitchInPlace(this.head)) return false;
    }
    clearInterval(hold.timer);
    this.settingsHold = null;
    this.closeHoldCard(hold);
    if (waiting) this.log("settings hold released: your queued message goes now");
    return true;
  }

  /** Something that may have ended this head's own work happened: a held message may go now. */
  checkSettingsHold(settingsChanged = false) {
    if (!this.settingsHold || !this.releaseSettingsHold(settingsChanged)) return;
    if (!this.turn && !this.tidying && !this.switching) this.next();
  }

  holdForSwap(hold: boolean) {
    this.swapHold = hold;
    if (!hold) this.interruptedChart = undefined;
    for (const peer of this.peers) peer.holdForSwap(hold);
    // Let go again (the swap was called off): what waited begins now.
    if (!hold) { this.next(); for (const peer of this.peers) peer.next(); }
  }

  get swapBusy(): boolean {
    const own = !!this.turn || this.tidying || this.switching || this.guestTurn || !!this.deferred || !!this.claimHold || !!this.paused
      || this.subagents.running.length > 0 || this.managedPending;
    return own || this.peers.some(peer => peer.swapBusy);
  }

  get swapToolInFlight(): boolean {
    const own = !!this.turn?.steps.some((step) => step.kind === "tool" && !step.done);
    return own || this.peers.some(peer => peer.swapToolInFlight);
  }

  /** Stops what is under way for a swap; the session goes on (the new core resumes it). */
  async swapInterrupt(): Promise<void> {
    this.host.turns.endPause();
    const stops: Promise<unknown>[] = [];
    for (const bot of this.members) {
      if (bot.turn && bot.turn.origin !== "tidy") {
        bot.restarts.interruptedChart = chartSnapshot(bot.turn).chart;
        stops.push(bot.stop(bot.turn.id));
      }
      if (bot.deferred) stops.push(bot.stop(bot.deferred.id));
    }
    await Promise.all(stops);
  }

  /** Its heads' sessions and the turns that wait, for the new core. */
  swapEntries(cutOff: boolean): SwapEntry[] {
    const entries: SwapEntry[] = [];
    for (const bot of this.members) {
      const queued = bot.queue.filter(turn => turn.open && turn.origin !== "tidy").map(queuedSnapshot);
      const sessionId = bot.session.started ? bot.session.sessionId : null;
      if (!sessionId && !queued.length) continue;
      // Only a head that was at work is told to carry on.
      const carryOn = cutOff && !!sessionId &&
        (bot.engine === this.engine || !!bot.head?.running);
      entries.push({ botId: this.owner.id, engine: bot.engine, sessionId, continue: carryOn, queued,
        ...(carryOn && bot.restarts.interruptedChart ? { chart: bot.restarts.interruptedChart } : {}),
        ...(bot.turn?.plugin ? { plugin: bot.turn.plugin } : {}), ...(bot.turn?.report ? { report: true as const } : {}), ...ticketOf(bot.turn?.ticket) });
    }
    return entries;
  }

  async flushForSwap() {
    this.persist();
    for (const peer of this.peers) peer.persist();
    const saved = await Promise.allSettled(this.members.map(async bot => {
      try { bot.flushSubagents(); if (!bot.readOnly) bot.store.flushSubagents(); }
      catch (error) { bot.log(`subagents save failed during core swap: ${String(error)}`); throw error; }
      finally { if (bot.session.started) bot.store.saveHead(bot.session); }
    }));
    const failed = saved.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }

  /** Capture before shutdown cancels transports; never treat a pending approval as consent. */
  restartEntries(): RestartEntry[] {
    // The three-engine integration exposes all peers; older cores expose only partner.
    const peers = (this.host as Bot & { readonly peers?: Bot[] }).peers;
    return [this.host, ...(peers ?? (this.partner ? [this.partner] : []))].flatMap(bot => {
      const turn = bot.turn;
      const workers = bot.head?.restartWorkers;
      const nativeChildren=capabilitiesOf(bot.engine).nativeSubagents?bot.subagents.running.filter(child=>!ownProcessWorker(child.type)).map(child=>({id:child.id,agentId:child.agentID,parentId:child.parentID?(bot.subagents.get(child.parentID)?.id??child.parentID):undefined,
        checkpoint:child.steps.findLast(step=>step.kind==="tool"&&step.done&&!step.failed)?.id,
        prompt:child.prompt,description:child.description,type:child.type})):undefined;
      // Own-process Claude workers end as interrupted by the restart (their ledger says so); the coordinator is told their ids then.
      const claudeWorkers=capabilitiesOf(bot.engine).workersRunIn==="own-process"?bot.subagents.running.filter(child=>ownProcessWorker(child.type)).map(child=>child.id):undefined;
      // A head that names no workers of its own here: the ledger does, and the next head resumes them.
      const resumesWorkers=!!bot.head&&!workers&&capabilitiesOf(bot.engine).workersRunIn==="head"&&capabilitiesOf(bot.engine).restartReconcilesWorkers;
      const nativeConfig=bot.head?.nativeConfig;
      const active = !!turn?.open && turn.origin !== "tidy";
      const queued=bot.queue.filter(t=>t.open&&!t.sent&&t.origin!=="tidy")
        .map(t=>({...queuedSnapshot(t),turnId:t.id,messageId:t.messageId,handoffId:t.handoffId,conducted:t.conducted}));
      // An earlier restart whose workers no head has taken up yet (its coordinator's conversation is not open): handed on with that
      // restart's own time, so the next app still finds them. Never a Claude bot, which keeps the time for good (`sessionHoldsWork`).
      const untaken = bot.restartWorkersSince !== undefined && bot.headRun.sessionHoldsWork() ? bot.restartWorkersSince : undefined;
      if (!active && !queued.length && !bot.managedPending && !bot.subagents.running.length && untaken === undefined) return [];
      const blocked = bot.readOnly ? "The conversation store is read-only."
        : bot.settings?.retiringHead ? "The previous head's process tree had not finished. Reconcile the handoff before continuing."
        : [...bot.approvals.values()].some(approval => !workers || !approval.requestId.startsWith("worker:")) ? "A permission decision was pending. Review the original request before continuing."
        : !capabilitiesOf(bot.engine).restartReconcilesWorkers && bot.managedPending ? "This engine's workers cannot go on after a restart; original worker identities are retained."
        : bot.head?.restartBlocker ? bot.head.restartBlocker
        : active && bot.head?.capabilities.confirmsRestartTurn && !bot.head.restartTurn ? "Coordinator turn delivery is unconfirmed; reconcile the original thread."
        : workers?.some(w=>w.reportDispatching) ? "Worker report delivery is uncertain. Inspect the original coordinator conversation before any retry."
        : active && turn && !turn.reply.text && !turn.steps.length ? "Prompt delivery has no confirmed response yet; reconcile the original conversation before retrying."
        : bot.turn?.steps.some(step=>step.kind==="tool"&&!step.done) ? "A tool call had no confirmed result. Reconcile its outcome before continuing."
        : bot.deferred || bot.paused || bot.claimHold ? "Paused or deferred work needs explicit reconciliation."
        : nativeChildren?.some(child=>!child.agentId) ? "Native child lacks an observed agent ID. Original assignment remains in subagent history; no replacement was started."
        : bot.subagents.running.some(child=>!ownProcessWorker(child.type) && !(resumesWorkers && isWorkerType(child.type)))
          && !workers?.length && !nativeChildren?.length ? "This child transport has no safe restart contract."
        : active && !bot.session.started ? "Provider session creation was not confirmed." : undefined;
      // Its workers are not written here: the member's ledger keeps what each needs to go on (`restartedAt` finds them).
      return [{botId:this.owner.id,engine:bot.engine,sessionId:bot.session.sessionId,sessionStarted:bot.session.started,
        continue:active||!!nativeChildren?.length||!!claudeWorkers?.length,queued,nativeChildren,nativeCwd:nativeConfig?.cwd,nativeConfigDir:nativeConfig?claudeConfigFolder({...process.env,...nativeConfig.env}):undefined,turnId:turn?.id,messageId:turn?.messageId,userId:turn?.userId,handoffId:turn?.handoffId,...(turn?.plugin?{plugin:turn.plugin}:{}),...(turn?.report?{report:true as const}:{}),...ticketOf(turn?.ticket),
        ...(active ? chartSnapshot(turn) : {}),
        blocked,restartedAt:untaken ?? Date.now(),providerTurnId:bot.head?.restartTurn}];
    });
  }

  retainRestartIdentity(entry: RestartEntry): Bot {
    const bot=this.botFor(entry.engine);
    if(!bot || !entry.sessionId)throw Error("Original engine/session unavailable; no replacement was created.");
    // A worker-only startup can refuse the resume before the journal asks us to retain the same identity again.
    if (bot.session.sessionId === entry.sessionId && bot.headRun.freshSessionPending) return bot;
    bot.headRun.sessionAdopted({sessionId:entry.sessionId,started:entry.sessionStarted!==false,...bot.restarts.savedPromptHash(entry.sessionId)});bot.headRun.briefingDue();
    bot.headRun.adoptedAs(!!entry.continue||!!entry.workers?.length||bot.restartedWorkers(entry).length>0);
    bot.store.saveHead(bot.session);
    bot.restarts.recoveryStarted();
    return bot;
  }

  private restoreChart(kind: ChartKind | undefined) {
    return kind === undefined ? undefined : chartForKind(this.options.bundledSkillsRoot, kind);
  }

  /** A swap has already consumed its checkpoint. Null means skip just this chart turn. */
  private restoreSwapChart(kind: ChartKind | undefined, phase: "interrupted" | "queued") {
    try {
      return this.restoreChart(kind);
    } catch (error) {
      if (!(error instanceof ContractError) || error.code !== "not_found") throw error;
      this.appNotice(`Could not restore the ${phase} /chart request after the core swap. ${error.message}`);
      return null;
    }
  }

  /**
   * An entry the restart did not continue (`reason`): said in this chat, with the messages that waited behind it. They never
   * reached the provider, so sending them cannot repeat anything: the notice offers to send them now as they were (your own
   * lines shown as you wrote them), so your words are never left behind with only a note (2026-11-09).
   */
  restartPaused(entry: RestartEntry, reason: string): string {
    const waiting = (entry.queued ?? []).filter((saved) => ["user", "app", "background"].includes(saved.origin));
    const own = (userId: string) => this.owner.records.find((record) => record.id === userId && record.role === "user")?.text ?? null;
    const offered = waiting.length > 0 && !this.owner.readOnly && !!this.botFor(entry.engine);
    const language = this.options.language?.();
    const text = restartPausedNotice(entry, reason, own, offered, language);
    if (!offered) return this.appNotice(text);
    let sent = false;
    return this.appNotice(text, [{ label: resendWaitingLabel(language), recommended: true }], (index) => {
      if (index !== 0 || sent) return;
      sent = true;
      const bot = this.botFor(entry.engine);
      if (!bot) return;
      // As a continued restart sends them (`adoptRestart`): in their order, each a turn of its own, after any under way.
      for (const saved of waiting) {
        const userId = saved.userId && this.owner.records.some((record) => record.id === saved.userId) ? saved.userId : null;
        const tabRequestId = TicketRequestId.safeParse(saved.tabRequestId);
        const origin = userId || tabRequestId.success ? saved.origin : saved.origin === "user" ? "app" : saved.origin;
        const turn = bot.newTurn(origin as Origin, saved.words, userId);
        if (tabRequestId.success) bot.group.watchTicketDelivery(turn, tabRequestId.data);
        turn.id = saved.turnId; turn.messageId = saved.messageId; turn.handoffId = saved.handoffId; turn.conducted = saved.conducted;
        Object.assign(turn, restoredRoutine(saved));
        if (saved.automaticRecovery === true) turn.automaticRecovery = true;
        if (saved.report === true) turn.report = true;
        Object.assign(turn, workerNoteOf(saved.workerNote));
        if (saved.plugin) turn.plugin = saved.plugin;
        Object.assign(turn, ticketOf(saved.ticket));
        turn.chart = this.restoreChart(saved.chart)?.chart;
        bot.turns.enqueue(turn);
      }
      if (!bot.turn) bot.next();
      this.log(`restart ${entry.botId}: the ${waiting.length} message(s) that waited were sent at the user's pick`);
    });
  }

  adoptRestart(entry: RestartEntry): void {
    const bot = this.host.retainRestartIdentity(entry);
    const restarted = bot.restartedWorkers(entry);
    // Older Bot ports carry only the queue. Workers on the current port also receive their checkpoint.
    bot.restarts?.restartAdopted(entry.workers, entry.restartedAt, entry.providerTurnId);
    // Claude app workers (own processes) are told to the coordinator; its head's own workers the app reconciles itself.
    // A Codex or Antigravity head hears only of those with no result coming: a held report says it itself, a waiting one wakes.
    const headRun = capabilitiesOf(bot.engine).workersRunIn === "head";
    const ownWorkers=[...(entry.claudeWorkers ?? []), ...restarted.filter(r=>r.adapter==="claude-process" && (!headRun || (r.report.state === "none" && !r.wait))).map(r=>r.id)];
    const continues = entry.continue && (!HEAD_CAPABILITIES[entry.engine].confirmsRestartTurn || !!entry.providerTurnId?.trim());
    // With no continuation to carry them, such a head gets a turn of its own for them. The head starts before anything is
    // queued: a refused recovery throws here, and nothing is sent.
    const tell = headRun && !continues && ownWorkers.length > 0;
    if (tell) bot.ensureHead();
    const interrupted = restarted.filter(r => r.engineData.restartSafe === false).map(r => r.id);
    const reconciled=[...(entry.workers ?? []).map(w=>w.id), ...restarted.filter(r=>r.adapter!=="claude-process" && r.engineData.restartSafe!==false).map(r=>r.id)];
    const nativeContext=entry.nativeChildren?.length?nativeRestartContext(entry.nativeChildren,{cwd:entry.nativeCwd??bot.commandFolder,configDir:entry.nativeConfigDir,sessionId:entry.sessionId!}):"";
    const pending: Turn[] = [];
    if (continues) {
      const chart = this.restoreChart(entry.chart);
      const continuation = chart ? `${chart.note}\n\n${RESTART_NOTE}` : RESTART_NOTE;
      const turn=bot.newTurn(entry.userId ? "user" : "app",continuation+nativeContext+(reconciled.length ? "\nExisting worker task IDs (the app reconciles these; do not create replacements): "+reconciled.join(", ") : "")
        +(ownWorkers.length ? "\nApp worker task IDs interrupted by the restart (nothing was replayed; continue any that are still needed with app_send_message to the same task_id, do not create replacements): "+ownWorkers.join(", ") : ""),entry.userId??null);
      turn.handoffId=entry.handoffId??null;
      // The turn that was cut off stems from the same plugin, if one (M7-O05).
      if(entry.plugin)turn.plugin=entry.plugin;
      if(entry.report===true)turn.report=true;
      Object.assign(turn, ticketOf(entry.ticket));
      turn.chart = chart?.chart;
      // Keep task correlation, but use a new transport turn: the prior turn is visibly interrupted.
      turn.retried=true; // A failed resume must never fall back to a fresh session/replay.
      pending.push(turn);
    }
    for(const saved of entry.queued){
      if(!["user","app","background"].includes(saved.origin))throw Error("Queued work origin requires reconciliation.");
      const turn=bot.newTurn(saved.origin as Origin,saved.words,saved.userId);
      const tabRequestId = TicketRequestId.safeParse(saved.tabRequestId);
      if (tabRequestId.success) bot.group.watchTicketDelivery(turn, tabRequestId.data);
      turn.id=saved.turnId;turn.messageId=saved.messageId;turn.handoffId=saved.handoffId;turn.conducted=saved.conducted;turn.retried=true;
      Object.assign(turn, restoredRoutine(saved));
      if (saved.automaticRecovery === true) turn.automaticRecovery = true;
      if (saved.report === true) turn.report = true;
      Object.assign(turn, workerNoteOf(saved.workerNote));
      if(saved.plugin)turn.plugin=saved.plugin;
      Object.assign(turn, ticketOf(saved.ticket));
      turn.chart = this.restoreChart(saved.chart)?.chart;
      pending.push(turn);
    }
    if (interrupted.length) {
      // Give the report its own app turn. Reconciliation can consume the continuation prompt when the old turn already ended.
      const report = bot.newTurn("app", restartInterruptedWorkers(interrupted), null);
      report.retried = true;
      pending.push(report);
    }
    if (tell) {
      const note = bot.newTurn("app", restartInterruptedAppWorkers(ownWorkers), null);
      note.retried = true;
      pending.push(note);
    }
    for (const turn of pending) bot.queue.push(turn);
    if (bot.queue.length) bot.next();
    // A Codex or Antigravity head's workers live in it: it starts to check and resume them, and to hand over reports they still owe
    // (`sessionHoldsWork`: also when a finished worker's report is all that is left).
    else if (entry.workers?.some(w => w.wasActive || w.reportPending) || (headRun && restarted.length) || bot.headRun.sessionHoldsWork()) bot.ensureHead();
  }

  /** At the new core's start: go on in the sessions the old core handed over (`--resume`), then what waited. */
  adoptSwap(entries: SwapEntry[]) {
    for (const entry of entries) {
      const bot = this.botFor(entry.engine);
      if (bot && entry.sessionId) {
        bot.headRun.sessionAdopted({ sessionId: entry.sessionId, started: true, ...bot.restarts.savedPromptHash(entry.sessionId) });
        bot.headRun.adoptedAs(!!entry.continue);
        // The same conversation: no wake briefing (what was cut off in the background is said with its next message).
        bot.headRun.briefingGiven();
        bot.store.saveHead(bot.session);
        const cut = bot.takeInterruptedNote();
        if (cut) bot.delivery.queueNote(cut);
        this.log(`core swap: ${entry.engine} resumes session ${entry.sessionId}${entry.continue ? " and carries on" : ""}`);
      }
      if (bot && entry.continue && entry.sessionId) {
        const chart = this.restoreSwapChart(entry.chart, "interrupted");
        if (chart !== null) {
          this.deliverTo(entry.engine, chart ? `${chart.note}\n\n${CONTINUE_NOTE}` : CONTINUE_NOTE, null,
            { origin: "app", chart: chart?.chart, ...(entry.plugin ? { plugin: entry.plugin } : {}), ...(entry.report ? { report: true } : {}), ...ticketOf(entry.ticket) });
        }
      }
      for (const turn of entry.queued) {
        // A queued routine names its own recipient even when its former queue owner is gone.
        if (!bot && !turn.routineEngine) continue;
        const chart = this.restoreSwapChart(turn.chart, "queued");
        if (chart === null) continue;
        const origin = (["user", "app", "background"] as string[]).includes(turn.origin) ? turn.origin as Origin : "app";
        const userId = turn.userId && this.owner.records.some((record) => record.id === turn.userId) ? turn.userId : null;
        try {
          this.deliverTo(turn.routineEngine ?? entry.engine, turn.words, userId, {
            ...restoredRoutine(turn), origin: userId || turn.tabRequestId ? origin : origin === "user" ? "app" : origin,
            tabRequestId: turn.tabRequestId,
            chart: chart?.chart,
            ...(turn.automaticRecovery === true ? { automaticRecovery: true } : {}), ...(turn.report === true ? { report: true } : {}), ...(turn.plugin ? { plugin: turn.plugin } : {}),
            ...workerNoteOf(turn.workerNote), ...ticketOf(turn.ticket),
          });
        } catch (error) {
          if (!turn.routineEngine) throw error;
          this.log(`core swap: routine for ${turn.routineEngine} could not be restored: ${(error as Error).message}`);
        }
      }
    }
  }
}
