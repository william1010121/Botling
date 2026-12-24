// TurnControl (M7-S52): the turn under way and the line of messages behind it. Where a new turn goes (`route`: now, joined with
// the turn under way by steering or an Antigravity insert, paused for, or queued), how the turn after it is picked (`next`), the
// turn set aside while claude answered the other head first (`deferred`, `unbegun`), a stop and its drain (`stop`, `drained`),
// a wait for a turn's end (`await`), and the cards of finished subagents (`reportFinished`). It owns fifteen fields: `turn`,
// `queue`, `finished`, `draining`, `ignoreResults`, `paused`, `reportAsked`, `pendingEnded`, `ending`, `contextSent`, `steered`,
// `claudeMidTurn`, `inserting`, `deferred`, `unbegun`. It follows the bridge convention of `core/bot/context.ts`: the moved
// bodies are what they were in `Bot` and say `this.options`, `this.head`, `this.finishTurn(...)`; the BRIDGE BLOCK below is every
// name it borrows, one forwarder each: the shared names through the BotContext, `Bot`'s own through the host. `Bot` keeps a
// delegate for every name moved here that something outside this class reaches, and an accessor for every field.
// Not moved (still in `Bot`): `redrawQueued` (the decisions card). `begin` is `launch` here (M7-S60) and stays in `Bot` as its delegate,
// because a test patches `begin` on the instance and `routeTurn` must reach that patch.
import { prepareWorkerReport } from "./worker-report";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ContractError, type Event, type ResultOf } from "../../contract";
import { capabilitiesOf } from "../agent/capabilities";
import type { CommandState } from "../agent/stream";
import type { Bot, Status } from "../bot";
import { archiveLine, reportNote } from "../briefing";
import { fromPromise } from "../effect/from-promise";
import { runPromise } from "../effect/runtime";
import { isActive, type Engine } from "../heads";
import { JOINED_NOTES_LIMIT, joinWorkerNotes } from "../worker-core";
import { NOTE_OVERTAKEN } from "../prompt-arch/notes";
import { PAUSE_NOTE, RESUME_NOTE } from "../prompts";
import { parseReply } from "../reply";
import type { SubagentRecord } from "../subagents";
import { markGraphicReply, type ChatRecord } from "../store/records";
import type { BotContext } from "./context";
import type { AgentHead, BotOptions, Origin, PresetTurnIds, Turn } from "./types";
import { turnCommandId } from "./view-functions";

const stopped = (): ResultOf<"turn.stop"> => ({ stopped: true, killed: [], forced: false });

export class TurnControl {
  constructor(private readonly host: Bot, private readonly ctx: BotContext) {}

  // ---- Bridge: the names borrowed from `Bot` (one line each) ----
  private get options(): BotOptions { return this.ctx.options; }
  private get id() { return this.ctx.id; }
  private get engine(): Engine { return this.ctx.engine; }
  private get subagents() { return this.ctx.subagents; }
  private get owner(): Bot { return this.ctx.owner; }
  private get members(): Bot[] { return this.ctx.members; }
  private get peers(): Bot[] { return this.ctx.peers; }
  private get paths() { return this.ctx.paths; }
  private get sharesChat(): boolean { return this.ctx.sharesChat; }
  private log(line: string) { this.ctx.log(line); }
  private emit(event: Event) { this.ctx.emit(event); }
  private requireEngineRoute(head: Engine, from?: Engine) { this.ctx.requireEngineRoute(head, from); }
  private get head() { return this.host.head; }
  private get records(): ChatRecord[] { return this.host.records; }
  private get approvals() { return this.host.approvals; }
  private get tidying() { return this.host.tidying; }
  private get switching() { return this.host.switching; }
  private get switchReady() { return this.host.switchReady; }
  private get swapHold() { return this.host.swapHold; }
  private get settingsHold() { return this.host.settingsHold; }
  private get folderPending() { return this.host.folderPending; }
  private get modelSettingsPending() { return this.host.modelSettingsPending; }
  private get managedPending() { return this.host.managedPending; }
  private get restartWorkRunning() { return this.host.restartWorkRunning; }
  private get claimHold() { return this.host.claimHold; }
  private newTurn(origin: Origin, words: string, userId: string | null, ids?: PresetTurnIds): Turn { return this.host.newTurn(origin, words, userId, ids); }
  private begin(turn: Turn, head?: AgentHead) { this.host.begin(turn, head); }
  private deliver(turn: Turn, given?: AgentHead) { return this.host.deliver(turn, given); }
  private delivered(turn: Turn) { this.host.delivered(turn); }
  private redrawQueued(turn: Turn) { this.host.redrawQueued(turn); }
  private turnImages(turn: Turn): string[] { return this.host.delivery.turnImages(turn); }
  private compose(turn: Turn, brief: boolean): string { return this.host.compose(turn, brief); }
  private finishTurn(turn: Turn, status: Status, error?: string) { this.host.finishTurn(turn, status, error); }
  private handOver(): Promise<void> { return this.host.handOver(); }
  private canSwitchInPlace(head: AgentHead): boolean { return this.host.headRun.canSwitchInPlace(head); }
  private clearIdle() { this.host.clearIdle(); }
  private scheduleIdle() { this.host.headRun.scheduleIdle(); }
  private place(turn: Turn): ChatRecord { return this.host.headRun.place(turn); }
  private notice(text: string) { this.host.notice(text); }
  private bumpUnread() { this.host.bumpUnread(); }
  private markSeen(ids: string[], head: Engine) { this.host.recordsBook.markSeen(ids, head); }
  private persist(soon?: boolean) { this.host.persist(soon); }
  private messageView(record: ChatRecord) { return this.host.messageView(record); }
  private updated() { this.host.updated(); }
  private settleTurnApprovals() { this.host.settleTurnApprovals(); }
  private headStopped(head: Engine) { this.host.group.headStopped(head); }
  private checkSettingsHold() { this.host.checkSettingsHold(); }
  private holdForSettings(turn: Turn) { this.host.restarts.holdForSettings(turn); }
  private releaseSettingsHold(): boolean { return this.host.restarts.releaseSettingsHold(); }
  private waitsForRestart(turn: Turn): boolean { return this.host.restarts.waitsForRestart(turn); }

