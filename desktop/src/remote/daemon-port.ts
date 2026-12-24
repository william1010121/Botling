// Remote v1 (docs/remote-v1.md): the host agent's link to the running botlingd, over botlingd's own local socket and
// token (0600, same user), through the front-end link (src/fe-link) as any local front end does. Its hello names device
// `remote-v1`, never `desktop`, so botlingd never takes it for the window (no `shell.*` asks reach it) and its commands
// carry their own slot origin. It sends only what the gateway asks: seven reads (`chat.history` for older lines, `chat.snapshot` for the bot list,
// `waiting.list`, `chat.open`, `chat.htmlRender` for one chart a line names, and for the phone's bot list `settings.get`
// (pins, the Idle group, face colours) and `subagent.view` (a running worker's last step)) as `req`, one mark (`chat.read`, a chat's unread count to 0), and four actions (`chat.send`,
// `chat.choose`, `chat.answer`, `turn.stop`) as slots in
// its durable outbox, so an action is delivered once even across a dropped socket or an agent restart. For one bot's
// settings (prefs.ts) it also reads `bot.settings` and `engine.models`, and writes `bot.configure`, `heads.answerWith`
// (who new messages go to) or `settings.set` (the pin or Idle list only). A widget's refresh (`plugins.call` to botling.board, `pinAction`) goes the same way, and so do the commands behind
// "Allow and run" (`ownCommand`, allow.ts). None of
// these is ever sent late: given up after a few seconds, and at a restart. It reads the outbox
// as stored before it connects (`restored`), names each slot the moment the outbox holds it (`act`'s `stored`), and
// drops a slot's item only when the gateway says the journal has its outcome (`release`).
// Change notices come from `srv:`, which carries every bot's new view (`bot.updated`, `bot.removed`) and the app's own
// news, and from the bot streams it follows (`follow`): a bot whose chat a device read or that an action went to (the
// gateway asks once its checks pass), the newest 8 for all devices together.
// What it has read is kept and not read again until those streams say it changed (kept.ts, docs/remote-v1.md "Kept
// reads"): `listed()` is the list as botlingd last told it, `bots()` a read made now (for what acts on the answer).
// botlingd may be another build than this agent (the installed app against the repo's build): a batch whose only fault
// is a contract event body this build does not know is taken anyway (`tolerateBatch`), as the agent never reads those
// bodies; refusing it ended the session and replayed the same batch from the same cursor forever.
import { DATA_MANIFEST } from "../contract/html-render";
import { z } from "zod";
import type { BotSettingsView, BotView, ChatSnapshot, Command, MessageView, ResultOf, WaitingView } from "../contract";
import type { ModelDiscovery } from "../contract/model-discovery";
import { FeLink, systemClock, type Dial, type FeLinkEvent, type FeStorage, type OutboxItem } from "../fe-link";
import {
  BATCH_ENTRIES_LIMIT, Entry, ENTRY_KINDS, EntryHash, Hlc, LogId, ProtocolEntryEvent, Seq, Slot, slotKey, StreamId,
  type Message, type Target, WELCOME_BOTS_ONLY, WELCOME_CHAT_SEARCH, WELCOME_HELD_LINES, WELCOME_UPLOADS,
} from "../protocol";
import { actionOf, actionPrint, commandOf, type RemoteAction } from "./action";
import { botOfBody, Kept, KEPT_MS, withBot } from "./kept";
import { PREFS_LIFE_MS, type PrefsCommand, type PrefsPort } from "./prefs";
import type { RemoteEngine } from "./wire";
import type { ActLimits, AllowCommand, DaemonChat, DaemonFinal, DaemonLook, DaemonOutcome, DaemonPort, DaemonWorker, OutboxRecord } from "./gateway";
import { BOARD_PLUGIN, type PinAction, type PinOutcome } from "./widgets";

declare const __BOTLING_BUILD_VERSION__: string;
const FE_VERSION = typeof __BOTLING_BUILD_VERSION__ === "string" ? __BOTLING_BUILD_VERSION__ : (require("../../package.json") as { version: string }).version;

export const REMOTE_DEVICE_ID = "remote-v1";
/** How long an action waits for botlingd's outcome before the device is told `pending` (it asks for a receipt later). */
const OUTCOME_WAIT_MS = 15_000;
/** Bot streams followed at once for change notices and card bases. */
const FOLLOW_LIMIT = 8;
/** The most line keys `chat.open` takes in `have` (contract/commands.ts): a page of very short lines has more. */
const HAVE_KEYS = 5_000;
const NO_UPLOADS = "This computer's Botling is too old to take pictures (update the app)";
/** Change notices are coalesced to at most one per this many ms. */
const NOTICE_MS = 500;

export interface DaemonLinkOptions {
  storage: FeStorage;
  dial: Dial;
  token: () => string | undefined;
  log?: (text: string) => void;
  outcomeWaitMs?: number;
  /** How long a settings change may wait for botlingd (default `PREFS_LIFE_MS`). */
  prefsLifeMs?: number;
  /** How long a kept answer is used at most (default `KEPT_MS`). */
  keptMs?: number;
}

/** A followed chat: its last answer while nothing changed, and its lines by the server's keys (not sent again). */
interface KeptChat { answer: Kept<ChatSnapshot>; lines: Map<string, MessageView> }

type Final = DaemonFinal;

/** What one `chat.history` page is asked for (more than a frame holds: a device's line is smaller than botlingd's). */
const OLDER_BYTES = 256 * 1024;

