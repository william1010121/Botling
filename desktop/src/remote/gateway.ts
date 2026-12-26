// Remote v1 (docs/remote-v1.md): what a paired device may do on this host, and nothing else. A fixed whitelist of
// operations (`REMOTE_OPS`), each answered from narrow copies of the contract views; this is not botlingd's session
// dispatch and never forwards a device's frame as a `cmd` or `req`. Every call re-reads the device record (revoked or
// expired: refused), checks the bot against the device's scope, and an action checks both again right before it goes
// to botlingd. `turn.stop` stops one named reply of a bot in scope, only while it is the one running. `upload.*` takes
// pictures for one `chat.send` (uploads.ts). `approval.answer` picks one button of a tool approval card the device was
// shown whole (approval.ts); `chat.choose` and `chat.answer` still refuse approvals. `file.read` gives a piece of a file
// a bot's own line links (files.ts), never a path a device names. `bot.settings` / `bot.configure` / `bot.pin` /
// `bot.idle` read and change a fixed few choices of one bot (prefs.ts). `allow.read` / `allow.run` allow the command a component waits for (allow.ts). Not here at all:
// plugin and install approvals, any other file, any other setting, plugins, adding or removing bots, shell, anything of the machine.
import type { z } from "zod";
import type { BotView, MessageView, UploadRef, WaitingView } from "../contract";
import { actionPrint, type RemoteAction } from "./action";
import { Allow } from "./allow";
import { approvalCard, approvalOpen } from "./approval";
import { inScope, type DeviceRecord, type DeviceStore } from "./devices";
import { FileReads, type FileReadArgs } from "./files";
import { markRead } from "./mark-read";
import { chatOlder, lineBefore } from "./older";
import { chatSearch } from "./search";
import { ChatCards, pinnedCards } from "./chat-cards";
import { renderGet } from "./render";
import { workRead } from "./worklog";
import { Widgets, type PinAction, type PinOutcome, type WidgetCaller } from "./widgets";
import type { Journal } from "./journal";
import { setGraphic } from "./graphic";
import { configureBot, readBotSettings, setAnswer, setListed, type PrefsHost } from "./prefs";
import type { Upload, Uploads } from "./uploads";
import { actionFor, answerRefusal, approvalRefusal, askedOf, chooseRefusal, fail, remoteLine, type ActionOp, type Asked, type Pick_ } from "./lines";
import { known, LiveLines } from "./live";
import { reconcile } from "./reconcile";
import type { DaemonChat, DaemonLook, DaemonOutcome, DaemonPort } from "./daemon-types";
import { answerOf, askedKey, fitBotList, oneLine, remoteBot, shownRows, userWroteAt, lastSentence } from "./list-views";
import { WorkerProgress } from "./progress";
import {
  FEATURES, FEATURES_UPLOADS, fitsOneFrame, OpArgs, REMOTE_OPS, type ActionReceipt, type HostInfo, type RemoteBot, type RemoteBotList, type RemoteChat, type RemoteChoice,
  type GraphicField, type PrefField, type RemoteEngine, type RemoteError, type RemoteLine, type RemoteOp, type RemoteQuestion, type RemoteWaiting,
} from "./wire";

export type { ActLimits, AllowCommand, DaemonChat, DaemonFinal, DaemonLook, DaemonOutcome, DaemonPort, DaemonWorker, OutboxRecord } from "./daemon-types";
export { lastSentence };

/** An approval botlingd has not answered this soon is given up. */
export const APPROVAL_LIFE_MS = 5_000;
/** Bots whose approval cards one bot list reads at most. */
const APPROVAL_READS = 12;
const ASK_CHARS = 200;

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
const STEP_CHARS = 200;
/** Idle bots whose last sentence one bot list reads at most (newest first; the rest on a later list), kept until said again. */
const LAST_READS = 12;
const LAST_KEPT = 500;
/** A bot a chunk was checked for is not read from botlingd again for this long (the device is checked every time). */
const CHUNK_SCOPE_MS = 10_000;
/**
 * A bot's chat as last read for approval cards: the chat time it was read at, when, the read's turn, how many open cards
 * that never expire still count (the app's own count of a bot's approvals leaves them out) and what the row says.
 */
