// A scripted botlingd for remote v1's gateway tests (the real one is in remote-daemon.test.ts): bots, waiting items and
// chats held in memory; actions recorded; outcomes given at once, or held back to test `pending` receipts; an outbox
// as stored at start (`restored`) for the restart cases; reads that can be made to wait; chart snapshots by bot, line and id.
import type { BotView, MessageView, WaitingView, ResultOf } from "../src/contract";
import { actionPrint, type RemoteAction } from "../src/remote/action";
import type { ActLimits, AllowCommand, DaemonChat, DaemonFinal, DaemonWorker, DaemonOutcome, DaemonPort, OutboxRecord } from "../src/remote/gateway";
import type { PinAction, PinOutcome } from "../src/remote/widgets";

export function fakeBot(id: string, name: string, over: Partial<BotView> = {}): BotView {
  return {
    id, name, role: "bot", avatar: "🤖", folder: `/work/${name}`, phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0,
    problem: null, heads: ["claude"], job: null, subagentRows: [], ...over,
  } as BotView;
}

export function line(id: string, text: string, over: Partial<MessageView> = {}): MessageView {
  return { id, role: "bot", text, time: "2026-12-14T00:00:00.000Z", state: "done", ...over } as MessageView;
}

/** The key of a stored chart snapshot in `FakeDaemon.renders`. */
export const renderKey = (botId: string, messageId: string, renderId: string): string => `${botId}/${messageId}/${renderId}`;

/** A promise with its resolve outside. */
export function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

export class FakeDaemon implements DaemonPort {
  bots_: BotView[] = [];
  waiting_: WaitingView = { items: [], doing: {} };
  chats = new Map<string, MessageView[]>();
  actions: Array<{ op: string; botId: string; args: unknown }> = [];
  /** Hold outcomes back (the action is `pending` until `deliver`). */
  hold = false;
  live: "live" | "connecting" | "offline" = "live";
  /** Reads wait for this before answering (a slow botlingd). */
  readGate: Promise<void> | null = null;
  /** Reads waiting at `readGate` now (tests wait on it instead of a fixed delay). */
  gatedReads = 0;
  /** The outbox as stored when the agent started. */
  stored: OutboxRecord[] = [];
  /** Slots the gateway released. */
  released: string[] = [];
  /** Throw from `act` before the outbox holds the action (its write failed). */
  failWrite = false;
  /** Bots the gateway asked to follow (for change notices), in order. */
  followed: string[] = [];
  /** The desktop's pinned bots and settled face colours (settings.json), as `look` reads them. */
  look_: { pinned: string[]; idle?: string[]; colors: Record<string, { avatar: string; color: string }> } = { pinned: [], colors: {} };
  /** Workers' last steps by `<botId>/<workerId>` (`lastStep`); a missing one has none. */
  steps_ = new Map<string, string>();
  /** Reads of waiting questions' lines (`lines`), and of workers' last steps (`lastStep`), in order. */
  peeks: string[] = [];
  stepReads: string[] = [];
  private slot = 0;
  private readonly outcomeListeners = new Set<(slot: string, outcome: DaemonFinal, movedFrom: string | null, print: string | null, createdAt: number | null) => void>();
  private readonly changeListeners = new Set<(bots: string[] | null) => void>();
  private readonly held: string[] = [];