/** Sent only now or never (`quick`): a widget's refresh and the commands behind "Allow and run". The agent sends no other of these. */
const QUICK: ReadonlySet<string> = new Set(["plugins.call", "plugins.approvalAsk", "plugins.approve", "component.approve"]);
/** A command as one text, whatever order its keys are in. */
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
  item !== null && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item);

export class DaemonLink implements DaemonPort, PrefsPort {
  private readonly outcomeListeners = new Set<(slot: string, outcome: Final, movedFrom: string | null, print: string | null, createdAt: number | null) => void>();
  private readonly changeListeners = new Set<(bots: string[] | null, liveOnly?: boolean) => void>();
  private readonly liveListeners = new Set<(botId: string) => void>();
  private readonly dirtyListeners = new Set<(bots: string[] | null) => void>();
  private readonly waiters = new Map<string, (outcome: Final) => void>();
  private readonly followed: string[] = [];
  private componentsStamp: string | undefined;
  /** One in-flight `bots()` read shared by concurrent callers; cleared when any change arrives so no caller sees a pre-change read. */
  private botsInflight: Promise<BotView[]> | null = null;
  /** Monotonic sequence for `bots()` reads so an invalidated older read finishing late cannot roll back newer components. */
  private botsSeq = 0;
  private appliedBotsSeq = 0;
  private readonly list: Kept<BotView[]>;
  private readonly waits: Kept<WaitingView>;
  private readonly looks: Kept<DaemonLook>;
  /** By bot, the followed ones only: their streams say when a chat changed. */
  private readonly chats = new Map<string, KeptChat>();
  /** The component library's templates as the last `chat.snapshot` that carried them gave them. */
  private templates = new Map<string, string>();
  /** The library's size hints by component (about.md's `Sizes:`), kept as the templates are. */
  private sizes = new Map<string, string[]>();
  /** What each refresh under way may still be sent on (`unsendable`), by its params; `sent` once it was. */
  private readonly pinGates = new Map<string, { allowed: () => boolean; until: number; sent: boolean }>();
  /** Widget refreshes waiting for botlingd, by slot. */
  private readonly pinWaiters = new Map<string, (outcome: PinOutcome) => void>();
  private pendingBots = new Set<string>();
  /** Bots whose only news is running text (a device watching them gets it as `live` frames, not as a notice). */
  private pendingText = new Set<string>();
  private pendingList = false;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private srv: string | null = null;
  /** `state()` as devices were last told of it. */
  private toldState: "live" | "connecting" | "offline" | null = null;
  private started = false;
  private closed = false;
  private readonly abandoning: Array<Promise<unknown>> = [];
  /** The one settings change being written: only it may go out, and only while it still may (`mayNotSend`). */
  private writing: { cmd: Command; until: number; allowed: () => boolean; sent: boolean; revoked: boolean } | null = null;

  private constructor(private readonly link: FeLink, private readonly options: DaemonLinkOptions, private readonly stored: OutboxRecord[]) {
    const ms = options.keptMs ?? KEPT_MS;
    this.list = new Kept(ms);
    this.waits = new Kept(ms);
    this.looks = new Kept(ms);
    link.on((event) => this.onEvent(event));
  }

  /** Opens the link without connecting: build the gateway (it reconciles with `restored()`), then `start()`. */
  static async open(options: DaemonLinkOptions): Promise<DaemonLink> {
    const saved = await options.storage.load();
    let made: DaemonLink | undefined;
    const link = await FeLink.open({
      storage: options.storage, dial: options.dial, deviceId: REMOTE_DEVICE_ID, feVersion: FE_VERSION, clock: systemClock,
      reconnectFastMs: 1_000, reconnectFastWindowMs: 60_000,
      // A botlingd that takes no uploads refuses such a command as a malformed frame, for ever: never sent to one.
      // A settings change (`mayNotSend`) and a widget's refresh are asked about again as they are written to the socket
      // (first or again after a reconnect).
      unsendable: (cmd, views) => {
        if (isPrefs(cmd)) return made ? made.mayNotSend(cmd) : NOT_NOW;
        if (QUICK.has(cmd.type)) return made?.pinRefusal(cmd) ?? null;
        return cmd.type === "chat.send" && cmd.uploads?.length && views[WELCOME_UPLOADS] !== 1 ? NO_UPLOADS : null;
      },
      tolerate: (frame, detail) => {
        const taken = tolerateBatch(frame);
        if (taken) noteOnce(options.log, `remote: took a batch from botlingd with entry bodies this build does not know (${taken.stream}): ${detail.slice(0, 300)}`);
        else noteOnce(options.log, `remote: botlingd sent a frame this build refuses; the session ends: ${detail.slice(0, 300)}`);
        return taken;
      },
      get token() { return options.token(); },
    });
    const ours = saved.items.filter((item) => item.slot.origin === REMOTE_DEVICE_ID);
    made = new DaemonLink(link, options, ours.filter((item) => !isPrefs(item.cmd) && !QUICK.has(item.cmd.type)).map(recordOf));
    for (const item of ours) {
      // A refresh left over from before the restart is never sent late.
      if (QUICK.has(item.cmd.type)) {
        made.abandoning.push((item.outcome ? link.dismiss(item.slot) : link.giveUp(item.slot)).catch(() => undefined));
      }
      // Nor is a settings change: given up before the first connection.
      if (isPrefs(item.cmd)) {
        made.abandoning.push(link.giveUp(item.slot).then(() => link.dismiss(item.slot)).catch((error) => options.log?.(`remote: giving up a settings change failed: ${error instanceof Error ? error.message : String(error)}`)));
      }
    }
    return made;
  }