  // ---- Fields owned here (`Bot` reads and writes them through accessors) ----
  /** The turn under way. */
  turn: Turn | null = null;
  /** Messages that wait for the turn under way (or the tidy) to end. */
  queue: Turn[] = [];
  finished = new Map<string, Status>();
  draining: { head: AgentHead; resolve: () => void; promise: Promise<void> } | null = null;
  /** Results still to come from turns ended early (a tidy or a guest turn that ran late): they belong to nobody. */
  ignoreResults = 0;
  /** Work paused for the user's message (1.x's `pausedWork`): carried on once the user has been answered. */
  paused: { conducted: boolean; handoffId: string | null } | null = null;
  /** Finished subagents a silent turn has already been asked to report, once. */
  reportAsked = new Set<string>();
  /** Subagents that ended between turns: the next turn claude starts itself reports them. */
  pendingEnded: string[] = [];
  /** Heads being ended (a Stop it did not listen to, quitting): nothing they print counts any more. */
  ending = new WeakSet<AgentHead>();
  /** The other head's words written to claude mid-turn, by message uuid: one that gets a turn of its own is the app's. */
  contextSent = new Set<string>();
  /** Your lines written to claude while its turn ran, by message uuid: one claude begins a turn of its own for is answered there. */
  steered = new Map<string, Turn>();
  /**
   * claude has a turn under way: it said "started" for a line, or its turn said something, and no result came since.
   * A "started" for a line then means claude read it into that turn (3353d2d9), never a turn of its own.
   */
  claudeMidTurn = new WeakSet<AgentHead>();
  /** A turn that carries workers' reports began since one of the app's waiting messages last left the line (`reportGoesFirst`). */
  private reportWentLast = false;
  /** Your lines offered into an Antigravity turn (`offerInsert`), by id: in the queue ("Queued") until it reads them. */
  inserting = new Map<string, Turn>();
  /** Our turn that claude has not begun yet, set aside while it answers the other head's words first. */
  deferred: Turn | null = null;
  /**
   * The deferred turn back as the turn under way that claude has not begun yet (no "started", no output), and the clock
   * that ends it if claude never does: its words were taken into the turn that just ended, so nothing more comes for it.
   */
  unbegun: { turn: Turn; head: AgentHead; timer: ReturnType<typeof setTimeout> } | null = null;

