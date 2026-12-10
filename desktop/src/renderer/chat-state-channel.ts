import { switchPerf, type SwitchTrace } from "../../../Web/src/switch-perf";
import type { ChatState, StatePatch } from "../../../Web/src/types";
import type { FrameExtras } from "./payload";
import type { ShellMessage } from "./chat-frame/protocol";

export interface ChatPacket {
  state: ChatState;
  extras: FrameExtras;
  libraryVersion: number;
  resyncs: number;
  traceId?: string;
  switchTrace?: SwitchTrace;
}

/** Batches business updates before building/serializing them. Ready/resync bypass the timer. */
export class ChatStateChannel {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private last: ChatPacket | undefined;
  private revision = 0;
  private shownBot: string | undefined;
  private sentSwitch: string | undefined;
  private messages = new Map<string, string>();
  constructor(private build: () => ChatPacket | null, private send: (message: ShellMessage) => void) {}

  update = (botId?: string, trace?: SwitchTrace) => {
    const switched = botId !== this.shownBot;
    this.shownBot = botId;
    if (trace && botId && trace.id !== this.sentSwitch) switchPerf("chat.schedule", trace, botId, { immediate: switched });
    if (switched) this.flush();
    else this.schedule();
  };

  schedule = () => {
    if (this.timer === undefined) this.timer = setTimeout(() => this.flush(), 32);
  };
  reset = () => {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.last = undefined;
    this.messages.clear();
  };
  flush = (full = false) => {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const started = performance.now();
    const packet = this.build();
    if (!packet) return;
    const { state, extras, traceId } = packet;
    const previous = this.last;
    const trace = packet.switchTrace?.id === this.sentSwitch ? undefined : packet.switchTrace;
    const beforeStringify = trace ? performance.now() : 0;
    const next = new Map(state.messages.map(message => [message.id, JSON.stringify(message)]));
    const stringifyMs = trace ? performance.now() - beforeStringify : 0;
    const revision = this.revision + 1;
    if (full || !previous || previous.state.botID !== state.botID || previous.resyncs !== packet.resyncs) {
      this.send({ botling: "state", state, extras, traceId, switchTrace: trace, revision });
    } else {
      const { messages: _messages, components: _components, ...base } = state;
      const { messages: _oldMessages, components: _oldComponents, ...oldBase } = previous.state;
      const patch: StatePatch = { order: state.messages.map(message => message.id),
        changed: state.messages.filter(message => next.get(message.id) !== this.messages.get(message.id)) };
      if (JSON.stringify(base) !== JSON.stringify(oldBase)) patch.base = base;
      if (packet.libraryVersion !== previous.libraryVersion) patch.components = state.components;
      if (!patch.changed.length && !patch.base && !patch.components
        && JSON.stringify(patch.order) === JSON.stringify(previous.state.messages.map(message => message.id))
        && JSON.stringify(extras) === JSON.stringify(previous.extras)) return;
      this.send({ botling: "stateDelta", botID: state.botID, baseRevision: this.revision, revision,
        patch, extras, traceId, switchTrace: trace });
    }
    if (trace) {
      this.sentSwitch = trace.id;
      switchPerf("chat.flush", trace, state.botID, { stringifyMs: Math.round(stringifyMs),
        totalMs: Math.round(performance.now() - started), msgCount: state.messages.length });
    }
    this.revision = revision;
    this.last = packet;
    this.messages = next;
  };
}
