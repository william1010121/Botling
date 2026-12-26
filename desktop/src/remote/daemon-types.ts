// The gateway's side of botlingd: what it asks and what it gets (daemon-port.ts implements it; unit tests fake it).
import type { WaitRow } from "../contract/waits";
import type { BotView, Command, HeadsView, MessageView, WaitingView, StepView, SubagentView, ResultOf } from "../contract";
import type { RemoteAction } from "./action";
import type { PrefsPort } from "./prefs";
import type { RemoteError } from "./wire";
import type { PinAction, PinOutcome } from "./widgets";

/** What an action came to at botlingd: applied (with the reply line's id for a message), refused, or not known yet. */
export type DaemonOutcome =
  | { state: "done"; replyId?: string }
  | { state: "failed"; error: RemoteError }
  | { state: "pending"; slot: string };

/** The chat as botlingd's `chat.open` gives it (the fields this gateway reads). */
export interface DaemonChat {
  messages: MessageView[];
  running: { turnId: string; messageId: string } | null;
  live: StepView[];
  history?: { hasMore: boolean };
  /** A bot with two heads: its engines and who new messages go to (`heads`, core/bot/views.ts). */
  heads?: Pick<HeadsView, "engines" | "answerWith">;
  /** botling.board's `chat.pluginData`: the bot's pinned widgets (widgets.ts copies what may go). */
  board?: unknown;
}

/** What `work.read` takes of a worker's view. */
export type DaemonWorker = Pick<SubagentView, "status" | "prompt" | "result" | "steps">;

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

/** The computer's own commands behind "Allow and run" (allow.ts). */
export type AllowCommand = Extract<Command, { type: "plugins.approvalAsk" | "plugins.approve" | "component.approve" }>;

/** The gateway's only way to botlingd (daemon-port.ts over the local socket; a fake in unit tests). */
export interface DaemonPort extends Partial<PrefsPort> {
  state(): "live" | "connecting" | "offline";
  bots(): Promise<BotView[]>;
  /**
   * The list as botlingd last told it, without a read while it has said of no change (daemon-port.ts); an unchanged bot
   * is the same object as before. For what only shows or notifies; absent: `bots()` for all.
   */
  listed?(): Promise<BotView[]>;
  waiting(): Promise<WaitingView>;
  /** A bot's recent chat, followed. A chat botlingd has said nothing new of is not read again, unless `now`. */
  chat(botId: string, now?: boolean): Promise<DaemonChat>;
  /** A page of lines before line `before` (botlingd's `chat.history`), oldest first; null: that line is not in the chat. */
  older(botId: string, before: string): Promise<{ messages: MessageView[]; more: boolean } | null>;
  /** `chat.search` over these bots; null: the botlingd attached cannot. */
  search(botIds: string[], query: string, limit: number, key: string): Promise<ResultOf<"chat.search"> | null>;
  /** Whether the botlingd attached now takes `chat.search`; null while none is attached. */
  searches?(): boolean | null;
  /** A worker's own view (botlingd's `subagent.view`); null: the bot has no such worker. */
  worker(botId: string, workerId: string): Promise<DaemonWorker | null>;
  /** A bot's running work with its progress (botlingd's `waits.view`); absent: this port reads none. */
  waitRows?(botId: string): Promise<WaitRow[]>;
  /** A chart's stored HTML (botlingd's `chat.htmlRender`, by the line that names it), or null when botlingd has none. */
  htmlRender(botId: string, messageId: string, renderId: string): Promise<string | null | { tooLarge: true }>;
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
  /** The same news as `onChange` as it arrives, not gathered (running text aside): what a push goes by. */
  onDirty?(listener: (bots: string[] | null) => void): () => void;
  /** Called when a followed bot's running text grew (absent: this port sends no running text). */
  onLive?(listener: (botId: string) => void): () => void;
  /** That bot's running segment now (the turn's text since its last step). */
  liveText?(botId: string): { turnId: string; seg: number; text: string } | null;
  /** Whether botlingd takes `uploads` now; null while it is not connected (absent: never). */
  uploads?(): boolean | null;
  /** Keeps change notices coming for a bot (bounded: the newest few followed). Only for a bot a device was checked for. */
  follow(botId: string): void;
  /**
   * The chat as `chat` reads it, followed by none: a device's read ahead of a tap must not take a followed place from the
   * chats on screen (absent: this port offers no reading ahead).
   */
  peek?(botId: string): Promise<DaemonChat>;
  /** The desktop's left column look (settings.json, read only): pinned bot ids, and each bot's settled face colour. */
  /** `now`: read now, for the change that writes the whole pinned or Idle list back. */
  look(now?: boolean): Promise<DaemonLook>;
  /** A component's template from the library as `bots()` last read it; null: there is none. */
  component(name: string): string | null;
  /** Its size hints (about.md's `Sizes:`), as read with the template. */
  componentSizes(name: string): string[];
  /** botling.board's ↻ or "shown" (widgets.ts), given up after `limits.lifeMs`; nothing while botlingd is away. */
  pinAction(botId: string, action: PinAction, limits: ActLimits): Promise<PinOutcome>;
  /** One of allow.ts's commands, given up after `limits.lifeMs`; nothing while botlingd is away. */
  ownCommand(command: AllowCommand, limits: ActLimits): Promise<PinOutcome>;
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