  // ---- TurnBook transitions: the only places `turn` and `queue` are assigned (M7-S54) ----
  /** `turn` waits behind the turn under way (or the tidy): last in line. */
  enqueue(turn: Turn) { this.queue.push(turn); }
  /** A message that waits for this head's own work before a model/effort restart goes first in line (`holdForSettings`). */
  enqueueFirst(turn: Turn) { this.queue.unshift(turn); }
  /**
   * Who is next: your waiting messages, in the order you wrote them, before any of the app's; among the app's, workers'
   * questions (in their order) before the rest; else the first in line.
   */
  private get nextInLine(): Turn | undefined {
    return this.queue.find((turn) => turn.open && turn.origin === "user")
      ?? this.queue.find((turn) => turn.open && turn.workerNote?.kind === "question")
      ?? this.queue.find((turn) => turn.open);
  }
  /** The message whose turn it is leaves the line, if any. */
  dequeue(): Turn | undefined {
    const next = this.nextInLine;
    return next ? this.queue.splice(this.queue.indexOf(next), 1)[0] : this.queue.shift();
  }
  /** The message at `at` leaves the line (read into the turn under way, or taken back). */
  dequeueAt(at: number) { this.queue.splice(at, 1); }
  /** Every waiting message leaves the line (quitting): the caller ends them. */
  dequeueAll(): Turn[] { return this.queue.splice(0); }
  /** `turn`, under way and not begun by claude, is set aside while claude answers a line first (turn cleared first, as it always was). */
  setAside(turn: Turn) { this.close(); this.deferred = turn; }
  /** The turn set aside is no longer set aside (it is the turn under way again, or it ended); hands it back. */
  takeBack(): Turn | null { const turn = this.deferred; this.deferred = null; return turn; }
  /** Your line `next` was written to claude's stdin mid-turn (`id`, lower case): if claude begins a turn for it, it is answered there. */
  steerStarted(id: string, next: Turn) { this.steered.set(id, next); }
  /** Claude read the line `id` into a turn, or ended it: nothing more comes for it. */
  steerSettled(id: string) { this.steered.delete(id); }
  /** The other head's words `id` were written to claude mid-turn. */
  contextWritten(id: string) { this.contextSent.add(id); }
  /** Claude read, or began a turn for, the other head's words `id`: false if they were not written mid-turn. */
  contextSettled(id: string): boolean { return this.contextSent.delete(id); }
  /** The head's process is gone: what was written to it mid-turn will never be read. */
  forgetSent() { this.contextSent.clear(); this.steered.clear(); }
  /** Your line `next` was offered into an Antigravity turn under `id`. */
  insertOffered(id: string, next: Turn) { this.inserting.set(id, next); }
  /** Work was paused for your message (`pause`): it carries on once you are answered. */
  startPause(paused: NonNullable<TurnControl["paused"]>) { this.paused = paused; }
  /** No work waits for your answer any more (carried on, stopped, or the process is gone). */
  endPause() { this.paused = null; }
  /** A stopped turn drains: nothing begins until its head ends it (`drained`, or `endDrain` once the wait is over). */
  startDrain(draining: NonNullable<TurnControl["draining"]>) { this.draining = draining; }
  /** The wait for `draining` is over: it no longer holds the line, unless a newer drain replaced it. */
  endDrain(draining: NonNullable<TurnControl["draining"]>) { if (this.draining === draining) this.draining = null; }
  /** The next result belongs to nobody (a turn ended early, a tidy or guest turn that ran late). */
  ignoreNext() { this.ignoreResults += 1; }
  /** A result that belonged to nobody came. */
  ignoredArrived() { this.ignoreResults -= 1; }
  /** The head's process is gone: no result is to come. */
  ignoreNone() { this.ignoreResults = 0; }
  /** `head` is being ended: nothing it prints counts any more. */
  headEnding(head: AgentHead) { this.ending.add(head); }
  /** claude has a turn under way on `head` (it said "started" for a line, or its turn said something). */
  midTurnStarted(head: AgentHead) { this.claudeMidTurn.add(head); }
  /** claude's turn on `head` ended (its result came). */
  midTurnEnded(head: AgentHead) { this.claudeMidTurn.delete(head); }
  /** How turn `id` ended. */
  recordFinished(id: string, status: Status) { this.finished.set(id, status); }
  /** Publish the terminal status to future awaiters before resolving existing ones. */
  settle(turn: Turn, status: Status) {
    turn.drafts?.forget();
    this.recordFinished(turn.id, status);
    if (status !== "done" && turn.handoffId) this.host.group.interruptHandoff(turn.handoffId);
    turn.resolve(status);
  }
  /** A subagent ended between turns: the next turn claude starts itself reports it. */
  subagentEnded(id: string) { this.pendingEnded.push(id); }
  /** The subagents that ended between turns, handed to the turn that reports them. */
  takeEnded(): string[] { return this.pendingEnded.splice(0); }
  /** What a reply said covers the subagents that ended so far. */
  clearEnded() { this.pendingEnded = []; }
  /** `turn` is the turn under way (`Bot.begin`'s name is taken by the forwarder to it below). */
  start(turn: Turn) { this.turn = turn; }
  /** No turn is under way. */
  close() { this.turn = null; }

  /** A head whose workers report in a turn it starts itself (Codex, Antigravity) began one. */
  reportBegan() { this.reportWentLast = true; }

  /**
   * A finished worker's report goes before the app's own waiting messages (workers' notes, routines, checks). Those come
   * faster than a busy head answers them, so a report that waited for an empty line waited for hours (2026-12-24: 36
   * reports, up to 116 minutes, their slots left empty). Your own messages still go first (`nextInLine`), and after a
   * report turn one of the app's waiting messages goes before the next report, so neither side starves.
   */
  get reportGoesFirst(): boolean {
    if (this.reportWentLast || this.paused || this.swapHold || this.switching || this.switchReady) return false;
    const next = this.nextInLine;
    return !!next && next.origin !== "user";
  }

  // ---- Moved from `Bot` ----
  /** Makes `turn` the one under way and sends it (waking the bot if it sleeps): the body of `Bot.begin`, which stays there as its delegate. */
  launch(turn: Turn, head?: AgentHead) {
    if (turn.routineEngine && turn.routineEngine !== this.engine) {
      // The owner changed engines while this routine waited. Move the same turn (and receipt)
      // to the head that now owns its engine before emitting turn.started or sending any words.
      try {
        this.requireEngineRoute(turn.routineEngine, this.owner.engine);
        const target = this.owner.engine === turn.routineEngine ? this.owner : this.owner.makePartner(turn.routineEngine);
        if (!target) throw new ContractError("conflict", "Requested routine engine is unavailable.");
        target.route(turn);
      } catch (error) {
        this.finishTurn(turn, "failed", (error as Error).message);
        return;
      }
      this.next();
      return;
    }
    if (!prepareWorkerReport(turn)) {
      turn.open = false;
      this.settle(turn, "stopped");
      return;
    }
    if (turn.report) this.reportBegan();
    this.start(turn);
    if (!turn.tabRequestId) this.delivered(turn);
    this.redrawQueued(turn);
    this.clearIdle();
    if (turn.origin !== "tidy") {
      this.emit({ type: "turn.started", botId: this.id, turnId: turn.id, messageId: turn.messageId, head: this.engine });
      this.updated();
    } else if (turn.callIn) this.updated();
    // Handing the turn to the agent starts its process (ps for the process ledger, locks, fsyncs, the
    // recent-chat briefing): synchronous work that took seconds on a busy machine. A message you send is
    // accepted once its line is saved, so chat.send must answer first; deliver re-checks the turn.
    if (turn.origin === "user") setImmediate(() => { void this.deliver(turn, head); });
    else void this.deliver(turn, head);
  }