  /** Connects to botlingd (once). */
  start(): void {
    if (this.started) return;
    this.started = true;
    // What is given up is stored first, so the first connection sends none of it.
    if (this.abandoning.length) void Promise.allSettled(this.abandoning).then(() => { if (!this.closed) this.link.start(); });
    else this.link.start();
  }

  restored(): OutboxRecord[] { return this.stored.map((record) => ({ ...record })); }

  /** Whether the botlingd attached now takes `uploads`; null while none is attached. */
  uploads(): boolean | null {
    const views = this.link.views;
    return views ? views[WELCOME_UPLOADS] === 1 : null;
  }

  holds(slot: string): boolean { return this.link.pending().some((view) => view.key === slot); }

  abandon(slot: string): void {
    const item = this.link.pending().find((view) => view.key === slot);
    if (item) this.abandoning.push(this.link.giveUp(item.slot).catch((error) => this.options.log?.(`remote: giving up an approval failed: ${error instanceof Error ? error.message : String(error)}`)));
  }

  release(slot: string): void {
    const item = this.link.pending().find((view) => view.key === slot);
    if (item && (item.state === "delivered" || item.state === "not sent")) void this.link.dismiss(item.slot).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.botsInflight = null;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    await this.link.close();
  }

  state(): "live" | "connecting" | "offline" {
    const status = this.link.status;
    if (status.attached) return "live";
    return status.offline ? "offline" : "connecting";
  }

  onOutcome(listener: (slot: string, outcome: Final, movedFrom: string | null, print: string | null, createdAt: number | null) => void): () => void {
    this.outcomeListeners.add(listener);
    return () => this.outcomeListeners.delete(listener);
  }