  state() { return this.live; }
  private async atGate(): Promise<void> {
    if (!this.readGate) return;
    this.gatedReads++;
    try { await this.readGate; } finally { this.gatedReads--; }
  }
  async bots() { await this.atGate(); return this.bots_; }
  async waiting() { return this.waiting_; }
  /** The turn under way per bot (`chat`'s `running`). */
  running_ = new Map<string, DaemonChat["running"]>();
  async chat(botId: string): Promise<DaemonChat> { await this.atGate(); return { messages: this.chats.get(botId) ?? [], running: this.running_.get(botId) ?? null, live: [], board: this.boards.get(botId) }; }
  /** Chats read ahead (`peek`), in order; it follows nothing, unlike a port's `chat`. */
  peeked: string[] = [];
  async peek(botId: string): Promise<DaemonChat> { this.peeked.push(botId); return this.chat(botId); }
  /** botling.board's plugin data by bot, and the component library (name → template). */
  boards = new Map<string, unknown>();
  templates = new Map<string, string>();
  component(name: string): string | null { return this.templates.get(name) ?? null; }
  sizes = new Map<string, string[]>();
  componentSizes(name: string): string[] { return this.sizes.get(name) ?? []; }
  /** Pin actions asked of the plugin, what it answers (by action type), and a wait before it does. */
  pins: Array<{ botId: string; action: PinAction }> = [];
  pinAnswer: (action: PinAction) => PinOutcome = (action) => ({ ok: true, result: action.type === "pinShown" ? { ran: action.ids.length } : { accepted: true } });
  pinGate: Promise<void> | null = null;
  async pinAction(botId: string, action: PinAction, limits: ActLimits): Promise<PinOutcome> {
    if (!limits.allowed()) return { ok: false, code: "revoked" };
    this.pins.push({ botId, action });
    if (this.pinGate) await this.pinGate;
    return this.pinAnswer(action);
  }
  /** The computer's commands behind "Allow and run" (allow.ts): those sent, what it answers, and a wait before it does. */
  owns: AllowCommand[] = [];
  ownAnswer: (command: AllowCommand) => PinOutcome = () => ({ ok: true, result: { accepted: true } });
  ownGate: Promise<void> | null = null;
  /** Runs as a command is about to be sent, before the last check that it may be. */
  ownSending: (command: AllowCommand) => void = () => {};
  async ownCommand(command: AllowCommand, limits: ActLimits): Promise<PinOutcome> {
    this.ownSending(command);
    if (!limits.allowed()) return { ok: false, code: "revoked" };
    this.owns.push(command);
    if (this.ownGate) await this.ownGate;
    return this.ownAnswer(command);
  }
  /** Workers' views by `<botId>/<workerId>` (`worker`), and those asked for. */
  workers_ = new Map<string, DaemonWorker>();
  workerReads: string[] = [];
  async worker(botId: string, workerId: string): Promise<DaemonWorker | null> {
    this.workerReads.push(`${botId}/${workerId}`);
    await this.atGate();
    return this.workers_.get(`${botId}/${workerId}`) ?? null;
  }
  /** Searches asked for, and what botlingd answers one; `canSearch` false: an older botlingd. */
  searchReads: Array<{ botIds: string[]; query: string; key: string }> = [];
  canSearch = true;
  found: ResultOf<"chat.search"> = { hits: [], more: false };
  searches(): boolean { return this.canSearch; }
  async search(botIds: string[], query: string, _limit: number, key: string): Promise<ResultOf<"chat.search"> | null> {
    if (!this.canSearch) return null;
    this.searchReads.push({ botIds, query, key });
    await this.atGate();
    return this.found;
  }
  /** Pages of older lines asked for (`botId/before`), and how many lines botlingd puts in one. */
  olderReads: string[] = [];
  olderPage = 100;
  async older(botId: string, before: string): Promise<{ messages: MessageView[]; more: boolean } | null> {
    this.olderReads.push(`${botId}/${before}`);
    await this.atGate();
    const all = this.chats.get(botId) ?? [];
    const at = all.findIndex((message) => message.id === before);
    if (at < 0) return null;
    const from = Math.max(0, at - this.olderPage);
    return { messages: all.slice(from, at), more: from > 0 };
  }
  /** Stored chart snapshots (html_render), by `renderKey(bot, line, id)`; what was asked for, in order. */
  renders = new Map<string, string>();
  renderReads: string[] = [];
  /** Render reads wait for this before answering; `gatedRenders` counts those waiting now. */
  renderGate: Promise<void> | null = null;
  gatedRenders = 0;
  async htmlRender(botId: string, messageId: string, renderId: string): Promise<string | null> {
    const key = renderKey(botId, messageId, renderId);
    this.renderReads.push(key);
    if (this.renderGate) {
      this.gatedRenders++;
      try { await this.renderGate; } finally { this.gatedRenders--; }
    }
    return this.renders.get(key) ?? null;
  }
  follow(botId: string): void { this.followed.push(botId); }
  /** Bots marked read, in order; `failMarks` makes botlingd refuse. */
  marked: string[] = [];
  failMarks = false;
  async markRead(botId: string): Promise<void> {
    if (this.failMarks) throw new Error("botlingd is not connected");
    this.marked.push(botId);
    this.bots_ = this.bots_.map((bot) => (bot.id === botId ? { ...bot, unread: 0 } : bot));
  }
  async look() { return this.look_; }
  async lines(botId: string): Promise<MessageView[]> {
    this.peeks.push(botId);
    return [...(this.chats.get(botId) ?? [])];
  }
  /** Reads of chats for approval cards (`cardLines`), in order. */
  cardReads: string[] = [];
  async cardLines(botId: string): Promise<MessageView[]> {
    this.cardReads.push(botId);
    return [...(this.chats.get(botId) ?? [])];
  }
  /** Reads of last lines (`lastSaid`), in order. */
  saidReads: string[] = [];
  async lastSaid(botId: string): Promise<string | null> {
    this.saidReads.push(botId);
    return (this.chats.get(botId) ?? []).filter((message) => message.role === "user" || message.role === "bot").at(-1)?.text ?? null;
  }
  async lastStep(botId: string, workerId: string): Promise<string | null> {
    this.stepReads.push(`${botId}/${workerId}`);
    return this.steps_.get(`${botId}/${workerId}`) ?? null;
  }

