// What the renderer holds, kept in main: the bot list and one ChatView per bot, folded with the renderer's own reducer
// (contract/workspace-view.ts `apply`) over every event that leaves, under one epoch and a gapless seq (as
// RendererAdapter does for botlingd). Every envelope is checked with `EventEnvelope` before it leaves: one the renderer
// would refuse is dropped and takes no seq, so the seq stays gapless.
import { EventEnvelope, PROTOCOL_VERSION, type BotView, type Event } from "../../contract";
import { apply, type ChatView, type WorkspaceView } from "../../contract/workspace-view";
import { randomEpoch } from "../adapter-types";

export interface MirrorOptions {
  emit: (envelope: EventEnvelope) => void;
  audit: (text: string) => void;
  newEpoch?: () => string;
}

const EMPTY_WAITING = { items: [], doing: {} };

export class Mirror {
  epoch: string;
  seq = 0;
  bots: BotView[] = [];
  readonly chats = new Map<string, ChatView>();
  /** A snapshot was answered: the renderer holds this epoch, so changes go out as events from now on. */
  served = false;

  constructor(private readonly options: MirrorOptions) {
    this.epoch = (options.newEpoch ?? randomEpoch)();
  }

  /** Sends one event (checked, numbered, folded into the mirror); false when it was refused and dropped. */
  emit(event: Event): boolean {
    const checked = EventEnvelope.safeParse({ v: PROTOCOL_VERSION, epoch: this.epoch, seq: this.seq + 1, event });
    if (!checked.success) {
      this.options.audit(`v5 adapter dropped an event the renderer would refuse: ${event.type}`);
      return false;
    }
    this.seq += 1;
    this.fold(checked.data.event);
    this.options.emit(checked.data);
    return true;
  }

  /** A new epoch (Core v5 came back, or the mirror may be wrong): one harmless `core.swap{null}` makes the renderer resync. */
  bumpEpoch(): void {
    this.epoch = (this.options.newEpoch ?? randomEpoch)();
    this.seq = 0;
    this.emit({ type: "core.swap", phase: null });
  }

  /** Sets a chat without an event: only for a chat the renderer has not been given yet (its first load). */
  setChat(botId: string, chat: ChatView): void {
    this.chats.set(botId, chat);
  }

  dropChat(botId: string): void {
    this.chats.delete(botId);
  }

  /** Sets the list without events: only before the first snapshot is answered. */
  setBots(bots: BotView[]): void {
    this.bots = bots;
  }

  private fold(event: Event): void {
    const botId = "botId" in event && typeof event.botId === "string" ? event.botId : null;
    const chat = botId ? this.chats.get(botId) ?? null : null;
    const view = apply(this.workspace(chat), event);
    this.bots = view.bots;
    if (botId && chat && view.chat) this.chats.set(botId, view.chat);
    if (event.type === "bot.removed") this.chats.delete(event.botId);
  }

  private workspace(chat: ChatView | null): WorkspaceView {
    return {
      ready: true, bots: this.bots, imported: null, chat, subagent: null, resyncs: 0, components: {},
      plugins: null, settings: null, waiting: EMPTY_WAITING,
    };
  }
}