  /** Where a new turn goes: now, joined with the one under way, or after it. The turn that carries it. */
  route(turn: Turn): Turn {
    if (this.options.deferTurn && !turn.released) {
      turn.released = true;
      const kept = this.options.deferTurn({
        botId: this.id, turnId: turn.id, messageId: turn.messageId, userId: turn.userId, origin: turn.origin, words: turn.words,
        engine: turn.routineEngine ?? this.engine, routine: turn.routine === true, done: turn.done,
        release: () => ({ turnId: this.route(turn).id, done: turn.done }),
      });
      if (kept) return turn;
    }
    const routed = this.routeTurn(turn);
    if (routed === turn && this.queue.includes(turn)) {
      this.redrawQueued(turn);
      if (this.host.settings.retiringHead) void this.host.settings.retryHandoff();
    }
    return routed;
  }

  routeTurn(turn: Turn): Turn {
    this.requireEngineRoute(this.engine, this.owner.engine);
    // Worker report offers rely on deliverWorkerReport's idle pre-check.
    const current = this.turn;
    // The core is being swapped (hot-swap.ts): nothing new begins; it waits and is handed over.
    if (this.swapHold) { this.enqueue(turn); return turn; }
    // Keep the message in line until stop releases the head, so next can apply any pending switch before sending.
    if (this.draining) { this.enqueue(turn); return turn; }
    // A switch of engine waits for this message: the handoff first, then the message (`restartsBeforeMessage`).
    if (!current && this.switchReady) { this.enqueue(turn); void this.handOver(); return turn; }
    // A message already waits for this head's work before a model/effort restart: this one goes after it.
    if (this.settingsHold) { this.enqueue(turn); this.checkSettingsHold(); return turn; }
    if (!current && !this.tidying && !this.switching && this.waitsForRestart(turn) && this.head?.running && this.restartWorkRunning
      && (this.folderPending || (this.modelSettingsPending && !this.canSwitchInPlace(this.head)))) {
      this.holdForSettings(turn);
      return turn;
    }
    if (!current && !this.tidying && !this.switching) { this.begin(turn); return turn; }
    // A saved model/effort, or a new working folder, belongs to a new turn, never to steering the old process.
    // While it tidies before sleep nothing joins a turn of claude's own (a report): its process is about to end.
    if (current && (this.modelSettingsPending || this.folderPending || this.tidying)) { this.enqueue(turn); return turn; }
    // A scoped chart reader belongs to one provider turn. Keep chat sends on either side separate.
    if (current && (current.chart || turn.chart || turn.tabRequestId)) { this.enqueue(turn); return turn; }
    if (current && this.canPause(current, turn)) return this.pause(current, turn);
    if (current && this.canSteer(current, turn) && this.steerInto(current, turn)) return current;
    if (current && this.offerInsert(current, turn)) {
      this.enqueue(turn);
      this.log("you wrote while Antigravity worked: your message goes into its turn with its next tool result (queued until then)");
      return turn;
    }
    this.enqueue(turn);
    this.log("a message waits for the turn under way");
    return turn;
  }

  /**
   * `Bot.pausing`: you wrote while it works on something you did not start (handed-over work, a
   * routine, a report, claude's own turn). Unless stopping it would lose work (an approval is open, a
   * subagent runs in the foreground), that work waits until you are answered. Codex pauses only
   * handed-over work (its other turns take your message in with `turn/steer`, as 1.x).
   */
  private canPause(current: Turn, next: Turn): boolean {
    if (next.origin !== "user" || next.plugin || current.origin === "user" || current.origin === "tidy" || this.paused) return false;
    if (!current.open || !current.sent || !current.head?.running || current.head !== this.head || this.queue.length || this.draining || this.ignoreResults) return false;
    if (this.approvals.size || this.subagents.running.some((subagent) => !subagent.background)) return false;
    const pause = this.head?.capabilities.pause;
    return pause === "any" || (pause === "conducted" && current.conducted);
  }

  /** Pauses `current` for your message `next` (1.x's `route` with `pausing`): see the header. */
  private pause(current: Turn, next: Turn): Turn {
    const paused = { conducted: current.conducted, handoffId: current.handoffId };
    next.words = `${PAUSE_NOTE}\n\n${next.words}`;
    // Your message joins the turn, which is yours from now on; the work it was on waits.
    current.conducted = false;
    current.handoffId = null;
    if (!this.steerInto(current, next)) {
      current.conducted = paused.conducted;
      current.handoffId = paused.handoffId;
      next.words = next.words.slice(PAUSE_NOTE.length + 2);
      this.enqueue(next);
      return next;
    }
    this.startPause(paused);
    this.log("you wrote while it worked on something you did not start: that work is paused for your message");
    return current;
  }

  /** `Bot.resumePausedWork`: the user has been answered; the paused work goes on, on its own hand-off. */
  private resumePaused(): boolean {
    const paused = this.paused;
    if (!paused) return false;
    this.endPause();
    if (!this.head?.running) return false;
    // A hand-off stopped (or settled) meanwhile has nothing left to carry on.
    if (paused.handoffId && !this.owner.conductor.records.some((record) => record.id === paused.handoffId && isActive(record))) return false;
    const turn = this.newTurn("app", RESUME_NOTE, null);
    turn.conducted = paused.conducted;
    turn.handoffId = paused.handoffId;
    this.log("carrying on with the work paused for your message");
    this.begin(turn);
    return true;
  }