  onChange(listener: (bots: string[] | null, liveOnly?: boolean) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  onDirty(listener: (bots: string[] | null) => void): () => void {
    this.dirtyListeners.add(listener);
    return () => this.dirtyListeners.delete(listener);
  }

  onLive(listener: (botId: string) => void): () => void {
    this.liveListeners.add(listener);
    return () => this.liveListeners.delete(listener);
  }

  /** The running segment of a followed bot's turn, as botlingd last sent it (null: none, or not followed). */
  liveText(botId: string): { turnId: string; seg: number; text: string } | null {
    const live = this.link.live(`bot:${botId}` as never);
    return live && !live.stale ? { turnId: live.view.turnId, seg: live.view.seg, text: live.view.text } : null;
  }

  bots(): Promise<BotView[]> {
    if (this.botsInflight) return this.botsInflight;
    const pending = this.botsInflight = this.readBots();
    const clear = () => { if (this.botsInflight === pending) this.botsInflight = null; };
    pending.then(clear, clear);
    return pending;
  }

  /**
   * The list without a read while botlingd has said of no change to it, else a read. It can be as far behind as the
   * stream is (botlingd writes a bot's change some 200 ms after it): what acts on a bot reads `bots()`.
   */
  listed(): Promise<BotView[]> {
    const kept = this.told() ? this.list.get() : undefined;
    return kept ? Promise.resolve(kept) : this.bots();
  }

  /** Whether changes reach the agent now: attached, and following this server's own stream. */
  private told(): boolean {
    return this.link.status.attached && this.srv !== null && this.link.cursor(`srv:${this.srv}` as never) !== null;
  }

  private async readBots(): Promise<BotView[]> {
    const seq = ++this.botsSeq;
    const since = this.list.mark();
    const have = this.componentsStamp ? { haveComponents: this.componentsStamp } : {};
    type BotsAnswer = { bots: BotView[]; componentsStamp?: string; components?: Record<string, { template?: unknown; sizes?: unknown }>; componentsUnchanged?: boolean };
    const light = this.link.views?.[WELCOME_BOTS_ONLY] === 1 ? { botsOnly: true as const } : {};
    const answer = await this.read({ type: "chat.snapshot", ...light, ...have }) as BotsAnswer;
    if (seq > this.appliedBotsSeq) {
      this.appliedBotsSeq = seq;
      // Kept with the stamp: an answer that says "unchanged" carries none. Own names only, in a Map (CS-01).
      if (!answer.componentsUnchanged && answer.components) {
        this.templates = new Map(Object.entries(answer.components).flatMap(([name, info]) => typeof info?.template === "string" ? [[name, info.template] as const] : []));
        this.sizes = new Map(Object.entries(answer.components).flatMap(([name, info]) => Array.isArray(info?.sizes)
          ? [[name, info.sizes.filter((size): size is string => typeof size === "string" && /^[1-9]x[1-9]$/.test(size)).slice(0, 16)] as const] : []));
      }
      if (answer.componentsStamp) this.componentsStamp = answer.componentsStamp;
      this.list.put(answer.bots, since);
    }
    return answer.bots;
  }

  component(name: string): string | null { return this.templates.get(name) ?? null; }

  componentSizes(name: string): string[] { return this.sizes.get(name) ?? []; }

  async pinAction(botId: string, action: PinAction, limits: ActLimits): Promise<PinOutcome> {
    const server = this.link.server;
    // The server's own stream, not the bot's: a slow plugin never holds up a message to the bot.
    const outcome = await this.quick(`srv:${server}` as Target, { type: "plugins.call", name: BOARD_PLUGIN, method: "action", params: { botId, action }, from: "chat" }, limits);
    return outcome.ok ? { ok: true, result: (outcome.result as { result?: unknown } | undefined)?.result } : outcome;
  }

  ownCommand(command: AllowCommand, limits: ActLimits): Promise<PinOutcome> {
    return this.quick(`bot:${command.botId}` as Target, command, limits);
  }

  /** A command that is only worth sending now: given up after `limits.lifeMs`, never kept for later or journaled. */
  private async quick(target: Target, cmd: Command, limits: ActLimits): Promise<PinOutcome> {
    if (!this.link.status.attached || !this.link.server) return { ok: false, code: "unavailable" };
    if (!limits.allowed()) return { ok: false, code: "revoked" };
    const gateKey = canonical(cmd);
    const gate = { allowed: limits.allowed, until: Date.now() + limits.lifeMs, sent: false };
    this.pinGates.set(gateKey, gate);
    try {
      const item = await this.link.submit(target, cmd);
      const outcome = item.outcome ? this.pinDone(item) : await new Promise<PinOutcome>((resolve) => {
        const key = slotKey(item.slot);
        const life = setTimeout(() => {
          this.pinWaiters.delete(key);
          void this.link.giveUp(item.slot).catch(() => undefined);
          // Once written to the socket botlingd may have it, and giving up does not take it back.
          resolve({ ok: false, code: gate.sent ? "unconfirmed" : "unavailable" });
        }, limits.lifeMs);
        life.unref?.();
        this.pinWaiters.set(key, (done) => { clearTimeout(life); resolve(done); });
      });
      if (outcome.ok || gate.sent) return outcome;
      return { ok: false, code: limits.allowed() ? "unavailable" : "revoked" };
    } finally {
      this.pinGates.delete(gateKey);
    }
  }

  /** Why a refresh may not be written now (null: it may): no longer asked for, too late, or the device may not any more. */
  private pinRefusal(cmd: Command): string | null {
    const gate = this.pinGates.get(canonical(cmd));
    if (!gate || Date.now() >= gate.until || !gate.allowed()) return "a widget refresh that may not be sent any more";
    gate.sent = true;
    return null;
  }

  /** A refresh's outcome, taken off the outbox: nothing keeps it (no journal, never asked again). */
  private pinDone(item: OutboxItem): PinOutcome {
    void this.link.dismiss(item.slot).catch(() => undefined);
    const outcome = item.outcome!;
    // Only that it ran or not: a refusal's words may name files of the computer's.
    return outcome.kind === "applied" ? { ok: true, result: outcome.result } : { ok: false, code: "refused" };
  }

  async waiting(): Promise<WaitingView> {
    return this.keptRead(this.waits, async () => await this.read({ type: "waiting.list" }) as WaitingView);
  }

  private async keptRead<T>(kept: Kept<T>, read: () => Promise<T>, now = false): Promise<T> {
    const held = !now && this.told() ? kept.get() : undefined;
    if (held !== undefined) return held;
    const since = kept.mark();
    const value = await read();
    kept.put(value, since);
    return value;
  }

  async chat(botId: string, now = false): Promise<DaemonChat> {
    this.follow(botId);
    return this.peek(botId, now);
  }

  /** `chat` without the follow (a device reading ahead). */
  async peek(botId: string, now = false): Promise<DaemonChat> {
    const chat = await this.openChat(botId, now);
    const data = chat.pluginData;
    const board = data && Object.hasOwn(data, BOARD_PLUGIN) ? data[BOARD_PLUGIN] : undefined;
    return { messages: chat.messages, running: chat.running, live: chat.live, ...(chat.history ? { history: chat.history } : {}), ...(chat.heads ? { heads: chat.heads } : {}), ...(board ? { board } : {}) };
  }

  async look(now = false): Promise<DaemonLook> {
    return this.keptRead(this.looks, async () => {
      const settings = await this.read({ type: "settings.get" }) as { pinnedBots?: string[]; idleBots?: string[]; botColors?: DaemonLook["colors"] };
      return { pinned: settings.pinnedBots ?? [], colors: settings.botColors ?? {}, ...(settings.idleBots ? { idle: settings.idleBots } : {}) };
    }, now);
  }

  /**
   * A bot's chat as `chat.open` gives it. A followed chat that its stream says nothing of is not read; read again, a
   * botlingd that can leaves out the lines the agent already holds. `now` reads whatever is kept.
   */
  private async openChat(botId: string, now = false): Promise<ChatSnapshot> {
    const kept = this.chats.get(botId);
    const synced = () => this.link.status.attached && this.link.cursor(`bot:${botId}` as never) !== null;
    const held = !now && kept && synced() ? kept.answer.get() : undefined;
    if (held) return held;
    const since = kept?.answer.mark() ?? 0;
    const chat = kept ? await this.readHeld(botId, kept) : await this.read({ type: "chat.open", botId }) as ChatSnapshot;
    if (synced()) kept?.answer.put(chat, since);
    return chat;
  }

  private async readHeld(botId: string, kept: KeptChat): Promise<ChatSnapshot> {
    if (this.link.views?.[WELCOME_HELD_LINES] !== 1) return await this.read({ type: "chat.open", botId }) as ChatSnapshot;
    // Only the keys sent are matched: botlingd sends a line whose key was left out, so it must not count as held.
    const held = new Map([...kept.lines].slice(-HAVE_KEYS));
    let answer = await this.read({ type: "chat.open", botId, have: [...held.keys()] }) as ChatSnapshot;
    let lines = rebuilt(answer, held);
    // A key that stands for no line held: the whole page.
    if (!lines) {
      answer = await this.read({ type: "chat.open", botId, have: [] }) as ChatSnapshot;
      lines = rebuilt(answer, new Map());
      if (!lines) throw new Error("botlingd's chat lines do not match their keys");
    }
    kept.lines = lines.byKey;
    const { lineKeys: _keys, ...chat } = answer;
    return { ...chat, messages: lines.messages };
  }

  /**
   * Not followed: reading a waiting question's options must not push a device's open chat out of the followed few.
   * Always read now: a mark and an answer act on it.
   */
  async lines(botId: string): Promise<MessageView[]> {
    return (await this.openChat(botId, true)).messages;
  }

  /** Not followed, like `lines`; only shown, so a kept chat does. */
  async cardLines(botId: string): Promise<MessageView[]> { return (await this.openChat(botId)).messages; }

  /** Not followed, like `lines`. */
  async lastSaid(botId: string): Promise<string | null> {
    const chat = await this.openChat(botId);
    for (let i = chat.messages.length - 1; i >= 0; i--) {
      const message = chat.messages[i]!;
      if ((message.role === "user" || message.role === "bot") && message.text.trim()) return message.text;
    }
    return null;
  }

  /** Not followed, like `lines`. */
  async worker(botId: string, workerId: string): Promise<DaemonWorker | null> {
    try {
      return (await this.read({ type: "subagent.view", botId, subagentId: workerId }) as { subagent: DaemonWorker }).subagent;
    } catch (error) {
      if ((error as { wire?: { code?: string } }).wire?.code === "not_found") return null;
      throw error;
    }
  }

  /** The worker's own last step: words the owner queued for it (shown last, `queued`) are not its step. */
  async lastStep(botId: string, workerId: string): Promise<string | null> {
    const view = await this.read({ type: "subagent.view", botId, subagentId: workerId }) as { subagent: { steps: Array<{ title: string; queued?: boolean }> } };
    return lastOwnStep(view.subagent.steps);
  }

  /** Whether the botlingd attached now takes `chat.search`; null while none is attached. */
  searches(): boolean | null {
    const views = this.link.views;
    return views ? views[WELCOME_CHAT_SEARCH] === 1 : null;
  }

  async search(botIds: string[], query: string, limit: number, key: string): Promise<ResultOf<"chat.search"> | null> {
    if (!this.searches()) return null;
    return await this.read({ type: "chat.search", botIds, query, limit, key }) as ResultOf<"chat.search">;
  }

  /** Not followed: a page of older lines asks nothing new of the stream (the open chat is followed by its own read). */
  async older(botId: string, before: string): Promise<{ messages: MessageView[]; more: boolean } | null> {
    try {
      const page = await this.read({ type: "chat.history", botId, before, bytes: OLDER_BYTES }) as { messages: MessageView[]; hasMore: boolean };
      return { messages: page.messages, more: page.hasMore };
    } catch (error) {
      if ((error as { wire?: { code?: string } }).wire?.code === "not_found") return null;
      throw error;
    }
  }

  /** A chart's stored HTML by the line that names it (botlingd checks its line, offline policy and size), or null. */
  async htmlRender(botId: string, messageId: string, renderId: string): Promise<string | null | { tooLarge: true }> {
    const answer = await this.read({ type: "chat.htmlRender", botId, messageId, renderId }) as { html: string | null; split?: unknown };
    // A document given in parts is far past a device's one frame: not fetched.
    if (answer.split !== undefined) return { tooLarge: true };
    const html = typeof answer.html === "string" ? Buffer.from(answer.html, "base64").toString("utf8") : null;
    // Data files are read on this computer only: a device gets the same answer as for a document too big for it.
    return html?.includes(DATA_MANIFEST) ? { tooLarge: true } : html;
  }

  /** botlingd's own `chat.read`: the bot's unread count goes to 0 (the same value again changes nothing). */
  async markRead(botId: string): Promise<void> {
    await this.read({ type: "chat.read", botId });
    this.botsInflight = null;
    // Its `bot.updated` follows; a list read before that must not show it unread.
    this.list.patch((bots) => bots.map((bot) => bot.id === botId && bot.unread ? { ...bot, unread: 0 } : bot));
  }

  async botSettings(botId: string): Promise<BotSettingsView> {
    return await this.read({ type: "bot.settings", botId }) as BotSettingsView;
  }

  async engineModels(botId: string, engine: RemoteEngine): Promise<ModelDiscovery> {
    return await this.read({ type: "engine.models", botId, engine }) as ModelDiscovery;
  }

  /**
   * A settings change (prefs.ts): botlingd takes it only as an outbox slot. Submitted only while connected, given up
   * after `lifeMs` (never sent after that) and dropped from the outbox once it has an outcome. Given up after it went
   * out, it is `unconfirmed`: botlingd may still apply it.
   */
  async write(command: PrefsCommand, allowed: () => boolean): Promise<Final> {
    const nothing = (message: string): Final => ({ state: "failed", error: { code: "unavailable", message } });
    const revoked: Final = { state: "failed", error: { code: "revoked", message: "This device is no longer paired with this host." } };
    const server = this.link.server;
    if (!this.link.status.attached || !server) return nothing("The Botling server is not connected; nothing was sent.");
    const target = (command.type === "settings.set" ? `srv:${server}` : `bot:${command.botId}`) as Target;
    if (!allowed()) return revoked;
    const lifeMs = this.options.prefsLifeMs ?? PREFS_LIFE_MS;
    const writing = this.writing = { cmd: command, until: Date.now() + lifeMs, allowed, sent: false, revoked: false };
    try {
      const item = await this.link.submit(target, command);
      const key = slotKey(item.slot);
      let gaveUp = false;
      // Already set aside as it went out (`mayNotSend`): the outbox holds the outcome, or is about to tell it.
      const held = this.link.pending().find((view) => view.key === key);
      const outcome = held?.state === "not sent" ? nothing("Nothing was sent.") : await new Promise<Final>((resolve) => {
        // Writes go one at a time (gateway.ts), so every settings item here is this one, also if botlingd moved its slot.
        const giveUp = () => Promise.all(this.link.pending().filter((view) => isPrefs(view.cmd)).map((view) => this.link.giveUp(view.slot)));
        const life = setTimeout(() => { gaveUp = true; void giveUp().catch(() => { this.waiters.delete(key); resolve(nothing("Botling did not answer in time.")); }); }, lifeMs);
        life.unref?.();
        this.waiters.set(key, (final) => { clearTimeout(life); resolve(final); });
      });
      for (const view of this.link.pending()) if (isPrefs(view.cmd)) await this.link.dismiss(view.slot).catch(() => undefined);
      if (outcome.state === "done") return outcome;
      if (writing.sent && (gaveUp || writing.revoked || Date.now() > writing.until)) {
        return { state: "failed", error: { code: "unconfirmed", message: "It was sent; no answer came." } };
      }
      return writing.revoked ? revoked : outcome;
    } finally {
      this.writing = null;
      // Whatever came of it, the values are read again (the next write checks against them).
      this.looks.drop();
      this.list.drop();
      if (command.type === "heads.answerWith") this.chats.get(command.botId)?.answer.drop();
    }
  }

  /**
   * Asked by the link right before it sends a settings change, also on a reconnect: only the change being written now, in
   * its life and while still allowed. Anything else (one left by a stopped agent too) is set aside, never sent.
   */
  private mayNotSend(cmd: Command): string | null {
    const writing = this.writing;
    if (!writing || writing.cmd !== cmd || Date.now() > writing.until) return NOT_NOW;
    let allowed = false;
    try { allowed = writing.allowed(); } catch { /* fail closed */ }
    if (!allowed) { writing.revoked = true; return NOT_NOW; }
    writing.sent = true;
    return null;
  }

  private async read(cmd: Command): Promise<unknown> {
    if (!this.link.status.attached) throw new Error("botlingd is not connected");
    return this.link.request(cmd);
  }

  /**
   * Follows a bot's stream (its cursor is the basis of an answer; its entries are change notices), newest few only: the
   * oldest is let go past `FOLLOW_LIMIT`. One already followed is only moved up (no new subscription, no snapshot).
   */
  follow(botId: string): void {
    const at = this.followed.indexOf(botId);
    if (at >= 0) this.followed.splice(at, 1);
    this.followed.push(botId);
    if (!this.chats.has(botId)) this.chats.set(botId, { answer: new Kept(this.options.keptMs ?? KEPT_MS), lines: new Map() });
    this.link.subscribe(`bot:${botId}` as never);
    while (this.followed.length > FOLLOW_LIMIT) {
      const old = this.followed.shift()!;
      this.chats.delete(old);
      this.link.unsubscribe(`bot:${old}` as never);
    }
  }

  async act(action: RemoteAction, stored: (slot: string) => void, limits?: ActLimits): Promise<DaemonOutcome> {
    if (!this.link.status.attached) return { state: "failed", error: { code: "unavailable", message: "The Botling server is not connected; nothing was sent." } };
    if (action.op === "chat.send" && action.uploads?.length && !this.uploads()) {
      return { state: "failed", error: { code: "uploads_unsupported", message: `${NO_UPLOADS}; nothing was sent.` } };
    }
    const target = `bot:${action.botId}` as Target;
    let basis: { logId: string; seq: number } | undefined;
    if (action.op === "chat.choose" || action.op === "chat.answer") {
      this.follow(action.botId);
      basis = await this.cursorOf(target);
      if (!basis) return { state: "failed", error: { code: "unavailable", message: "The chat is not loaded yet; nothing was sent." } };
    }
    if (limits && !limits.allowed()) return { state: "failed", error: { code: "revoked", message: "This device is no longer paired with this host." } };
    const item = await this.link.submit(target, commandOf(action), basis as never);
    // Durable now, and nothing from botlingd can have come in since (no I/O between the write and this line).
    const key = slotKey(item.slot);
    stored(key);
    if (item.outcome) return finalOf(item);
    return new Promise<DaemonOutcome>((resolve) => {
      // Given up, it has an outcome (`skipped`): the journal and this waiter hear it as any other.
      const life = limits ? setTimeout(() => { void this.link.giveUp(item.slot).catch(() => undefined); }, limits.lifeMs) : null;
      life?.unref?.();
      const timer = setTimeout(() => { this.waiters.delete(key); resolve({ state: "pending", slot: key }); }, this.options.outcomeWaitMs ?? OUTCOME_WAIT_MS);
      timer.unref?.();
      this.waiters.set(key, (outcome) => { clearTimeout(timer); if (life) clearTimeout(life); resolve(outcome); });
    });
  }

  private async cursorOf(target: Target): Promise<{ logId: string; seq: number } | undefined> {
    for (let i = 0; i < 50; i++) {
      const cursor = this.link.cursor(target as never);
      if (cursor) return { logId: cursor.logId, seq: cursor.seq };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return undefined;
  }

  private onEvent(event: FeLinkEvent): void {
    if (event.type === "outcome") {
      if (!event.item.outcome) return;
      if (QUICK.has(event.item.cmd.type)) {
        const slot = slotKey(event.item.slot);
        const waiter = this.pinWaiters.get(slot);
        this.pinWaiters.delete(slot);
        const done = this.pinDone(event.item);
        waiter?.(done);
        return;
      }
      const key = slotKey(event.item.slot);
      const outcome = finalOf(event.item);
      const movedFrom = event.item.movedFrom ? slotKey(event.item.movedFrom) : null;
      // The journal first (the listeners write it synchronously), then the waiter; the gateway releases the item.
      const action = actionOf(event.item.cmd);
      const print = action ? actionPrint(action) : null;
      for (const listener of this.outcomeListeners) listener(key, outcome, movedFrom, print, event.item.createdAt);
      const waiter = this.waiters.get(key) ?? (movedFrom ? this.waiters.get(movedFrom) : undefined);
      if (waiter) { this.waiters.delete(key); if (movedFrom) this.waiters.delete(movedFrom); waiter(outcome); }
      return;
    }
    if (event.type === "attached") {
      // Another session: what changed in between is not all told.
      this.list.drop();
      this.waits.drop();
      this.looks.drop();
      for (const chat of this.chats.values()) { chat.answer.drop(); chat.lines.clear(); }
      return;
    }
    if (event.type === "state") {
      const server = this.link.server;
      if (server && server !== this.srv) {
        this.srv = server;
        this.link.subscribe(`srv:${server}` as never);
      }
      // The link goes to "catching up" and back around what it is sent: only botlingd coming or going is news.
      const now = this.state();
      if (now !== this.toldState) { this.toldState = now; this.notice(null); }
      return;
    }
    if (event.type === "live" && event.view && !event.stale && event.stream.startsWith("bot:")) {
      const botId = event.stream.slice(4);
      this.chats.get(botId)?.answer.drop();
      this.notice([botId], true);
      for (const listener of this.liveListeners) listener(botId);
      return;
    }
    const stream = event.type === "entries" ? event.stream : event.type === "snap" ? event.snap.stream : event.type === "reset" ? event.reset.stream
      : event.type === "live" ? event.stream : null;
    if (!stream) return;
    if (stream.startsWith("bot:")) {
      this.botsInflight = null;
      this.chats.get(stream.slice(4))?.answer.drop();
      this.notice([stream.slice(4)]);
    } else if (stream.startsWith("srv:")) {
      this.botsInflight = null;
      if (event.type === "entries") this.onServerEntries(event.entries);
      else {
        this.list.drop();
        this.waits.drop();
        this.looks.drop();
        this.notice(null);
      }
    }
  }

  /** This server's own rows: a bot's new view takes its place in the kept list; the rest says what to read again. */
  private onServerEntries(entries: ReadonlyArray<{ kind: string; body: unknown }>): void {
    const changed: string[] = [];
    let other = false;
    for (const entry of entries) {
      const bot = entry.kind === "bot.updated" ? botOfBody(entry.body) : null;
      if (bot) {
        this.list.patch((bots) => withBot(bots, bot));
        changed.push(bot.id);
        continue;
      }
      other = true;
      // A removal, a view this build cannot read, the library's templates (read with the list): read the list again.
      if (entry.kind === "bot.removed" || entry.kind === "bot.updated" || entry.kind === "components.updated") this.list.drop();
      if (entry.kind === "waiting.updated") this.waits.drop();
      if (entry.kind === "settings.updated") this.looks.drop();
    }
    if (changed.length) this.notice(changed);
    if (other) this.notice(null);
  }

  private notice(bots: string[] | null, textOnly = false): void {
    if (!textOnly) for (const listener of this.dirtyListeners) listener(bots);
    if (bots === null) this.pendingList = true;
    else for (const bot of bots) (textOnly ? this.pendingText : this.pendingBots).add(bot);
    if (this.noticeTimer) return;
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      const list = this.pendingList;
      const changed = [...this.pendingBots];
      const textOnly = [...this.pendingText].filter((bot) => !this.pendingBots.has(bot));
      this.pendingList = false;
      this.pendingBots = new Set();
      this.pendingText = new Set();
      for (const listener of this.changeListeners) {
        if (list) listener(null);
        if (changed.length) listener(changed);
        if (textOnly.length) listener(textOnly, true);
      }
    }, NOTICE_MS);
    this.noticeTimer.unref?.();
  }
}

