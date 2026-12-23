// Remote v1 (docs/remote-v1.md): what a paired device may do on this host, and nothing else. A fixed whitelist of
// operations (`REMOTE_OPS`), each answered from narrow copies of the contract views; this is not botlingd's session
// dispatch and never forwards a device's frame as a `cmd` or `req`. Every call re-reads the device record (revoked or
// expired: refused), checks the bot against the device's scope, and an action checks both again right before it goes
// to botlingd. `turn.stop` stops one named reply of a bot in scope, only while it is the one running. `upload.*` takes
// pictures for one `chat.send` (uploads.ts). `approval.answer` picks one button of a tool approval card the device was
// shown whole (approval.ts); `chat.choose` and `chat.answer` still refuse approvals. Not here at all: component, plugin
// and install approvals, reading files, settings, plugins, bots, shell, anything of the machine.
import type { BotView, ChoiceView, MessageView, UploadRef, WaitingView } from "../contract";
import { actionPrint, type RemoteAction } from "./action";
import { approvalCard, approvalOpen } from "./approval";
import { inScope, type DeviceRecord, type DeviceStore } from "./devices";
import { markRead } from "./mark-read";
import { remoteRenders, renderGet } from "./render";
import type { Journal, JournalEntry } from "./journal";
import type { Upload, Uploads } from "./uploads";
import { known, LiveLines } from "./live";
import {
  FEATURES, FEATURES_UPLOADS, fitsOneFrame, MAX_LINE_CHARS, OpArgs, REMOTE_OPS, type ActionReceipt, type HostInfo, type RemoteBot, type RemoteBotList, type RemoteChat, type RemoteChoice,
  type RemoteError, type RemoteLine, type RemoteOp, type RemoteQuestion, type RemoteWaiting,
} from "./wire";

/** What an action came to at botlingd: applied (with the reply line's id for a message), refused, or not known yet. */
export type DaemonOutcome =
  | { state: "done"; replyId?: string }
  | { state: "failed"; error: RemoteError }
  | { state: "pending"; slot: string };

/** The chat as botlingd's `chat.open` gives it (the fields this gateway reads). */
export interface DaemonChat {
  messages: MessageView[];
  running: { turnId: string; messageId: string } | null;
  live: Array<{ title: string }>;
  history?: { hasMore: boolean };
}

/** A final outcome (applied or not done). */
export type DaemonFinal = Exclude<DaemonOutcome, { state: "pending" }>;

/** An action the outbox held when the agent started (read before botlingd is reached). */
export interface OutboxRecord {
  slot: string;
  /** The slot it had before botlingd moved it to a newer epoch (a slot conflict), if it moved. */
  movedFrom: string | null;
  /** `actionPrint` of its command; null for a command this agent does not send. */
  print: string | null;
  /** The outcome the outbox kept, if it has one. */
  outcome: DaemonFinal | null;
  /** When it was written, and its number in its queue (the order actions with the same print went out in). */
  createdAt: number;
  n: number;
}

/** What an action that must not go out late asks of the port. */
export interface ActLimits {
  /** Given up this long after the outbox holds it, when botlingd has not answered. */
  lifeMs: number;
  /** Asked again right before it goes into the outbox. */
  allowed(): boolean;
}

/** An approval botlingd has not answered this soon is given up. */
export const APPROVAL_LIFE_MS = 5_000;
/** Bots whose approval cards one bot list reads at most. */
const APPROVAL_READS = 12;
const ASK_CHARS = 200;

/** The gateway's only way to botlingd (daemon-port.ts over the local socket; a fake in unit tests). */
export interface DaemonPort {
  state(): "live" | "connecting" | "offline";
  bots(): Promise<BotView[]>;
  waiting(): Promise<WaitingView>;
  chat(botId: string): Promise<DaemonChat>;
  /** A chart's stored HTML (botlingd's `chat.htmlRender`, by the line that names it), or null when botlingd has none. */
  htmlRender(botId: string, messageId: string, renderId: string): Promise<string | null>;
  /**
   * Puts one action in botlingd's durable outbox and waits a while for its outcome. `stored` is called with its slot as
   * soon as the outbox holds it, before botlingd can answer; a `failed` outcome without `stored` means nothing went out.
   */
  act(action: RemoteAction, stored: (slot: string) => void, limits?: ActLimits): Promise<DaemonOutcome>;
  /** Gives up an item of the outbox: it is never sent again (an approval must not run long after it was given). */
  abandon(slot: string): void;
  /** The outbox as it was when the agent started (for `RemoteGateway.reconcile`). */
  restored(): OutboxRecord[];
  /** The journal has a slot's outcome: the outbox may drop it. */
  release(slot: string): void;
  /** Whether the outbox holds this slot now. */
  holds(slot: string): boolean;
  /**
   * Called with a slot's final outcome once botlingd gives it: the slot it moved from (only the last move is known), the
   * print of its command and when the outbox first wrote it (kept across moves).
   */
  onOutcome(listener: (slot: string, outcome: DaemonFinal, movedFrom: string | null, print: string | null, createdAt: number | null) => void): () => void;
  /** Called when something may have changed: bot ids, or null for the bot list. */
  onChange(listener: (bots: string[] | null, liveOnly?: boolean) => void): () => void;
  /** Called when a followed bot's running text grew (absent: this port sends no running text). */
  onLive?(listener: (botId: string) => void): () => void;
  /** That bot's running segment now (the turn's text since its last step). */
  liveText?(botId: string): { turnId: string; seg: number; text: string } | null;
  /** Whether botlingd takes `uploads` now; null while it is not connected (absent: never). */
  uploads?(): boolean | null;
  /** Keeps change notices coming for a bot (bounded: the newest few followed). Only for a bot a device was checked for. */
  follow(botId: string): void;
  /** The desktop's left column look (settings.json, read only): pinned bot ids, and each bot's settled face colour. */
  look(): Promise<DaemonLook>;
  /** The same read for a bot's approval cards (`readApprovals`), followed by none. */
  cardLines(botId: string): Promise<MessageView[]>;
  /** Takes a bot's unread count to 0 (botlingd's `chat.read`). Only for a bot a device was checked for. */
  markRead(botId: string): Promise<void>;
  /** The lines of a bot's chat that botlingd holds now, its recent ones (read only; follows nothing). */
  lines(botId: string): Promise<MessageView[]>;
  /** A worker's last step's title (read only); null: none yet. */
  lastStep(botId: string, workerId: string): Promise<string | null>;
  /** The newest line a person or the bot said in a bot's chat (read only; follows nothing); null: none. */
  lastSaid(botId: string): Promise<string | null>;
}

export interface DaemonLook {
  pinned: string[]; colors: Record<string, { avatar: string; color: string }>;
  /** The Idle group (settings.json `idleBots`), in the order sent there; absent: this app has none. */
  idle?: string[];
}