  /**
   * 1.x's steering: a message from you while a head works joins the turn under way (Codex: `turn/steer`;
   * claude: on its stdin), unless that turn is handed-over work (paused for you: `canPause`) or the tidy.
   * claude takes it in the user's own turn whatever is open; in work the user did not start only with no approval open and no foreground subagent at work (else it waits).
   */
  private canSteer(current: Turn, next: Turn): boolean {
    // A plugin's message is never read into a turn under way (M7-O05): that turn is checked as whoever made it, and the plugin's words would ride in it.
    if (next.origin !== "user" || next.plugin || current.origin === "tidy" || current.conducted || !current.open || !current.sent) return false;
    if (current.head !== this.head || !this.head?.running || this.draining || this.ignoreResults || this.ending.has(this.head)) return false;
    if (this.head.capabilities.steer === "none") return false;
    if (this.head.capabilities.steer === "turn-steer") return true;
    // claude reads a line on its stdin at its next step, so an open approval (answered by its card, never by words) or a
    // foreground subagent does not stop the user's own turn from taking it. Work the user did not start keeps those
    // gates: there `canPause` refused for them, and joining it unpaused would turn it into the user's turn.
    if (this.queue.length) return false;
    return current.origin === "user" || (!this.approvals.size && !this.subagents.running.some((subagent) => !subagent.background));
  }

  /**
   * An Antigravity head cannot take words into a running prompt (ACP has no steer), but every tool it calls is the
   * app's: your line `next` is offered to the turn under way and rides on its next tool result (`AgyAcpHead.offerInsert`).
   * It stays in the queue, "Queued", until the head says it was read (`insertDelivered`); a turn that ends without
   * another tool call drops the offer and the queue sends it as the next turn. The same gates as claude's steering.
   */
  private offerInsert(current: Turn, next: Turn): boolean {
    const head = this.head;
    if (!head?.capabilities.insertAtToolResult || typeof head.offerInsert !== "function") return false;
    if (next.origin !== "user" || next.plugin || current.origin === "tidy" || current.conducted || !current.open || !current.sent) return false;
    if (current.head !== head || !head.running || this.draining || this.ignoreResults || this.ending.has(head)) return false;
    // Behind a message that waits for the next turn it would jump the order.
    const offered = new Set(this.inserting.values());
    if (this.queue.some((turn) => !offered.has(turn))) return false;
    if (current.origin !== "user" && this.approvals.size) return false;
    if (this.turnImages(next).length) return false;
    const id = (next.userId ?? next.messageId).toLowerCase();
    if (!head.offerInsert(id, next.words)) return false;
    this.insertOffered(id, next);
    return true;
  }

  /** Antigravity read your line with a tool result of its turn: it joins that turn, as a steered line does. */
  insertDelivered(head: AgentHead, id: string) {
    const next = this.inserting.get(id);
    if (!next) return;
    this.inserting.delete(id);
    const current = this.turn;
    const at = this.queue.indexOf(next);
    if (at < 0 || !next.open || next.sent || !current?.open || current.head !== head) return;
    this.dequeueAt(at);
    next.head = head;
    next.sent = true;
    this.joinTurn(current, next);
    this.delivered(next);
    this.redrawQueued(next);
    this.log("Antigravity read your message with a tool result: it joined its turn");
  }

  /** A line offered into an Antigravity turn leaves the queue another way (taken back, sent as a turn): the offer goes. */
  private withdrawInsert(turn: Turn) {
    const id = (turn.userId ?? turn.messageId).toLowerCase();
    if (this.inserting.get(id) !== turn) return;
    this.inserting.delete(id);
    const head = this.head;
    if (head?.capabilities.insertAtToolResult && typeof head.withdrawInsert === "function") head.withdrawInsert(id);
  }

  /** Steers `next` into `current`: the reply now answers your latest words, and shows after them. */
  private steerInto(current: Turn, next: Turn): boolean {
    const head = this.head;
    if (!head) return false;
    const turnSteer = head.capabilities.steer === "turn-steer";
    if (turnSteer) {
      if (!head.steer?.(this.compose(next, false))) return false;
    } else {
      // claude reads it into the turn under way at once (priority "now"; a foreground subagent at work goes to the
      // background first, so it is not stopped); if that turn ends first, it begins a turn of its own for it (`steeredStarted`).
      const id = next.userId ?? next.messageId;
      next.head = head;
      next.sent = true;
      this.steerStarted(id.toLowerCase(), next);
      head.send(this.compose(next, false), id, this.turnImages(next), { now: true });
      current.steeredNow = true;
    }
    this.joinTurn(current, next);
    this.delivered(next);
    this.log(turnSteer ? "you wrote while Codex worked: your message joined its turn (turn/steer)" : "you wrote while claude worked: your message went into its turn");
    return true;
  }