const PROTOCOL_KINDS: ReadonlySet<string> = new Set(ProtocolEntryEvent.options.map((option) => option.shape.type.value));

/** An entry with its envelope checked as `Entry` does, its body only as an object (a contract body is not read). */
const LooseEntry = z.strictObject({
  stream: StreamId, logId: LogId, seq: Seq.min(1), hlc: Hlc,
  kind: z.string().min(1).max(64).refine((kind) => ENTRY_KINDS.has(kind), { message: "unknown entry kind" }),
  body: z.record(z.string(), z.unknown()), slot: Slot.optional(), hash: EntryHash,
});
const LooseBatch = z.strictObject({
  t: z.literal("batch"), stream: StreamId, logId: LogId, from: Seq.min(1), to: Seq.min(1), prevHash: EntryHash,
  entries: z.array(LooseEntry).min(1).max(BATCH_ENTRIES_LIMIT), more: z.boolean(),
});

const textDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * A `batch` this build's check refused, taken when its only faults are in contract event bodies (another build's
 * fields or values): the envelope, the batch's cover and order, and every protocol entry (command outcomes and skips,
 * which the link reads) are checked in full. Anything else, or any other message, is null (the session ends).
 */
export function tolerateBatch(frame: string | Uint8Array): (Message & { t: "batch" }) | null {
  let value: unknown;
  try { value = JSON.parse(typeof frame === "string" ? frame : textDecoder.decode(frame)); } catch { return null; }
  const parsed = LooseBatch.safeParse(value);
  if (!parsed.success) return null;
  const batch = parsed.data;
  if (batch.to - batch.from + 1 !== batch.entries.length) return null;
  for (const [index, entry] of batch.entries.entries()) {
    if (entry.stream !== batch.stream || entry.logId !== batch.logId || entry.seq !== batch.from + index) return null;
    if ("type" in entry.body) return null;
    if (PROTOCOL_KINDS.has(entry.kind) && !Entry.safeParse(entry).success) return null;
  }
  return batch as unknown as Message & { t: "batch" };
}