/** Bots whose chat one bot list reads at most for their waiting questions (the rest on a later list). */
const QUESTION_READS = 12;
/** A question asked longer ago than this is an earlier one (the page's rule, web-remote/src/app.ts `isEarlier`). */
const EARLIER_MS = 7 * 24 * 60 * 60_000;
/** A chat read for "the user wrote after" is not read again sooner than this (ms): a working bot's chat always has something newer. */
const WROTE_TTL_MS = 10_000;
/** Running workers whose last step one bot list reads at most (newest first). */
const STEP_READS = 12;
/** A worker's last step read is used again for this long (ms): bot lists come up to once a second per device. */
const STEP_TTL_MS = 10_000;
/** Longest question, option label and option detail a bot list carries. */
const QUESTION_CHARS = 400;
const LABEL_CHARS = 200;
const STEP_CHARS = 200;
/** Idle bots whose last sentence one bot list reads at most (newest first; the rest on a later list), kept until said again. */
const LAST_READS = 12;
const LAST_KEPT = 500;
const LAST_CHARS = 80;
/** A bot a chunk was checked for is not read from botlingd again for this long (the device is checked every time). */
const CHUNK_SCOPE_MS = 10_000;
/**
 * A bot's chat as last read for approval cards: the chat time it was read at, when, the read's turn, how many open cards
 * that never expire still count (the app's own count of a bot's approvals leaves them out) and what the row says.
 */
type Cards = { seen: string; at: number; turn: number; lasting: number; ask?: NonNullable<RemoteBot["ask"]> };
/** What a waiting question's line adds to it: the question and its options, or that it is answered on the computer. */
type Asked = { question: string; choices?: RemoteChoice[]; questions?: RemoteQuestion[]; answerable: boolean };

export type CallResult = { ok: true; result: unknown } | { ok: false; error: RemoteError };

const fail = (code: RemoteError["code"], message: string): CallResult => ({ ok: false, error: { code, message } });

export interface GatewayOptions {
  hostId: string;
  hostName: string;
  devices: Pick<DeviceStore, "current">;
  journal: Journal;
  daemon: DaemonPort;
  /** Where uploaded pictures go (absent: none are taken). */
  uploads?: Uploads;
  log?: (text: string) => void;
  /** Test hook: runs right before an action goes to botlingd (after every check but the last device check). */
  beforeDispatch?: () => void | Promise<void>;
  /** The clock (ms; default `Date.now`), for the last steps' reuse. */
  now?: () => number;
}

export class RemoteGateway {
  private rev = 0;
  private readonly inflight = new Map<string, Promise<CallResult>>();
  private readonly lineLocks = new Map<string, string>();
  private readonly changeListeners = new Set<(rev: number, bots: string[] | null, liveOnly: boolean) => void>();
  private readonly liveLines: LiveLines;
  /** Waiting questions' lines read so far, by bot and line (null: not among the lines botlingd holds); only open ones kept. */
  private readonly asked = new Map<string, Asked | null>();
  /**
   * Per bot with waiting questions, from its chat as last read: when the user last wrote (null: not among the lines
   * held), the chat time it was read at (`lastActivity`: anything newer reads it again, `WROTE_TTL_MS` apart), when it
   * was read and the read's turn.
   */
  private readonly wrote = new Map<string, { seen: string; userAt: number | null; at: number; turn: number }>();
  private chatReads = 0;
  /** The look last read: one failed read must not move the list back to the older grouping (and drop pins, colours). */
  private look: DaemonLook | null = null;
  /** Running workers' last steps read so far, by `<botId>/<workerId>`, with when; only running ones kept. */
  private readonly steps = new Map<string, { at: number; step: string | null }>();
  /** Bots read for approval cards, by bot (`readApprovals`). */
  private readonly cards = new Map<string, Cards>();
  private cardReads = 0;
  /** Idle bots' last sentences, by bot, with the chat time they were read at. */
  private readonly said = new Map<string, { at: string; text: string | null }>();
  /** Bots read for a chunk's scope check, by device and bot. */
  private readonly chunkBots = new Map<string, { at: number; bot: BotView }>();
  /** Whether botlingd took uploads when last attached (what `ready` says while it is away). */
  private tookUploads = false;

  constructor(private readonly options: GatewayOptions) {
    this.liveLines = new LiveLines(options.daemon);
    options.daemon.onChange((bots, liveOnly) => {
      this.rev++;
      for (const listener of this.changeListeners) listener(this.rev, bots, liveOnly === true);
    });
    options.daemon.onOutcome((slot, outcome, movedFrom, print, createdAt) => {
      let entries = [...options.journal.pendingBySlot(slot), ...(movedFrom ? options.journal.pendingBySlot(movedFrom) : [])];
      // Moved more than once since the journal last named its slot: the oldest pending entry with the same print whose
      // slot the outbox no longer holds (its slot was moved away), and that began before the item was written, is the one.
      if (!entries.length && movedFrom && print && createdAt !== null) {
        const moved = options.journal.pending().find((entry) => entry.print === print && entry.slot && !options.daemon.holds(entry.slot) && createdAt >= entry.at);
        if (moved) entries = [moved];
      }
      for (const entry of entries) {
        if (entry.slot !== slot) options.journal.update(entry.k, { slot });
        options.journal.settle(entry.k, outcome);
      }
      // Only once the journal holds the outcome may the outbox forget it; an unclaimed one is left for the next start.
      if (entries.length) options.daemon.release(slot);
    });
    this.reconcile();
  }