  /** Slots the gateway gave up, and what the last action was asked to keep to. */
  abandoned: string[] = [];
  limits: ActLimits | undefined;
  abandon(slot: string): void { this.abandoned.push(slot); }

  act(action: RemoteAction, stored: (slot: string) => void, limits?: ActLimits): Promise<DaemonOutcome> {
    this.limits = limits;
    if (this.failWrite) return Promise.reject(new Error("outbox write failed"));
    const { op, botId, ...args } = action;
    this.actions.push({ op, botId, args });
    const slot = `slot-${++this.slot}`;
    stored(slot);
    if (this.hold) { this.held.push(slot); return Promise.resolve({ state: "pending", slot }); }
    this.apply(action, slot);
    return Promise.resolve({ state: "done", ...(op === "chat.send" ? { replyId: `reply-${slot}` } : {}) });
  }

  private apply(action: RemoteAction, slot: string): void {
    if (action.op === "chat.send") { this.chats.set(action.botId, [...(this.chats.get(action.botId) ?? []), line(`u-${slot}`, action.text, { role: "user" })]); return; }
    if (action.op === "turn.stop") { this.running_.delete(action.botId); return; }
    const found = this.chats.get(action.botId)?.find((message) => message.id === action.messageId);
    if (!found) return;
    if (action.op === "chat.choose") found.chosen = action.index;
    else if ("text" in action) found.answer = action.text;
    else found.picks = action.picks.map((options, i) => ({ options, other: action.others?.[i] ?? null, skipped: false }));
  }

  /** Slots the outbox holds now (`holds`). */
  holding = new Set<string>();

  restored(): OutboxRecord[] { return this.stored; }
  release(slot: string): void { this.released.push(slot); }
  holds(slot: string): boolean { return this.holding.has(slot); }

  /** botlingd answers the held actions (done). */
  deliver(): void {
    for (const slot of this.held.splice(0)) for (const listener of this.outcomeListeners) listener(slot, { state: "done" }, null, null, Date.now());
  }

  /** An outcome for any slot (also one moved from another), with its command's print and when the outbox wrote it. */
  outcome(slot: string, outcome: DaemonFinal, movedFrom: string | null = null, print: string | null = null, createdAt: number | null = Date.now()): void {
    for (const listener of this.outcomeListeners) listener(slot, outcome, movedFrom, print, createdAt);
  }

  changed(bots: string[] | null): void { for (const listener of this.changeListeners) listener(bots); }

  onOutcome(listener: (slot: string, outcome: DaemonFinal, movedFrom: string | null, print: string | null, createdAt: number | null) => void) { this.outcomeListeners.add(listener); return () => this.outcomeListeners.delete(listener); }
  onChange(listener: (bots: string[] | null) => void) { this.changeListeners.add(listener); return () => this.changeListeners.delete(listener); }
}

/**
 * An outbox record as `DaemonLink.restored` gives it, written now (after the journal entries a test began before it),
 * or at `createdAt` (an item older than those entries).
 */
let order = 0;
export function record(slot: string, action: RemoteAction, outcome: DaemonFinal | null = null, movedFrom: string | null = null, createdAt?: number): OutboxRecord {
  order++;
  return { slot, movedFrom, print: actionPrint(action), outcome, createdAt: createdAt ?? Date.now() + order, n: order };
}
