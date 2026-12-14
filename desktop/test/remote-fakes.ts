// A scripted botlingd for remote v1's gateway tests (the real one is in remote-daemon.test.ts): bots, waiting items and
// chats held in memory; actions recorded; outcomes given at once, or held back to test `pending` receipts.
import type { BotView, MessageView, WaitingView } from "../src/contract";
import type { DaemonChat, DaemonOutcome, DaemonPort } from "../src/remote/gateway";

export function fakeBot(id: string, name: string, over: Partial<BotView> = {}): BotView {
  return {
    id, name, role: "bot", avatar: "🤖", folder: `/work/${name}`, phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0,
    problem: null, heads: ["claude"], job: null, subagentRows: [], ...over,
  } as BotView;
}

export function line(id: string, text: string, over: Partial<MessageView> = {}): MessageView {
  return { id, role: "bot", text, time: "2026-12-14T00:00:00.000Z", state: "done", ...over } as MessageView;
}

export class FakeDaemon implements DaemonPort {
  bots_: BotView[] = [];
  waiting_: WaitingView = { items: [], doing: {} };
  chats = new Map<string, MessageView[]>();
  actions: Array<{ op: string; botId: string; args: unknown }> = [];
  /** Hold outcomes back (the action is `pending` until `release`). */
  hold = false;
  live: "live" | "connecting" | "offline" = "live";
  private slot = 0;
  private readonly outcomeListeners = new Set<(slot: string, outcome: Exclude<DaemonOutcome, { state: "pending" }>) => void>();
  private readonly changeListeners = new Set<(bots: string[] | null) => void>();
  private readonly held: string[] = [];

  state() { return this.live; }
  async bots() { return this.bots_; }
  async waiting() { return this.waiting_; }
  async chat(botId: string): Promise<DaemonChat> { return { messages: this.chats.get(botId) ?? [], running: null, live: [] }; }

  private act(op: string, botId: string, args: unknown, apply: () => void): Promise<DaemonOutcome> {
    this.actions.push({ op, botId, args });
    const slot = `slot-${++this.slot}`;
    if (this.hold) { this.held.push(slot); return Promise.resolve({ state: "pending", slot }); }
    apply();
    return Promise.resolve({ state: "done", ...(op === "chat.send" ? { replyId: `reply-${this.slot}` } : {}) });
  }

  send(botId: string, text: string) {
    return this.act("chat.send", botId, { text }, () => this.chats.set(botId, [...(this.chats.get(botId) ?? []), line(`u-${this.slot}`, text, { role: "user" })]));
  }

  choose(botId: string, messageId: string, index: number) {
    return this.act("chat.choose", botId, { messageId, index }, () => {
      const found = this.chats.get(botId)?.find((message) => message.id === messageId);
      if (found) found.chosen = index;
    });
  }

  answer(botId: string, messageId: string, picks: number[]) {
    return this.act("chat.answer", botId, { messageId, picks }, () => {
      const found = this.chats.get(botId)?.find((message) => message.id === messageId);
      if (found) found.picks = picks.map((pick) => ({ options: [pick], other: null, skipped: false }));
    });
  }

  release(): void {
    for (const slot of this.held.splice(0)) for (const listener of this.outcomeListeners) listener(slot, { state: "done" });
  }

  changed(bots: string[] | null): void { for (const listener of this.changeListeners) listener(bots); }

  onOutcome(listener: (slot: string, outcome: Exclude<DaemonOutcome, { state: "pending" }>) => void) { this.outcomeListeners.add(listener); return () => this.outcomeListeners.delete(listener); }
  onChange(listener: (bots: string[] | null) => void) { this.changeListeners.add(listener); return () => this.changeListeners.delete(listener); }
}