  /**
   * Ties every pending journal entry to the outbox again (run once, before botlingd is reached, so no outcome can come in
   * meanwhile). Every slot any journal entry names is taken already, settled or not (an item the outbox still holds for
   * a settled entry is never given to another). Then, per pending entry:
   * - its slot, or an item moved from its slot, is in the outbox: that item (an outcome kept there is applied);
   * - it has a slot the outbox lost track of: an item moved more than once (`movedFrom` set) with its print, oldest first;
   * - it never got a slot (the agent stopped between its two writes): the oldest unclaimed item with its print that has
   *   no outcome and never moved (nothing could have answered it while the agent was down);
   * - none: without a slot it never reached the outbox (failed, nothing went out), unless an older unclaimed waiting item
   *   has its print (the clock went back?): then, as with a slot, an orphan (pending, unknown).
   * A print match only takes an item written after the entry began (`begin` comes before the outbox write; `createdAt`
   * stays across moves), so an item left from an action the journal has since dropped is never taken for a new one.
   * Nothing is marked done here unless the outbox itself kept that slot's outcome. Last, every item the outbox kept an
   * outcome for whose entry is settled already is released (the journal has its receipt), so it cannot outlive that entry.
   */
  private reconcile(): void {
    const { journal, daemon } = this.options;
    const records = [...daemon.restored()].sort((a, b) => a.createdAt - b.createdAt || a.n - b.n);
    const bySlot = new Map(records.map((record) => [record.slot, record]));
    const byMoved = new Map(records.filter((record) => record.movedFrom).map((record) => [record.movedFrom!, record]));
    // Taken: every slot an entry names, and an item moved from one of them.
    const claimed = new Set<string>(journal.slots());
    for (const record of records) if (record.movedFrom !== null && claimed.has(record.movedFrom)) claimed.add(record.slot);
    const released = new Set<string>();
    const apply = (entry: JournalEntry, record: OutboxRecord): void => {
      claimed.add(record.slot);
      if (entry.slot !== record.slot) journal.update(entry.k, { slot: record.slot });
      if (record.outcome && journal.settle(entry.k, record.outcome)) { released.add(record.slot); daemon.release(record.slot); }
      // An approval still waiting from before the restart is not sent now.
      else if (!record.outcome && entry.op === "approval.answer") daemon.abandon(record.slot);
    };
    const rest: JournalEntry[] = [];
    for (const entry of journal.pending()) {
      const record = entry.slot ? bySlot.get(entry.slot) ?? byMoved.get(entry.slot) : undefined;
      if (record) apply(entry, record);
      else rest.push(entry);
    }
    for (const entry of rest) {
      const fits = (candidate: OutboxRecord): boolean => !claimed.has(candidate.slot) && candidate.print === entry.print && candidate.createdAt >= entry.at;
      const record = !entry.print ? undefined
        : entry.slot ? records.find((candidate) => fits(candidate) && candidate.movedFrom !== null)
          : records.find((candidate) => fits(candidate) && candidate.movedFrom === null && candidate.outcome === null);
      if (record) apply(entry, record);
      else if (!entry.slot && entry.print
        && records.some((candidate) => !claimed.has(candidate.slot) && candidate.print === entry.print && candidate.movedFrom === null && candidate.outcome === null)) {
        // An unclaimed waiting item with its print, only written "before" the entry began: the clock went back, or it is
        // left from an action the journal dropped. Which one is not known, so never "not sent" (its words would go back
        // to the draft and be sent twice): unknown (pending), and the line is not held.
        if (!entry.orphan) {
          journal.update(entry.k, { orphan: true });
          this.options.log?.(`remote: ${entry.k.split(":")[0]} action ${entry.op} has no slot and only an older outbox item matches it; its outcome is unknown`);
        }
      } else if (!entry.slot) journal.settle(entry.k, { state: "failed", error: { code: "unavailable", message: "Not sent: the host agent stopped before it was stored." } });
      else if (!entry.orphan) {
        journal.update(entry.k, { orphan: true });
        this.options.log?.(`remote: ${entry.k.split(":")[0]} action ${entry.op} on slot ${entry.slot} is no longer in the outbox; its outcome is unknown`);
      }
    }
    const settled = new Set(journal.settledSlots());
    for (const record of records) {
      if (released.has(record.slot) || !record.outcome) continue;
      if (settled.has(record.slot) || (record.movedFrom !== null && settled.has(record.movedFrom))) daemon.release(record.slot);
    }
  }