const noted = new Set<string>();
/** One log line per distinct text (a refused frame repeats once a second while botlingd keeps sending it). */
function noteOnce(log: ((text: string) => void) | undefined, text: string): void {
  const line = text.replace(/[\u0000-\u001f\u007f]/g, " ");
  if (!log || noted.has(line) || noted.size > 200) return;
  noted.add(line);
  log(line);
}

/** The page's lines in order from those sent and those held, by the server's keys; null when one is in neither. */
function rebuilt(answer: ChatSnapshot, held: Map<string, MessageView>): { messages: MessageView[]; byKey: Map<string, MessageView> } | null {
  const keys = answer.lineKeys;
  if (!keys) return { messages: answer.messages, byKey: new Map() };
  const byKey = new Map<string, MessageView>();
  const messages: MessageView[] = [];
  let sent = 0;
  for (const key of keys) {
    // Sent lines come in the page's order, the held ones left out.
    const line = held.get(key) ?? answer.messages[sent++];
    if (!line) return null;
    byKey.set(key, line);
    messages.push(line);
  }
  return sent === answer.messages.length ? { messages, byKey } : null;
}

const NOT_NOW = "this settings change may not be sent now";

const isPrefs = (cmd: Command): boolean => cmd.type === "settings.set" || cmd.type === "bot.configure" || cmd.type === "heads.answerWith";