  /** `next`, already read into `current`: their cards join, the turn is yours, and the reply so far moves below your line. */
  private joinTurn(current: Turn, next: Turn) {
    current.origin = "user";
    current.userId = next.userId;
    current.words = next.words;
    // The reply now answers the steered words, sent with the mode of that moment.
    current.graphicMode = next.graphicMode;
    // A ticket picked in the composer is not lost to a later message that picked none.
    if (next.ticket && (next.ticket.target || !current.ticket)) current.ticket = next.ticket;
    current.about.push(...next.about);
    for (const id of next.peer) current.peer.add(id);
    this.markSeen([...next.about, ...(next.userId ? [next.userId] : [])], this.engine);
    // The reply so far moves below your new line, where its end will be.
    const record = current.record;
    if (record) {
      markGraphicReply(record, current.graphicMode);
      const at = this.records.indexOf(record);
      if (at >= 0) {
        this.records.splice(at, 1);
        this.emit({ type: "message.removed", botId: this.id, messageId: record.id });
        this.records.push(record);
        this.persist();
        this.emit({ type: "message.added", botId: this.id, message: this.messageView(record) });
      }
    }
    void current.done.then(next.resolve);
  }

  /**
   * claude begins a turn of its own for a line of yours it was sent mid-turn (the turn under way ended
   * before it read it in): that turn answers you. Our turn sent after it and not begun waits for it.
   */
  steeredStarted(head: AgentHead, next: Turn) {
    if (head !== this.head || this.ignoreResults || this.draining || this.ending.has(head)) return;
    const waiting = this.turn;
    // Read into the turn under way after all.
    if (waiting && (!waiting.open || waiting.head !== head || waiting.reply.text || waiting.steps.length || waiting.record || this.deferred)) return;
    if (waiting) this.setAside(waiting);
    const turn = this.newTurn("user", next.words, next.userId);
    if (next.plugin) turn.plugin = next.plugin;
    if (next.ticket) turn.ticket = next.ticket;
    turn.head = head;
    turn.sent = true;
    turn.about = [...next.about];
    this.start(turn);
    this.clearIdle();
    this.emit({ type: "turn.started", botId: this.id, turnId: turn.id, messageId: turn.messageId, head: this.engine });
    this.updated();
    this.log("claude read your line after its turn ended: it answers it in a turn of its own");
  }

  /**
   * claude is done with a message the app sent it (`command_lifecycle`'s end). A message it took into the turn under way
   * ("absorbed_mid_turn") gets no "started" and no result of its own: only this, before that turn's result. A turn of ours
   * set aside for it (deferred) would otherwise wait for a turn that never comes, and everything after it with it.
   * A turn under way that it ends is left to the result that follows (that result is its answer).
   */
  commandEnded(head: AgentHead, id: string, state: CommandState) {
    // Words steered into a turn, or the other head's words: read in there, nothing more comes for them.
    this.steerSettled(id);
    this.contextSettled(id);
    // The turn set aside and back as the turn under way, not begun: its end after the result means claude took its words
    // into the turn that just ended (2026-11-09: it waited for a turn that never came, hours of "Thinking").
    const unbegun = this.unbegun;
    if (unbegun && unbegun.head === head && this.turn === unbegun.turn && turnCommandId(unbegun.turn) === id) {
      this.clearUnbegun();
      this.finishTurn(unbegun.turn, state === "completed" ? "done" : "stopped");
      this.log(`claude was done with a message set aside for its own turn (${state}) without beginning it: that turn ended`);
      return;
    }
    const deferred = this.deferred;
    if (!deferred || deferred.head !== head || turnCommandId(deferred) !== id) return;
    this.takeBack();
    // Stopped by you meanwhile: closed already, and claude has nothing of it left to interrupt.
    if (!deferred.open) return;
    const status: Status = state === "completed" ? "done" : "stopped";
    this.finishUnshown(deferred, status);
    this.log(state === "completed" ? "claude took a message into the turn under way: it gets no turn of its own" : `claude dropped a message it had taken into a turn (${state})`);
    this.updated();
  }

  /**
   * `turn`, set aside while claude answered a line first, is the turn under way again: claude begins it now, as a rule at
   * once (it was sent already and waits in claude's queue). Should claude never begin it (its words went into the turn
   * that just ended, and its end was lost or never said), it ends after `deferredStartMs` and what waits behind it goes:
   * never a "Thinking" that lasts until the app is restarted.
   */
  private awaitBegin(turn: Turn, head: AgentHead) {
    this.clearUnbegun();
    const timer = setTimeout(() => {
      if (this.unbegun?.timer !== timer) return;
      this.unbegun = null;
      if (this.turn !== turn || !turn.open || turn.reply.text || turn.steps.length || turn.record) return;
      this.log(`claude did not begin a message set aside for its own turn within ${Math.round(this.deferredStartMs / 1000)} s: that turn ended, and what waits goes on`);
      this.finishTurn(turn, "stopped");
    }, this.deferredStartMs);
    timer.unref?.();
    this.unbegun = { turn, head, timer };
  }

  private get deferredStartMs(): number { return this.options.deferredStartMs ?? 90_000; }

  clearUnbegun() {
    if (!this.unbegun) return;
    clearTimeout(this.unbegun.timer);
    this.unbegun = null;
  }