  onChange(listener: (rev: number, bots: string[] | null, liveOnly: boolean) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** What the agent says it can do in `ready`: pictures only while botlingd takes them. */
  features(): number {
    const now = this.options.uploads ? this.options.daemon.uploads?.() ?? null : false;
    if (now !== null) this.tookUploads = now;
    return this.tookUploads ? FEATURES_UPLOADS : FEATURES;
  }

  onLive(listener: (botId: string) => void): () => void {
    return this.options.daemon.onLive?.(listener) ?? (() => undefined);
  }

  /** A device shows this chat: its stream is followed, so its running text comes (only if it may see the bot). */
  async watch(deviceId: string, botId: string): Promise<void> {
    const device = this.options.devices.current(deviceId);
    if (device) await this.followVisible(device, botId);
  }

  /** The running reply's whole text for a bot (null: no turn, or not known yet). The caller checks the device. */
  liveLine(botId: string): Promise<{ messageId: string; text: string } | null> {
    return this.liveLines.line(botId);
  }

  /** Whether this device may see this bot id now (for change notices). */
  async sees(deviceId: string, botId: string): Promise<boolean> {
    const device = this.options.devices.current(deviceId);
    if (!device) return false;
    return (await this.visibleBots(device)).some((bot) => bot.id === botId);
  }

  async call(deviceId: string, op: string, args: unknown): Promise<CallResult> {
    const device = this.options.devices.current(deviceId);
    if (!device) return fail("revoked", "This device is no longer paired with this host.");
    if (!(REMOTE_OPS as readonly string[]).includes(op)) return fail("forbidden", `${op.slice(0, 40)} is not available remotely.`);
    const parsed = OpArgs[op as RemoteOp].safeParse(args ?? {});
    if (!parsed.success) return fail("bad_request", `Bad arguments for ${op}.`);
    try {
      return await this.dispatch(device, op as RemoteOp, parsed.data as never);
    } catch (error) {
      this.options.log?.(`remote: ${op} failed: ${error instanceof Error ? error.message : String(error)}`);
      return fail("unavailable", "The Botling server did not answer.");
    }
  }

  private async dispatch(device: DeviceRecord, op: RemoteOp, args: Record<string, unknown>): Promise<CallResult> {
    switch (op) {
      case "host.info": {
        const info: HostInfo = { hostId: this.options.hostId, hostName: this.options.hostName, daemon: this.options.daemon.state(), rev: this.rev };
        return { ok: true, result: info };
      }
      case "bots.list": return { ok: true, result: await this.botsList(device, args.have as string[] | undefined) };
      case "chat.read": return this.chatRead(device, args.botId as string, (args.limit as number | undefined) ?? 40, args.have as string[] | undefined);
      case "render.get": return renderGet({
        daemon: this.options.daemon,
        sees: async (botId) => (await this.visibleBots(device)).some((bot) => bot.id === botId),
        paired: () => this.options.devices.current(device.id) !== null,
      }, args.botId as string, args.id as string);
      case "chat.markRead": return markRead({
        daemon: this.options.daemon,
        sees: async (botId) => (await this.visibleBots(device)).some((bot) => bot.id === botId),
        paired: () => this.options.devices.current(device.id) !== null,
      }, args.botId as string);
      case "receipt": {
        const key = args.key as string;
        const k = `${device.id}:${key}`;
        // Still being worked on (its checks may be awaiting botlingd, before anything is written): pending, never unknown.
        if (this.inflight.has(k)) return { ok: true, result: { key, state: "pending" } satisfies ActionReceipt };
        return { ok: true, result: this.options.journal.receipt(k, key) };
      }
      case "chat.send": case "chat.choose": case "chat.answer": case "approval.answer": case "turn.stop": return this.action(device, op, args);
      case "upload.begin": case "upload.chunk": return this.upload(device, op, args);
    }
  }

  /** Follows a bot for change notices if this device may see it now (a failed check follows nothing). */
  private async followVisible(device: DeviceRecord, botId: string): Promise<void> {
    try {
      if ((await this.visibleBots(device)).some((bot) => bot.id === botId) && this.options.devices.current(device.id)) this.options.daemon.follow(botId);
    } catch (error) {
      this.options.log?.(`remote: following ${botId.slice(0, 80)} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async visibleBots(device: DeviceRecord): Promise<BotView[]> {
    return (await this.options.daemon.bots()).filter((bot) => !bot.ephemeral && inScope(device, bot));
  }

  private async botsList(device: DeviceRecord, have?: string[]): Promise<RemoteBotList> {
    const { daemon } = this.options;
    const [bots, waiting, look] = await Promise.all([
      this.visibleBots(device), daemon.waiting().catch(() => ({ items: [], doing: {} }) as WaitingView), daemon.look().then((read) => this.look = read, () => this.look),
    ]);
    const ids = new Set(bots.map((bot) => bot.id));
    const items = waiting.items.filter((item) => ids.has(item.botId)).slice(0, 100);
    const [asked, steps, approvals] = await Promise.all([this.readAsked(waiting, items, bots), this.readSteps(bots), this.readApprovals(bots)]);
    // A bot with only earlier questions is shown as an ordinary one, so it has its last sentence too.
    const now = (this.options.now ?? Date.now)();
    const asking = new Set(waiting.items.filter((item) => !this.repliedTo(item) && !(item.at && now - Date.parse(item.at) > EARLIER_MS)).map((item) => item.botId));
    const said = await this.readSaid(bots, asking);
    const list = fitBotList({
      hostId: this.options.hostId, rev: this.rev,
      bots: bots.map((bot) => {
        const view = remoteBot(bot, waiting.doing[bot.id] ?? null, look, steps);
        const last = said.get(bot.id);
        const cards = approvals.get(bot.id);
        return { ...view, approvals: view.approvals + (cards?.lasting ?? 0), ...(last ? { last } : {}), ...(cards?.ask ? { ask: cards.ask } : {}) };
      }),
      waiting: items.map((item): RemoteWaiting => {
        const base = { botId: item.botId, messageId: item.messageId, text: item.text.slice(0, 400), at: item.at ?? null, ...(this.repliedTo(item) ? { replied: true as const } : {}) };
        const line = item.messageId === null ? undefined : asked.get(askedKey(item.botId, item.messageId));
        if (!line) return { ...base, answerable: item.messageId !== null };
        if (!line.answerable) return { ...base, answerable: false };
        // Copies: the fitting below changes what it sends, never the kept lines.
        return {
          ...base, answerable: true, question: line.question,
          ...(line.choices ? { choices: line.choices.map((choice) => ({ ...choice })) } : {}),
          ...(line.questions ? { questions: line.questions.map((question) => ({ question: question.question, options: question.options.map((option) => ({ ...option })) })) } : {}),
        };
      }),
    });
    // What the page already holds goes as its hash alone (the list is fitted whole first: the page's copy is whole).
    return have ? { ...list, bots: known(list.bots, have) as RemoteBot[], waiting: known(list.waiting, have) as RemoteWaiting[] } : list;
  }

  /**
   * The open approval cards per bot: the oldest a device may answer (and how many), and how many never expire (auto
   * mode's blocked call: the app's `approvals` count leaves those out). One of those is counted as a question is: not
   * once the user wrote in that chat after it, or after 7 days. No chat is followed. Read, at most `APPROVAL_READS` of
   * each kind a list: a bot with approvals waiting, every list; else one whose chat has something newer than the last
   * read (at most once per `WROTE_TTL_MS` while it works) or had a card open, so an answered one is gone from the next
   * list. A chat quiet for 7 days holds no card that counts and is not read. A failed read is none.
   */
  private async readApprovals(bots: BotView[]): Promise<Map<string, Cards>> {
    const now = (this.options.now ?? Date.now)();
    const recent = bots.filter((bot) => bot.approvals > 0 || (!!bot.lastActivity && now - Date.parse(bot.lastActivity) <= EARLIER_MS));
    const ids = new Set(recent.map((bot) => bot.id));
    for (const id of [...this.cards.keys()]) if (!ids.has(id)) this.cards.delete(id);
    const open = (bot: BotView) => { const read = this.cards.get(bot.id); return !!read && (read.lasting > 0 || !!read.ask); };
    const live = recent.filter((bot) => bot.approvals > 0);
    for (const bot of live.slice(APPROVAL_READS)) this.cards.delete(bot.id);
    const others = recent.filter((bot) => {
      if (bot.approvals > 0) return false;
      const read = this.cards.get(bot.id);
      return !read || open(bot) || (read.seen !== bot.lastActivity && (!bot.working || now - read.at >= WROTE_TTL_MS));
    }).sort((a, b) => Number(open(b)) - Number(open(a)) || (this.cards.get(a.id)?.turn ?? 0) - (this.cards.get(b.id)?.turn ?? 0)
      || (b.lastActivity ?? "").localeCompare(a.lastActivity ?? ""));
    await Promise.all([...live.slice(0, APPROVAL_READS), ...others.slice(0, APPROVAL_READS)].map(async (bot) => {
      try {
        const lines = await this.options.daemon.cardLines(bot.id);
        const userAt = userWroteAt(lines);
        const counted = lines.filter((line) => {
          if (!approvalOpen(line)) return false;
          if (line.approval!.expires !== null) return true;
          const at = Date.parse(line.time);
          return !((userAt !== null && userAt > at) || now - at > EARLIER_MS);
        });
        const answerable = counted.flatMap((line) => {
          const card = approvalCard(line);
          return card ? [{ line, card }] : [];
        });
        const first = answerable[0];
        this.cards.set(bot.id, {
          seen: bot.lastActivity ?? "", at: now, turn: ++this.cardReads, lasting: counted.filter((line) => line.approval!.expires === null).length,
          ...(first ? { ask: { here: answerable.length, messageId: first.line.id, tool: first.card.tool.slice(0, ASK_CHARS), text: oneLine(first.card.command).slice(0, ASK_CHARS) } } : {}),
        });
      } catch (error) {
        this.cards.delete(bot.id);
        this.options.log?.(`remote: reading ${bot.id.slice(0, 80)}'s approvals failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }));
    return this.cards;
  }

  /**
   * The lines of these waiting questions, and when the user last wrote in their chats: one chat read per bot, at most
   * `QUESTION_READS` bots a list (those read longest ago first), none followed. A line's question and options are kept
   * while it waits (they do not change once asked). "The user wrote after" does change: a chat with a question not yet
   * written after is read again once something newer is in it (at most once per `WROTE_TTL_MS`, however busy the bot).
   * A failed read is asked again on a later list.
   */
  private async readAsked(waiting: WaitingView, items: WaitingView["items"], bots: BotView[]): Promise<Map<string, Asked | null>> {
    const open = new Set(waiting.items.flatMap((item) => item.messageId === null ? [] : [askedKey(item.botId, item.messageId)]));
    for (const key of [...this.asked.keys()]) if (!open.has(key)) this.asked.delete(key);
    const asking = new Set(waiting.items.map((item) => item.botId));
    for (const botId of [...this.wrote.keys()]) if (!asking.has(botId)) this.wrote.delete(botId);
    const latest = new Map(bots.map((bot) => [bot.id, bot.lastActivity ?? ""]));
    const now = (this.options.now ?? Date.now)();
    const wanted = new Map<string, string[]>();
    for (const item of items) {
      if (item.messageId === null) continue;
      const missing = !this.asked.has(askedKey(item.botId, item.messageId));
      const read = this.wrote.get(item.botId);
      const stale = !!item.at && !this.repliedTo(item) && (!read || (read.seen !== latest.get(item.botId) && now - read.at >= WROTE_TTL_MS));
      if (missing || stale) wanted.set(item.botId, [...(wanted.get(item.botId) ?? []), ...(missing ? [item.messageId] : [])]);
    }
    const turn = (botId: string) => this.wrote.get(botId)?.turn ?? 0;
    await Promise.all([...wanted].sort(([a], [b]) => turn(a) - turn(b)).slice(0, QUESTION_READS).map(async ([botId, ids]) => {
      try {
        const lines = await this.options.daemon.lines(botId);
        for (const id of ids) {
          const line = lines.find((message) => message.id === id);
          this.asked.set(askedKey(botId, id), line ? askedOf(line) : null);
        }
        // Once written it stays written, also when later lines push those words out of what botlingd holds.
        const at = Math.max(userWroteAt(lines) ?? -Infinity, this.wrote.get(botId)?.userAt ?? -Infinity);
        this.wrote.set(botId, { seen: latest.get(botId) ?? "", userAt: Number.isFinite(at) ? at : null, at: now, turn: ++this.chatReads });
      } catch (error) {
        this.options.log?.(`remote: reading ${botId.slice(0, 80)}'s questions failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }));
    return this.asked;
  }

  /** Whether the user wrote in that chat after this question was asked; false when it is not known. */
  private repliedTo(item: WaitingView["items"][number]): boolean {
    const userAt = this.wrote.get(item.botId)?.userAt;
    return item.messageId !== null && !!item.at && typeof userAt === "number" && userAt > Date.parse(item.at);
  }

  /**
   * The last step of the newest running workers (at most `STEP_READS`), by `<botId>/<workerId>`; a failed read is none
   * (and asked again next time). A step read is used again for `STEP_TTL_MS`.
   */
  private async readSteps(bots: BotView[]): Promise<Map<string, string>> {
    const running = bots.flatMap((bot) => shownRows(bot.subagentRows).filter((row) => row.status === "running").map((row) => ({ botId: bot.id, row })))
      .sort((a, b) => b.row.startedAt - a.row.startedAt).slice(0, STEP_READS);
    const now = (this.options.now ?? Date.now)();
    const keys = new Set(running.map(({ botId, row }) => `${botId}/${row.id}`));
    for (const key of [...this.steps.keys()]) if (!keys.has(key)) this.steps.delete(key);
    await Promise.all(running.map(async ({ botId, row }) => {
      const key = `${botId}/${row.id}`;
      const seen = this.steps.get(key);
      if (seen && now - seen.at < STEP_TTL_MS) return;
      try {
        const step = await this.options.daemon.lastStep(botId, row.id);
        this.steps.set(key, { at: now, step: step ? oneLine(step).slice(0, STEP_CHARS) : null });
      } catch {
        this.steps.delete(key);
      }
    }));
    const out = new Map<string, string>();
    for (const [key, seen] of this.steps) if (seen.step) out.set(key, seen.step);
    return out;
  }

  /**
   * The last sentence of the newest idle bots (not working, no worker running, nothing waiting) among these, read again
   * only once a bot's chat has something newer; at most `LAST_READS` reads a list.
   */
  private async readSaid(bots: BotView[], asking: ReadonlySet<string>): Promise<Map<string, string>> {
    const idle = bots.filter((bot) => !bot.working && !asking.has(bot.id) && bot.lastActivity && !shownRows(bot.subagentRows).some((row) => row.status === "running"));
    const stale = idle.filter((bot) => this.said.get(bot.id)?.at !== bot.lastActivity)
      .sort((a, b) => b.lastActivity!.localeCompare(a.lastActivity!)).slice(0, LAST_READS);
    await Promise.all(stale.map(async (bot) => {
      try {
        const text = await this.options.daemon.lastSaid(bot.id);
        this.said.delete(bot.id);
        this.said.set(bot.id, { at: bot.lastActivity!, text: text === null ? null : lastSentence(text) });
      } catch (error) {
        this.options.log?.(`remote: reading ${bot.id.slice(0, 80)}'s last line failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }));
    while (this.said.size > LAST_KEPT) this.said.delete(this.said.keys().next().value!);
    const out = new Map<string, string>();
    for (const bot of idle) {
      const seen = this.said.get(bot.id);
      if (seen?.text && seen.at === bot.lastActivity) out.set(bot.id, seen.text);
    }
    return out;
  }

  private async chatRead(device: DeviceRecord, botId: string, limit: number, have?: string[]): Promise<CallResult> {
    if (!(await this.visibleBots(device)).some((bot) => bot.id === botId)) return fail("not_found", "No such bot on this host.");
    const chat = await this.options.daemon.chat(botId);
    const all = chat.messages.filter((message) => message.role !== "divider");
    // An open approval further back than the lines asked for comes too: it must be answerable where it is read.
    const older = all.slice(0, -limit).filter(approvalOpen).slice(-5);
    const messages = [...older, ...all.slice(-limit)];
    const held = messages.map(approvalOpen);
    const lines = messages.map(remoteLine);
    const view: RemoteChat = {
      botId, lines: have ? known(lines, have) as RemoteLine[] : lines, more: chat.history?.hasMore === true || chat.messages.length > lines.length,
      running: chat.running ? { turnId: chat.running.turnId, replyId: chat.running.messageId, steps: chat.live.slice(-3).map((step) => step.title.slice(0, 200)) } : null,
    };
    const since = view.running ? chat.messages.find((message) => message.id === view.running!.replyId)?.time : undefined;
    if (view.running && since) view.running.since = since;
    // Page by the real serialized size: drop the oldest lines until the answer fits one `d`.
    while (view.lines.length > 1 && !fitsOneFrame(view)) {
      const at = Math.max(0, held.indexOf(false));
      view.lines.splice(at, 1);
      held.splice(at, 1);
      view.more = true;
    }
    return { ok: true, result: view };
  }

  /**
   * A piece of a picture. Scope is checked for the bot it is for, and the device again after that read: both at
   * `upload.begin` and at every chunk (and at the send).
   */
  private async upload(device: DeviceRecord, op: "upload.begin" | "upload.chunk", args: Record<string, unknown>): Promise<CallResult> {
    const { uploads, daemon } = this.options;
    if (!uploads || daemon.uploads?.() === false) return fail("uploads_unsupported", "This computer takes no pictures.");
    const uploadId = args.uploadId as string;
    const botId = op === "upload.begin" ? args.botId as string : uploads.botOf(device.id, uploadId);
    if (botId === null) return fail("upload_missing", "That upload is not on the computer; begin it again.");
    const cacheKey = `${device.id}\u0000${botId}`;
    const now = (this.options.now ?? Date.now)();
    let seen = op === "upload.chunk" ? this.chunkBots.get(cacheKey) : undefined;
    if (!seen || now - seen.at >= CHUNK_SCOPE_MS) {
      const bot = (await this.visibleBots(device)).find((item) => item.id === botId);
      this.chunkBots.delete(cacheKey);
      if (bot) { seen = { at: now, bot }; this.chunkBots.set(cacheKey, seen); }
      else seen = undefined;
      while (this.chunkBots.size > 200) this.chunkBots.delete(this.chunkBots.keys().next().value!);
    }
    // Checked again after the read: revoked meanwhile, or its scope changed.
    const current = this.options.devices.current(device.id);
    if (!current) return fail("revoked", "This device is no longer paired with this host.");
    if (!seen || !inScope(current, seen.bot)) return fail("not_found", "No such bot on this host.");
    return op === "upload.begin"
      ? uploads.begin(device.id, uploadId, { botId, size: args.size as number, sha256: args.sha256 as string, mime: args.mime as Upload["mime"] })
      : uploads.chunk(device.id, uploadId, args.offset as number, args.data as string);
  }

  private async action(device: DeviceRecord, op: ActionOp, args: Record<string, unknown>): Promise<CallResult> {
    const key = args.key as string;
    const k = `${device.id}:${key}`;
    const seen = this.options.journal.get(k);
    if (seen) {
      const answer = this.options.journal.receipt(k, key);
      // The same key again while its outcome is not known (the page sent it again): the bot it went to (the journal's,
      // not this call's arguments) is followed again as for the first send, if the device may still see it. A refused
      // or settled key follows nothing.
      if (answer.state === "pending") await this.followVisible(device, seen.botId);
      return { ok: true, result: answer };
    }
    const running = this.inflight.get(k);
    if (running) return running;
    const work = this.runAction(device, op, args, k, key);
    this.inflight.set(k, work);
    try { return await work; } finally { this.inflight.delete(k); }
  }

  private async runAction(device: DeviceRecord, op: ActionOp, args: Record<string, unknown>, k: string, key: string): Promise<CallResult> {
    const { journal, daemon } = this.options;
    const botId = args.botId as string;
    const messageId = op === "chat.choose" || op === "chat.answer" || op === "approval.answer" ? args.messageId as string : undefined;
    const base = { k, op, botId, ...(messageId ? { messageId } : {}) };
    // A refusal is this key's outcome for good: the same key asked again (another tab, a late copy) gets it back.
    const refuse = (result: CallResult): CallResult => {
      if (!result.ok) journal.refuse(base, result.error);
      return result;
    };
    const lock = messageId ? `${botId}\u0000${messageId}` : null;
    if (lock) {
      const holder = this.lineLocks.get(lock);
      if ((holder && holder !== k) || journal.decisionOf(botId, messageId!, k)) return refuse(fail("already_answered", "This question was already answered."));
      this.lineLocks.set(lock, k);
    }
    try {
      let checked: CallResult | null = null;
      try {
        if (!(await this.visibleBots(device)).some((bot) => bot.id === botId)) checked = fail("not_found", "No such bot on this host.");
        else if (op === "turn.stop") {
          // botlingd refuses a turn that ended as well (`changed`); here a turn only queued is not stopped either.
          if ((await daemon.chat(botId)).running?.turnId !== args.turnId) checked = fail("finished", "That reply already finished.");
        } else if (messageId) {
          const chat = await daemon.chat(botId);
          const line = chat.messages.find((message) => message.id === messageId);
          checked = !line ? fail("not_found", "That question is not in the chat.")
            : op === "approval.answer" ? approvalRefusal(line, args.index as number, args.action as string, args.hash as string)
              : op === "chat.choose" ? chooseRefusal(line, args.index as number) : answerRefusal(line, args.picks as Pick_[] | undefined);
        }
      } catch (error) {
        this.options.log?.(`remote: ${op} checks failed: ${error instanceof Error ? error.message : String(error)}`);
        checked = fail("unavailable", "The Botling server did not answer; nothing was sent.");
      }
      if (checked) return refuse(checked);
      await this.options.beforeDispatch?.();
      // The last moment: the device may have been revoked while the checks above awaited.
      if (!this.options.devices.current(device.id)) return refuse(fail("revoked", "This device is no longer paired with this host."));
      // Its pictures, looked up now. Not the key's outcome when they are not here: the page uploads them again and sends
      // under the same key.
      const refs = args.uploads as Array<{ uploadId: string; name: string }> | undefined;
      const files: UploadRef[] = [];
      for (const ref of refs ?? []) {
        if (daemon.uploads?.() !== true) return fail("uploads_unsupported", "This computer takes no pictures now; nothing was sent.");
        const file = this.options.uploads?.file(device.id, botId, ref.uploadId);
        if (!file) return fail("upload_missing", "A picture is not on the computer any more; nothing was sent.");
        files.push({ uploadId: file, name: ref.name });
      }
      // Every check passed: the reply and the line's new state come as change notices even if no device read this chat.
      daemon.follow(botId);
      const action = actionFor(op, botId, args, files);
      journal.begin({ ...base, print: actionPrint(action) });
      const held: { slot: string | null } = { slot: null };
      let outcome: DaemonOutcome;
      try {
        outcome = await daemon.act(action, (stored) => { held.slot = stored; journal.update(k, { slot: stored }); },
          op === "approval.answer" ? { lifeMs: APPROVAL_LIFE_MS, allowed: () => this.options.devices.current(device.id) !== null } : undefined);
      } catch (error) {
        this.options.log?.(`remote: ${op} failed: ${error instanceof Error ? error.message : String(error)}`);
        // Not in the outbox: nothing went out. In it: its outcome comes later (pending).
        outcome = held.slot !== null ? { state: "pending", slot: held.slot }
          : { state: "failed", error: { code: "unavailable", message: "The Botling server did not take it; nothing was sent." } };
      }
      if (outcome.state !== "pending" && journal.settle(k, outcome) && held.slot !== null) daemon.release(held.slot);
      if (refs && outcome.state !== "failed") this.options.uploads?.sent(device.id, refs.map((ref) => ref.uploadId));
      return { ok: true, result: journal.receipt(k, key) };
    } finally {
      if (lock && this.lineLocks.get(lock) === k) this.lineLocks.delete(lock);
    }
  }
}

// ------------------------------------------------------------------------------------------------
// Narrow views.

/**
 * A bot list that does not fit one `d` would be refused whole (`too_large`) and the page would show no bot at all, so
 * it is cut by its real size and marked `cut` (what goes first: `RemoteBotList`). Bots go last: the list is the point.
 */
function fitBotList(list: RemoteBotList): RemoteBotList {
  if (fitsOneFrame(list)) return list;
  // Finished workers are folded away on the phone: they go first, the Idle group's before the others', and alone do not
  // mark the list cut. Then the last sentences (a row's second line), which do not mark it either.
  for (const [keep, idleOnly] of [[3, true], [10, false], [3, false], [0, false]] as const) {
    for (const bot of list.bots) {
      if (idleOnly && !bot.idle) continue;
      const finished = bot.workers.filter((worker) => worker.status !== "running");
      const kept = new Set(keep ? finished.slice(-keep) : []);
      bot.workers = bot.workers.filter((worker) => worker.status === "running" || kept.has(worker));
    }
    if (fitsOneFrame(list)) return list;
  }
  for (const bot of list.bots) delete bot.last;
  if (fitsOneFrame(list)) return list;
  list.cut = true;
  // Option details, then questions and options (kept on the first half, quarter, … of the items that have them).
  for (const item of list.waiting) {
    for (const choice of item.choices ?? []) choice.detail = null;
    for (const question of item.questions ?? []) for (const option of question.options) option.detail = null;
  }
  if (fitsOneFrame(list)) return list;
  const asked = list.waiting.filter((item) => item.question !== undefined || item.choices || item.questions);
  for (let keep = Math.floor(asked.length / 2); asked.length; keep = Math.floor(keep / 2)) {
    for (const item of asked.slice(keep)) { delete item.question; delete item.choices; delete item.questions; }
    if (fitsOneFrame(list)) return list;
    if (keep === 0) break;
  }
  for (const bot of list.bots) bot.workers = [];
  while (list.waiting.length && !fitsOneFrame(list)) list.waiting = list.waiting.slice(0, Math.floor(list.waiting.length / 2));
  while (list.bots.length > 1 && !fitsOneFrame(list)) list.bots.pop();
  return list;
}

/**
 * A bot's workers, at most 30, in their order (oldest first): every running one, then the newest finished ones. A child
 * chat's row is not a worker (always "running"; renderer/worker-panel.ts `workerRowsOf` drops it too).
 */
function shownRows(all: BotView["subagentRows"]): BotView["subagentRows"] {
  const rows = all.filter((row) => !row.subBot);
  const keep = new Set([...rows.filter((row) => row.status === "running"), ...rows.filter((row) => row.status !== "running").reverse()].slice(0, 30));
  return rows.filter((row) => keep.has(row));
}

const HEX = /^#[0-9A-Fa-f]{6}$/;

/**
 * Where the desktop's left column has this bot (renderer/rail-idle.ts): in Idle or pinned, and its place there. Idle wins
 * over pinned; the Main bot, Maintainer and sub bots cannot be idle. Nothing when the settings were not read or the app
 * has no Idle group: the page then groups as before. Ids are compared without case (settings keep them upper case).
 */
function placeOf(bot: BotView, look: DaemonLook | null): Pick<RemoteBot, "pinned" | "idle" | "rank"> {
  const id = bot.id.toLowerCase();
  const at = (list: string[]) => list.findIndex((item) => item.toLowerCase() === id);
  const pin = look ? at(look.pinned) : -1;
  if (!look?.idle) return { pinned: pin >= 0 };
  const away = bot.role === "main" || bot.maintainer === true || bot.parent ? -1 : at(look.idle);
  const rank = away >= 0 ? away : pin;
  return { pinned: pin >= 0, idle: away >= 0, ...(rank >= 0 ? { rank } : {}) };
}

function remoteBot(bot: BotView, doing: string | null, look: DaemonLook | null, steps: Map<string, string>): RemoteBot {
  // A settled colour counts only while the bot keeps the shape it was settled on (renderer/avatars.ts heldBotColors).
  const held = look && Object.hasOwn(look.colors, bot.id) ? look.colors[bot.id] : undefined;
  return {
    id: bot.id, name: bot.name.slice(0, 200), role: bot.role, avatar: bot.avatar.slice(0, 40), parent: bot.parent ?? null,
    phase: bot.phase, working: bot.working, unread: bot.unread, approvals: bot.approvals, problem: bot.problem ? bot.problem.slice(0, 400) : null,
    job: bot.job ? bot.job.slice(0, 400) : null, doing: doing ? doing.slice(0, 400) : null,
    workers: shownRows(bot.subagentRows).map((row) => ({
      id: row.id.slice(0, 200), title: row.title.slice(0, 200), status: row.status, startedAt: row.startedAt, endedAt: row.endedAt,
      waiting: row.waitingOn ? row.waitingOn.title.slice(0, 200) : null,
      engine: row.workerEngine ?? row.pick?.engine ?? row.head ?? null, step: steps.get(`${bot.id}/${row.id}`) ?? null,
    })),
    ...placeOf(bot, look), color: held && held.avatar === bot.avatar && HEX.test(held.color) ? held.color : null,
    maintainer: bot.maintainer === true, lastAt: bot.lastActivity ?? null,
  };
}

/** The last sentence said in a line, as plain words: no chart markers, code fences or Markdown marks. */
export function lastSentence(text: string): string | null {
  const plain = text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/<render [^>]*\/>/g, " ").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "").replace(/\*\*|`/g, "");
  const sentence = plain.split(/(?<=[。！？!?])|(?<=\.)\s+|\n+/).map(oneLine).filter((part) => /[\p{L}\p{N}]/u.test(part)).at(-1);
  if (!sentence) return null;
  const chars = Array.from(sentence);
  return chars.length > LAST_CHARS ? `${chars.slice(0, LAST_CHARS - 1).join("")}…` : sentence;
}

/**
 * When the user last wrote among these lines (ms), or null: their own words only. Not a plugin's (`via`), not words
 * still waiting to be sent or that failed; app notes, other bots' lines and worker reports have other roles.
 */
function userWroteAt(lines: MessageView[]): number | null {
  const times = lines.filter((line) => line.role === "user" && !line.via && !line.queued && line.state !== "failed")
    .map((line) => Date.parse(line.time)).filter((time) => !Number.isNaN(time));
  return times.length ? Math.max(...times) : null;
}

const askedKey = (botId: string, messageId: string): string => `${botId}\u0000${messageId}`;
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The asking line's last paragraph: the question itself, after any context. */
function questionOf(text: string): string {
  const paragraphs = text.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
  return (paragraphs.at(-1) ?? "").slice(0, QUESTION_CHARS);
}

const shortChoice = (choice: ChoiceView): RemoteChoice => ({ label: choice.label.slice(0, LABEL_CHARS), detail: choice.detail ? choice.detail.slice(0, LABEL_CHARS) : null, recommended: choice.recommended });

/**
 * What a waiting question's line adds to it on a phone: an ordinary choice's options, or a single-choice question group,
 * answerable as `chat.choose` / `chat.answer` take them; an approval, a tool action, a multi-choice question, or more
 * options than those take, is answered on the computer.
 */
function askedOf(line: MessageView): Asked {
  const question = questionOf(line.text);
  if (line.choices?.length) {
    if (line.approval || line.choices.some((choice) => choice.action !== null) || line.choices.length > 20) return { question, answerable: false };
    return { question, choices: line.choices.map(shortChoice), answerable: choiceOpen(line) };
  }
  if (line.questions?.length) {
    const fits = line.questions.length <= 5 && line.questions.every((item) => item.options.length <= 12);
    if (line.approval || line.questions.some((item) => item.multiple) || !fits) return { question, answerable: false };
    return { question, questions: line.questions.map((item) => ({ question: item.question.slice(0, QUESTION_CHARS), options: item.options.map(shortChoice) })), answerable: questionsOpen(line) };
  }
  return { question, answerable: !line.approval };
}

const plainChoice = (choice: ChoiceView): RemoteChoice => ({ label: choice.label, detail: choice.detail, recommended: choice.recommended });

/** A choice the device may answer: no approval, no tool action on any button, not answered, not set aside, not waiting. */
function choiceOpen(line: MessageView): boolean {
  return !!line.choices?.length && !line.approval && line.choices.every((choice) => choice.action === null)
    && (line.chosen ?? null) === null && !line.answer && !line.ignoredAt && !line.queued;
}

function questionsOpen(line: MessageView): boolean {
  return !!line.questions?.length && !line.approval && line.questions.every((question) => !question.multiple) && !line.picks?.length
    && !line.answer && !line.ignoredAt && !line.queued;
}

function chooseRefusal(line: MessageView, index: number): CallResult | null {
  if (!line.choices?.length || line.approval || line.choices.some((choice) => choice.action !== null)) return fail("not_answerable", "This one is answered on the computer.");
  if (!choiceOpen(line)) return fail("already_answered", "This question was already answered.");
  if (index >= line.choices.length) return fail("bad_request", "No such option.");
  return null;
}

/** A tool approval's button: the card is whole and open, reads as the page showed it, and that button does what it said. */
function approvalRefusal(line: MessageView, index: number, action: string, hash: string): CallResult | null {
  if (!line.approval) return fail("not_answerable", "This one is answered on the computer.");
  if (!approvalOpen(line)) return fail("already_answered", "This question was already answered.");
  const card = approvalCard(line);
  if (!card) return fail("not_answerable", "This one is answered on the computer.");
  if (card.hash !== hash) return fail("changed", "That card changed; nothing was sent.");
  if (card.buttons[index]?.action !== action) return fail("bad_request", "No such option.");
  return null;
}

/** A question group takes `picks`; an ordinary choice takes words instead of a button (no `picks`). */
function answerRefusal(line: MessageView, picks: Pick_[] | undefined): CallResult | null {
  if (picks === undefined) {
    if (!line.choices?.length || line.approval || line.choices.some((choice) => choice.action !== null)) return fail("not_answerable", "This one is answered on the computer.");
    return choiceOpen(line) ? null : fail("already_answered", "This question was already answered.");
  }
  if (!line.questions?.length || line.approval || line.questions.some((question) => question.multiple)) return fail("not_answerable", "This one is answered on the computer.");
  if (!questionsOpen(line)) return fail("already_answered", "These questions were already answered.");
  if (picks.length !== line.questions.length || picks.some((pick, i) => typeof pick === "number" && pick >= line.questions![i]!.options.length)) return fail("bad_request", "One option per question.");
  return null;
}

/** One question's pick: an option's index, or the user's own words. */
type Pick_ = number | { other: string };
type ActionOp = "chat.send" | "chat.choose" | "chat.answer" | "approval.answer" | "turn.stop";

/** The action of a checked call. */
function actionFor(op: ActionOp, botId: string, args: Record<string, unknown>, uploads: UploadRef[] = []): RemoteAction {
  if (op === "chat.send") return { op, botId, text: args.text as string, ...(uploads.length ? { uploads } : {}) };
  if (op === "turn.stop") return { op, botId, turnId: args.turnId as string };
  const messageId = args.messageId as string;
  // botlingd takes an approval's pick as any other: what differs is what the gateway checks and how long it may wait.
  if (op === "chat.choose" || op === "approval.answer") return { op: "chat.choose", botId, messageId, index: args.index as number };
  const picks = args.picks as Pick_[] | undefined;
  if (!picks) return { op, botId, messageId, text: args.text as string };
  const others = picks.map((pick) => typeof pick === "number" ? null : pick.other);
  return { op, botId, messageId, picks: picks.map((pick) => typeof pick === "number" ? [pick] : []), ...(others.some((other) => other !== null) ? { others } : {}) };
}

function remoteLine(message: MessageView): RemoteLine {
  // A relay line (a worker's note, work handed over) is drawn apart from the bot's replies, as on the computer.
  const role = message.role === "user" || message.role === "error" || message.role === "bot" || message.role === "relay" ? message.role : "notice";
  const cut = message.text.length > MAX_LINE_CHARS;
  const line: RemoteLine = { id: message.id, role, text: cut ? message.text.slice(0, MAX_LINE_CHARS) : message.text, time: message.time, state: message.state ?? null, cut };
  if (message.choices?.length) {
    if (message.approval || message.choices.some((choice) => choice.action !== null)) line.elsewhere = true;
    else { line.choices = message.choices.map(plainChoice); line.chosen = message.chosen ?? null; line.answerable = choiceOpen(message); }
  } else if (message.questions?.length) {
    if (message.approval || message.questions.some((question) => question.multiple)) line.elsewhere = true;
    else {
      line.questions = message.questions.map((question) => ({ question: question.question, options: question.options.map(plainChoice) }));
      line.picked = message.picks?.length ? message.picks.map((pick) => pick.options[0] ?? -1) : null;
      line.answerable = questionsOpen(message);
    }
  } else if (message.approval) line.elsewhere = true;
  if (message.approval) {
    const card = approvalCard(message);
    if (card) {
      line.approval = card;
      line.answerable = approvalOpen(message);
      line.chosen = message.chosen ?? null;
      if (message.answer) line.closed = message.answer.slice(0, LABEL_CHARS);
    } else if (approvalOpen(message)) line.approvalCut = true;
    if (message.approval.expires === null && approvalOpen(message)) line.lasts = true;
  }
  if (message.attachments?.length) line.attachments = message.attachments.slice(0, 8).map((file) => ({ name: file.name.slice(0, 200), kind: file.kind }));
  const renders = remoteRenders(message);
  if (renders) line.renders = renders;
  return line;
}