function recordOf(item: OutboxItem): OutboxRecord {
  const action = actionOf(item.cmd);
  return {
    slot: slotKey(item.slot), movedFrom: item.movedFrom ? slotKey(item.movedFrom) : null,
    print: action ? actionPrint(action) : null, outcome: item.outcome ? finalOf(item) : null, createdAt: item.createdAt, n: item.slot.n,
  };
}

export function finalOf(item: OutboxItem): Final {
  const outcome = item.outcome!;
  const answers = item.cmd.type === "chat.answer" || item.cmd.type === "chat.choose";
  if (outcome.kind === "applied") {
    // Words or a pick the core did not take (the question closed meanwhile): not done, so they are not lost.
    if (answers && (outcome.result as { accepted?: unknown } | undefined)?.accepted === false) {
      return { state: "failed", error: { code: "already_answered", message: "This question was already answered." } };
    }
    const result = outcome.result as { messageId?: unknown } | undefined;
    // chat.send's result names the reply line (server/intents/handlers.ts); the user's own line carries the slot.
    return { state: "done", ...(item.cmd.type === "chat.send" && typeof result?.messageId === "string" ? { replyId: result.messageId } : {}) };
  }
  // A stop for a turn that ended is refused `changed`: nothing is wrong, there was nothing left to stop.
  if (outcome.kind === "refused" && item.cmd.type === "turn.stop" && outcome.reason === "changed") return { state: "failed", error: { code: "finished", message: "That reply already finished." } };
  // Answered on the computer or by another device first.
  if (answers && outcome.kind === "refused" && outcome.reason === "changed" && outcome.detail?.endsWith("is closed")) return { state: "failed", error: { code: "already_answered", message: "This question was already answered." } };
  if (item.cmd.type === "chat.choose" && outcome.kind === "skipped") return { state: "failed", error: { code: "unavailable", message: "Botling did not answer in time; it will not be sent again. See the card in the chat." } };
  if (item.unsendable === NO_UPLOADS) return { state: "failed", error: { code: "uploads_unsupported", message: `${NO_UPLOADS}; nothing was sent.` } };
  if (outcome.kind === "refused") return { state: "failed", error: { code: "forbidden", message: (outcome.detail ?? `Refused (${outcome.reason}).`).slice(0, 400) } };
  return { state: "failed", error: { code: "unavailable", message: `Not done (${outcome.kind}).` } };
}

/** A worker's last step of its own: the newest step that is not the owner's words still queued for it (null: none). */
export function lastOwnStep(steps: ReadonlyArray<{ title: string; queued?: boolean }>): string | null {
  for (let i = steps.length - 1; i >= 0; i--) if (!steps[i]!.queued) return steps[i]!.title;
  return null;
}