type Cards = { seen: string; at: number; turn: number; lasting: number; ask?: NonNullable<RemoteBot["ask"]> };
/** A checked call: each operation with what its schema (`OpArgs`) gives. */
type RemoteCall = { [Op in RemoteOp]: { op: Op; args: z.infer<(typeof OpArgs)[Op]> } }[RemoteOp];
export type CallResult = { ok: true; result: unknown } | { ok: false; error: RemoteError };

export interface GatewayOptions {
  hostId: string;
  hostName: string;
  devices: Pick<DeviceStore, "current">;
  journal: Journal;
  daemon: DaemonPort;
  /** botlingd's data folder, with which linked files are read (absent: no file is). */
  serverData?: string;
  /** Test hook: runs between opening a linked file and reading its piece. */
  beforeFileRead?: () => void | Promise<void>;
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
  private readonly fileReads: FileReads | null;
  /** Changes of bot settings, one at a time (pin and Idle write a whole list). */
  private prefsTail: Promise<unknown> = Promise.resolve();
  private readonly widgets: Widgets;
  private readonly chatCards: ChatCards;
  private readonly progress: WorkerProgress;
  private readonly allow: Allow;

  constructor(private readonly options: GatewayOptions) {
    this.fileReads = options.serverData === undefined ? null : new FileReads({
      devices: options.devices, serverData: options.serverData, now: options.now, beforeRead: options.beforeFileRead,
      bots: (device) => this.visibleBots(device, true), messages: async (botId) => (await options.daemon.chat(botId, true)).messages,
      older: (botId, messageId, before) => lineBefore(options.daemon, botId, messageId, before),
    });
    this.liveLines = new LiveLines(options.daemon);
    this.progress = new WorkerProgress(options.daemon, options.now, options.log);
    this.widgets = new Widgets(options.daemon, options.now);
    this.chatCards = new ChatCards(options.daemon, this.widgets);
    this.allow = new Allow(options.daemon, this.chatCards);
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
    reconcile(options);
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

  /** What botlingd last said of searching chats (kept while none is attached). */
  private searches = false;
  /** Whether `ready` says chats can be searched. */
  offersSearch(): boolean { return (this.searches = this.options.daemon.searches?.() ?? this.searches); }

  /** Whether `ready` says linked files can be read. */
  readsFiles(): boolean { return this.fileReads !== null; }

  /** Whether `ready` says a bot's settings can be read and changed. */
  offersPrefs(): boolean {
    const { daemon } = this.options;
    return !!daemon.botSettings && !!daemon.engineModels && !!daemon.write;
  }

  /** News as it arrives, for what is pushed to a following device (push.ts). */
  onDirty(listener: (bots: string[] | null) => void): () => void {
    return this.options.daemon.onDirty?.(listener) ?? this.options.daemon.onChange((bots, liveOnly) => { if (!liveOnly) listener(bots); });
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
    const bots = await this.visibleBots(device);
    const current = this.options.devices.current(deviceId);
    return !!current && bots.some((bot) => bot.id === botId && inScope(current, bot));
  }

  async call(deviceId: string, op: string, args: unknown): Promise<CallResult> {
    const device = this.options.devices.current(deviceId);
    if (!device) return fail("revoked", "This device is no longer paired with this host.");
    if (!(REMOTE_OPS as readonly string[]).includes(op)) return fail("forbidden", `${op.slice(0, 40)} is not available remotely.`);
    const parsed = OpArgs[op as RemoteOp].safeParse(args ?? {});
    if (!parsed.success) return fail("bad_request", `Bad arguments for ${op}.`);
    try {
      return await this.dispatch(device, { op, args: parsed.data } as RemoteCall);
    } catch (error) {
      this.options.log?.(`remote: ${op} failed: ${error instanceof Error ? error.message : String(error)}`);
      return fail("unavailable", "The Botling server did not answer.");
    }
  }

  private async dispatch(device: DeviceRecord, call: RemoteCall): Promise<CallResult> {
    const { op, args } = call;
    switch (op) {
      case "host.info": {
        const info: HostInfo = { hostId: this.options.hostId, hostName: this.options.hostName, daemon: this.options.daemon.state(), rev: this.rev };
        return { ok: true, result: info };
      }
      case "bots.list": return this.botsList(device, args.have as string[] | undefined);
      case "chat.read": return this.chatRead(device, args.botId as string, (args.limit as number | undefined) ?? 40, args.have as string[] | undefined, args.peek === true);
      case "chat.older": return chatOlder({
        daemon: this.options.daemon,
        sees: async (botId) => {
          const bot = (await this.visibleBots(device)).find((item) => item.id === botId);
          return bot ? () => {
            const now = this.options.devices.current(device.id);
            return !now ? "revoked" : inScope(now, bot) ? "ok" : "gone";
          } : null;
        },
      }, args.botId as string, args.before as string, (args.limit as number | undefined) ?? 40);
      case "chat.search": return chatSearch({
        daemon: this.options.daemon,
        bots: async () => {
          const bots = await this.visibleBots(device);
          const now = this.options.devices.current(device.id);
          return now ? bots.filter((bot) => inScope(now, bot)) : null;
        },
      }, args.query as string, device.id);
      case "work.read": return workRead({
        daemon: this.options.daemon,
        sees: async (botId) => {
          const bot = (await this.visibleBots(device)).find((item) => item.id === botId);
          return bot ? { bot, still: () => {
            const now = this.options.devices.current(device.id);
            return !now ? "revoked" : inScope(now, bot) ? "ok" : "gone";
          } } : null;
        },
      }, args);
      case "render.get": return renderGet({
        daemon: this.options.daemon,
        sees: async (botId) => (await this.visibleBots(device)).some((bot) => bot.id === botId),
        paired: () => this.options.devices.current(device.id) !== null,
      }, args.botId as string, args.id as string, args.before as string | undefined);
      case "chat.markRead": return markRead({
        daemon: this.options.daemon,
        // A mark writes: the list is read now.
        sees: async (botId) => (await this.visibleBots(device, true)).some((bot) => bot.id === botId),
        paired: () => this.options.devices.current(device.id) !== null,
      }, args.botId as string, args.through as string);
      case "receipt": {
        const key = args.key as string;
        const k = `${device.id}:${key}`;
        // Still being worked on (its checks may be awaiting botlingd, before anything is written): pending, never unknown.
        if (this.inflight.has(k)) return { ok: true, result: { key, state: "pending" } satisfies ActionReceipt };
        return { ok: true, result: this.options.journal.receipt(k, key) };
      }
      case "chat.send": case "chat.choose": case "chat.answer": case "approval.answer": case "turn.stop": return this.action(device, op, args);
      case "upload.begin": case "upload.chunk": return this.upload(device, op, args);
      case "file.read": return this.fileReads?.read(device, args as FileReadArgs) ?? fail("forbidden", "file.read is not available remotely.");
      case "bot.settings": case "bot.configure": case "bot.pin": case "bot.idle": case "bot.graphic": case "bot.answer": return this.prefs(device, op, args);
      case "card.read": return this.chatCards.read(this.widgetCaller(device), args);
      case "card.part": return this.chatCards.part(this.widgetCaller(device), args);
      case "card.pin": return this.chatCards.pin(this.widgetCaller(device, true), args);
      case "allow.read": return this.allow.read(this.widgetCaller(device, true), args);
      case "allow.run": return this.allow.run(this.widgetCaller(device, true), args);
      case "widgets.read": return this.widgets.read(this.widgetCaller(device), args.botId as string);
      case "widgets.part": return this.widgets.part(this.widgetCaller(device), args as Parameters<Widgets["part"]>[1]);
      case "widgets.refresh": return this.widgets.refresh(this.widgetCaller(device, true), args.botId as string, args.id as string | undefined);
    }
  }

  private async prefs(device: DeviceRecord, op: "bot.settings" | "bot.configure" | "bot.pin" | "bot.idle" | "bot.graphic" | "bot.answer", args: Record<string, unknown>): Promise<CallResult> {
    if (!this.offersPrefs()) return fail("forbidden", `${op} is not available remotely.`);
    const host: PrefsHost = {
      daemon: this.options.daemon as PrefsHost["daemon"],
      bot: async (botId) => (await this.visibleBots(device, true)).find((bot) => bot.id === botId) ?? null,
      // The device as it is on disk now, and its scope against the bot read with the values.
      allowed: (bot) => { const now = this.options.devices.current(device.id); return now !== null && inScope(now, bot); },
      beforeDispatch: this.options.beforeDispatch,
    };
    const botId = args.botId as string;
    if (op === "bot.settings") return readBotSettings(host, botId);
    const change = this.prefsTail.then(() => op === "bot.answer"
      ? setAnswer(host, botId, args.engine as RemoteEngine, args.was as RemoteEngine)
      : op === "bot.graphic"
      ? setGraphic(host, botId, args.field as GraphicField, args.value as boolean, args.was as boolean)
      : op === "bot.configure"
      ? configureBot(host, botId, args.engine as RemoteEngine, args.field as PrefField, args.value as string | null, args.was as string | null)
      : setListed(host, op === "bot.pin" ? "pinnedBots" : "idleBots", botId, args.value as boolean, args.was as boolean));
    this.prefsTail = change.catch(() => undefined);
    return change;
  }

  /** Follows a bot for change notices if this device may see it now (a failed check follows nothing). */
  private async followVisible(device: DeviceRecord, botId: string): Promise<void> {
    try {
      const bot = (await this.visibleBots(device)).find((item) => item.id === botId);
      const now = this.options.devices.current(device.id);
      if (bot && now && inScope(now, bot)) this.options.daemon.follow(botId);
    } catch (error) {
      this.options.log?.(`remote: following ${botId.slice(0, 80)} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** `allowed` asks the device record again, against the bot as `sees` found it. */
  private widgetCaller(device: DeviceRecord, fresh = false): WidgetCaller {
    let seen: BotView | undefined;
    return {
      deviceId: device.id,
      now: fresh,
      sees: async (botId) => !!(seen = (await this.visibleBots(device, fresh)).find((bot) => bot.id === botId)),
      allowed: (botId) => {
        const now = this.options.devices.current(device.id);
        return !!now && seen?.id === botId && inScope(now, seen);
      },
    };
  }

  /**
   * The bots this device may see, from the list as botlingd last told it. `now`: read now, for what writes or acts on
   * the answer. The device record is the caller's, read from disk for every call, either way.
   */
  private async visibleBots(device: DeviceRecord, now = false): Promise<BotView[]> {
    const { daemon } = this.options;
    return (!now && daemon.listed ? await daemon.listed() : await daemon.bots()).filter((bot) => !bot.ephemeral && inScope(device, bot));
  }

  private async botsList(device: DeviceRecord, have?: string[]): Promise<CallResult> {
    const { daemon } = this.options;
    const [readBots, waiting, look] = await Promise.all([
      this.visibleBots(device), daemon.waiting().catch(() => ({ items: [], doing: {} }) as WaitingView), daemon.look().then((read) => this.look = read, () => this.look),
    ]);
    const readIds = new Set(readBots.map((bot) => bot.id));
    const readItems = waiting.items.filter((item) => readIds.has(item.botId)).slice(0, 100);
    const [asked, steps, approvals] = await Promise.all([this.readAsked(waiting, readItems, readBots), this.readSteps(readBots), this.readApprovals(readBots)]);
    // A bot with only earlier questions is shown as an ordinary one, so it has its last sentence too.
    const now = (this.options.now ?? Date.now)();
    const asking = new Set(waiting.items.filter((item) => !this.repliedTo(item) && !(item.at && now - Date.parse(item.at) > EARLIER_MS)).map((item) => item.botId));
    const said = await this.readSaid(readBots, asking);
    const current = this.options.devices.current(device.id);
    if (!current) return fail("revoked", "This device is no longer paired with this host.");
    const bots = readBots.filter((bot) => inScope(current, bot));
    const ids = new Set(bots.map((bot) => bot.id));
    const items = readItems.filter((item) => ids.has(item.botId));
    const list = fitBotList({
      hostId: this.options.hostId, rev: this.rev,
      // The page reads ahead only when told it may (an older agent refuses `chat.read`'s `peek`).
      ...(daemon.peek ? { peek: true as const } : {}),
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
    return { ok: true, result: have ? { ...list, bots: known(list.bots, have) as RemoteBot[], waiting: known(list.waiting, have) as RemoteWaiting[] } : list };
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

  private async chatRead(device: DeviceRecord, botId: string, limit: number, have?: string[], peek = false): Promise<CallResult> {
    // A read ahead is never answered by the read that follows the chat.
    if (peek && !this.options.daemon.peek) return fail("forbidden", "Reading ahead is not available remotely.");
    const bot = (await this.visibleBots(device)).find((item) => item.id === botId);
    const after = this.options.devices.current(device.id);
    if (!after) return fail("revoked", "This device is no longer paired with this host.");
    if (!bot || !inScope(after, bot)) return fail("not_found", "No such bot on this host.");
    // Only for a chat on screen: a read ahead asks nothing more.
    const [chat, progress] = await Promise.all([peek ? this.options.daemon.peek!(botId) : this.options.daemon.chat(botId),
      peek ? [] : this.progress.of(bot)]);
    const current = this.options.devices.current(device.id);
    if (!current) return fail("revoked", "This device is no longer paired with this host.");
    if (!inScope(current, bot)) return fail("not_found", "No such bot on this host.");
    const all = chat.messages.filter((message) => message.role !== "divider");
    // An open approval further back than the lines asked for comes too: it must be answerable where it is read.
    const older = all.slice(0, -limit).filter(approvalOpen).slice(-5);
    const messages = [...older, ...all.slice(-limit)];
    const held = messages.map(approvalOpen);
    const lines = messages.map(remoteLine);
    const widgets = this.widgets.summary(chat.board);
    const pinned = pinnedCards(chat.board);
    const view: RemoteChat = {
      botId, ...(widgets ? { widgets } : {}), ...(pinned.length ? { pinned } : {}), lines: have ? known(lines, have) as RemoteLine[] : lines, more: chat.history?.hasMore === true || chat.messages.length > lines.length,
      ...answerOf(chat.heads),
      running: chat.running ? { turnId: chat.running.turnId, replyId: chat.running.messageId, steps: chat.live.slice(-3).map((step) => step.title.slice(0, 200)) } : null,
      ...(progress.length ? { progress } : {}),
    };
    const since = view.running ? chat.messages.find((message) => message.id === view.running!.replyId)?.time : undefined;
    if (view.running && since) view.running.since = since;
    // Where the run without a gap begins (the lines after it are all here), by its place among the chat's lines.
    const at = new Map(all.map((message, index) => [message.id, index]));
    const run = () => {
      let start = messages.length - 1;
      while (start > 0 && at.get(messages[start - 1]!.id)! === at.get(messages[start]!.id)! - 1) start--;
      return messages[start]?.id;
    };
    const from = run();
    if (from) view.from = from;
    // Page by the real serialized size: drop the oldest lines until the answer fits one `d`.
    while (view.lines.length > 1 && !fitsOneFrame(view)) {
      const drop = Math.max(0, held.indexOf(false));
      view.lines.splice(drop, 1);
      messages.splice(drop, 1);
      held.splice(drop, 1);
      view.more = true;
      view.from = run();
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
      const bot = (await this.visibleBots(device, true)).find((item) => item.id === botId);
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
        const bot = (await this.visibleBots(device, true)).find((item) => item.id === botId);
        if (!bot) checked = fail("not_found", "No such bot on this host.");
        // Never to another engine than the one the message was written for (the core would fall back to the bot's own).
        else if (op === "chat.send" && args.to && !bot.heads.includes(args.to as RemoteEngine)) checked = fail("engine_off", "That engine is no longer on for this bot; nothing was sent.");
        else if (op === "turn.stop") {
          // botlingd refuses a turn that ended as well (`changed`); here a turn only queued is not stopped either.
          if ((await daemon.chat(botId, true)).running?.turnId !== args.turnId) checked = fail("finished", "That reply already finished.");
        } else if (messageId) {
          const chat = await daemon.chat(botId, true);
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