  /** A worker's note that its final report has overtaken says so: its question is no longer open. */
  private markOvertakenNote(turn: Turn) {
    const note = turn.origin === "app" ? /^<app_worker_note task_id="([^"]+)" run="(\d+)"/.exec(turn.words) : null;
    if (!note) return;
    const record = this.host.workers.claudeWorkerHost?.core.get(note[1]!);
    if (record && record.run === Number(note[2]) && record.status !== "running" && record.report.state === "acknowledged") turn.words = `${NOTE_OVERTAKEN}\n\n${turn.words}`;
  }

  /**
   * `first` is a progress note whose turn has come: the other progress notes in line join it, in order, as one turn (up to
   * `JOINED_NOTES_LIMIT`; the rest stay in line). Each ends as `first` does. A note whose reply also goes to another chat
   * (`relayTo`) stays on its own, and notes are joined only with those of the same plugin.
   */
  private joinNotes(first: Turn) {
    const joinable = (turn: Turn) => turn.workerNote?.kind === "report" && !turn.relayTo && turn.plugin === first.plugin;
    if (!joinable(first)) return;
    const notes = [{ words: first.words, tail: first.workerNote!.tail }];
    let words = first.words;
    for (const turn of this.queue.filter((candidate) => candidate.open && joinable(candidate))) {
      this.markOvertakenNote(turn);
      const more = joinWorkerNotes([...notes, { words: turn.words, tail: turn.workerNote!.tail }]);
      if (Buffer.byteLength(JSON.stringify(more)) > JOINED_NOTES_LIMIT) break;
      notes.push({ words: turn.words, tail: turn.workerNote!.tail });
      words = more;
      this.dequeueAt(this.queue.indexOf(turn));
      turn.open = false;
      this.delivered(turn);
      void first.done.then((status) => { this.recordFinished(turn.id, status); turn.resolve(status); });
    }
    if (notes.length === 1) return;
    first.words = words;
    // No longer one note: should it wait again (a restart), it goes as it is.
    first.workerNote = undefined;
    this.log(`${notes.length} waiting progress notes go in one turn`);
  }

  /** The next waiting message, if any; else the idle clock starts. */
  next(): void {
    if (this.host.settings.retiringHead) void this.host.settings.retryHandoff();
    this.advance();
  }

  private advance(): void {
    // While a stopped turn drains nothing begins (not even the turn set aside): stop() goes on here once it ended.
    while (!this.turn && !this.tidying && !this.switching && !this.draining) {
      const deferred = this.takeBack();
      const head = this.head;
      if (deferred && deferred.head === head && head?.running) {
        if (deferred.open) {
          // It was sent already: claude begins it now.
          this.start(deferred);
          this.awaitBegin(deferred, head);
          return;
        }
        // Stopped meanwhile: what claude does with it belongs to nobody.
        this.ignoreNext();
        head.interrupt();
      }
      if (this.swapHold || this.resumePaused()) return;
      // Your message waits for this head's own work before a model/effort restart.
      if (this.settingsHold && !this.releaseSettingsHold()) return;
      if (this.queue.some((turn) => turn.open) && this.switchReady) {
        void this.handOver();
        return;
      }
      if (this.reportGoesFirst) {
        // Antigravity's head starts the report turn itself, once the turn that just ended has let go of it.
        if (head?.running && head.reportsWaiting?.()) return;
        this.host.workers.claudeWorkerHost?.redeliver();
        if (this.turn) return;
        // The report's turn waits for a model or effort restart: it is first in line, held like a message.
        if (this.settingsHold) continue;
      }
      const waiting = this.dequeue();
      // Your own message is no turn of the app's: it leaves the reports and the app's messages taking turns as they were.
      if (waiting && waiting.origin !== "user") this.reportWentLast = false;
      if (!waiting) {
        this.host.workers.claudeWorkerHost?.redeliver();
        this.scheduleIdle();
        return;
      }
      this.withdrawInsert(waiting);
      if (!waiting.open) continue;
      this.markOvertakenNote(waiting);
      this.joinNotes(waiting);
      this.begin(waiting);
      return;
    }
  }

  private finishUnshown(turn: Turn, status: Status) {
    turn.open = false;
    this.emit({ type: "turn.finished", botId: this.id, turnId: turn.id, messageId: turn.messageId, status, text: "" });
    this.settle(turn, status);
  }

  /** `Bot.reportFinishedSubagents`: the bot answered a finished subagent's news with nothing. */
  reportFinished(ids: string[]) {
    // Codex: a worker's report turn is on its way (or under way); it says what came of it.
    if (capabilitiesOf(this.engine).workersRunIn === "head" && this.managedPending) return this.next();
    const moved = this.options.agents?.movedOut(this.engine);
    const finished = [...new Set(ids)].filter((id) => !moved?.has(id)).map((id) => this.subagents.get(id)).filter((subagent): subagent is SubagentRecord => !!subagent && subagent.status !== "running");
    const ask = finished.filter((subagent) => !this.reportAsked.has(subagent.id));
    if (ask.length && capabilitiesOf(this.engine).nativeSubagents && this.head?.running && !this.queue.length) {
      for (const subagent of ask) this.reportAsked.add(subagent.id);
      const turn = this.newTurn("app", reportNote(ask), null);
      turn.ended = ask.map((subagent) => subagent.id);
      this.begin(turn);
      return;
    }
    if (finished.length) {
      this.notice(finished.map((subagent) => {
        const report = (subagent.result ?? "").split("\n").find((line) => line.trim()) ?? "";
        const line = `Subagent “${subagent.description}” finished.`;
        return report ? `${line} Its report: ${report}` : line;
      }).join("\n"));
      this.bumpUnread();
    }
    this.next();
  }

  /** `quitting`: no polite interrupt first (the app is going), the tree is ended at once. */
  async stop(turnId: string, { quitting = false } = {}): Promise<ResultOf<"turn.stop">> {
    // Stopped by you: the judge does not continue it (1.x's explicit stop wins).
    const turn = this.turn;
    if (!turn || turn.id !== turnId || turn.origin === "tidy") {
      // A message still waiting its turn: taken back (it never reached claude).
      const waiting = this.queue.find((candidate) => candidate.id === turnId);
      if (waiting) {
        this.dequeueAt(this.queue.indexOf(waiting));
        this.withdrawInsert(waiting);
        this.finishUnshown(waiting, "stopped");
        // The message that waited for a model/effort restart was taken back: its card goes too.
        this.checkSettingsHold();
        return stopped();
      }
      // Sent, but set aside while claude answers the other head's words first.
      if (this.deferred?.id === turnId && this.deferred.open) {
        this.finishUnshown(this.deferred, "stopped");
        return stopped();
      }
      // The message held for the other head (a message to both): taken back too.
      const hold = this.claimHold;
      if (hold?.turn.id === turnId) {
        this.host.group.dropClaim();
        clearTimeout(hold.timer);
        hold.turn.open = false;
        this.emit({ type: "turn.finished", botId: this.id, turnId, messageId: hold.turn.messageId, status: "stopped", text: "" });
        hold.turn.resolve("stopped");
        return { stopped: true, killed: [], forced: false };
      }
      // The other head's turn.
      const peer = this.peers.find(bot => bot.ctx.ownsTurn(turnId));
      if (peer) return peer.stop(turnId, { quitting });
      return { stopped: false, killed: [], forced: false };
    }
    this.stopActive(turn);
    const head = turn.head;
    if (!head || !head.running || !turn.sent) { this.next(); return stopped(); }
    if (quitting) {
      this.headEnding(head);
      const result = await head.terminate(1_000);
      return { stopped: true, killed: result.killed, forced: result.forced };
    }
    // Install the drain before interrupting: the provider can synchronously report the result.
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    const draining = { head, resolve, promise };
    this.startDrain(draining);
    try {
      head.interrupt();
      return await runPromise(this.awaitDrain(turnId, draining));
    } catch (error) {
      this.endDrain(draining);
      resolve();
      throw error;
    }
  }

  private stopActive(turn: Turn): void {
    // Stop stops the work paused for the user too.
    this.endPause();
    // Order matters: the turn is closed (and says so) before claude hears of it.
    turn.open = false;
    this.close();
    const text = parseReply(turn.reply.text).body;
    let record = turn.record;
    if (record || turn.origin !== "background") {
      record ??= this.place(turn);
      record.text = text;
      record.state = "stopped";
      record.interrupted = true;
      if (turn.steps.length) record.steps = turn.steps;
      this.persist();
      archiveLine(this.paths.archive, record);
    }
    this.emit({ type: "turn.finished", botId: this.id, turnId: turn.id, messageId: turn.messageId, status: "stopped", text });
    if (record) this.emit({ type: "message.updated", botId: this.id, message: this.messageView(record) });
    this.settle(turn, "stopped");
    this.settleTurnApprovals();
    this.updated();
    // A message this head led for both: the other head gets it now.
    if (this.sharesChat) this.headStopped(this.engine);
  }

  private readonly awaitDrain = Effect.fn("TurnControl.awaitDrain")(function* (
    this: TurnControl,
    turnId: string,
    draining: NonNullable<TurnControl["draining"]>,
  ) {
    const ended = yield* fromPromise(() => draining.promise).pipe(Effect.timeoutOption(this.options.interruptGraceMs));
    if (Option.isSome(ended) || this.draining !== draining) {
      this.endDrain(draining);
      this.log(`turn ${turnId} stopped; claude ended it`);
      this.next();
      return stopped();
    }
    // It did not answer: end its whole tree. The next message starts the head again (--resume). What waits goes only
    // once the process is gone (onExit), never to the process being ended.
    this.headEnding(draining.head);
    const result = yield* fromPromise(() => draining.head.terminate(1_500)).pipe(Effect.uninterruptible);
    this.endDrain(draining);
    draining.resolve();
    this.log(`turn ${turnId} stopped; claude did not end it in time, so its tree was ended: ${result.killed.join(",")} forced=${result.forced}`);
    this.next();
    return { stopped: true as const, killed: result.killed, forced: result.forced };
  });

  /** A stopped turn has drained (claude ended it, or its process is gone): the turn that waited is sent now. */
  drained(head: AgentHead) {
    const draining = this.draining;
    if (draining?.head !== head) return;
    this.draining = null;
    draining.resolve();
  }

  async await(turnId: string, signal: AbortSignal): Promise<ResultOf<"turn.await">> {
    const done = this.members.map(bot => bot.finished.get(turnId)).find(Boolean);
    if (done) return { status: done };
    const turn = this.turn?.id === turnId ? this.turn : this.deferred?.id === turnId ? this.deferred : this.queue.find((candidate) => candidate.id === turnId)
      ?? (this.claimHold?.turn.id === turnId ? this.claimHold.turn : undefined);
    if (!turn) {
      const peer = this.peers.find(bot => bot.ctx.ownsTurn(turnId));
      if (peer) return peer.await(turnId, signal);
      throw new ContractError("not_found", "No such turn.");
    }
    if (signal.aborted) throw new ContractError("cancelled", "Stopped waiting.");
    try {
      return { status: await runPromise(fromPromise(() => turn.done), { signal }) };
    } catch (error) {
      if (signal.aborted) throw new ContractError("cancelled", "Stopped waiting.");
      throw error;
    }
  }
}
