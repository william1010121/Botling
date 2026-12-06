// One bot's Core v5 snapshot → the v3 events that bring the mirror (and the renderer) to it (plan §3.3, §3.4 Phase 1.2).
// Core v5's SSE only says "this project changed"; the new snapshot is compared with what the bot's track already told:
//   - rows not told yet → `message.added` (a user row that is a pending send's echo keeps the pending line's id)
//   - `coordinator.live` → the reply line `r.<mid>`: `message.added` + `turn.started` when it starts, `turn.delta` while
//     its text grows by an append (else one `message.updated`), `turn.steps` as the running tool changes, and
//     `turn.finished` when it ends. A completed turn's reply row lands in the same snapshot (core-v5 writes it with the
//     turn's status in one transaction, and the route reads both in one tick): it takes the `r.<mid>` id, so nothing flickers.
//   - pending approvals → `ap.<id>` cards; an answered one stays in the chat with its answer (CS-14).
//   - the bot's row (working, approvals, workers, unread) → `bot.updated` when it changed.
import type { Event, MessageView, StepView } from "../../contract";
import type { PilotApproval, PilotProject, PilotSnapshot } from "../../contract/pilot";
import type { ChatView } from "../../contract/workspace-view";
import {
  approvalView, approvalViewId, botView, messageView, nextSteps, replyLine, replyViewId, turnViewId,
  type ApprovalOutcome, type HeadEngine,
} from "./views";

export interface SyncHost {
  emit(event: Event): void;
  setChat(botId: string, chat: ChatView): void;
  chat(botId: string): ChatView | undefined;
  /** The bot whose chat is on screen (its new lines are not unread). */
  shown(): string | null;
  /** Now, ISO-8601: Core v5 rows carry no time yet (C1), so a row's time is when this window first saw it. */
  now(): string;
}

interface LiveTurn { messageId: number; text: string; steps: StepView[] }
type TurnStatus = "queued" | "running" | "completed" | "failed" | "interrupted";

const FINISHED: Record<string, "done" | "failed" | "stopped"> = { completed: "done", failed: "failed", interrupted: "stopped" };

export class BotTrack {
  /** v5 message id → the id the renderer knows it by. */
  readonly views = new Map<number, string>();
  readonly times = new Map<string, string>();
  /** Pending approvals as last told, by approval id. */
  approvals = new Map<string, PilotApproval>();
  /** How this window answered an approval (kept until the card is told closed). */
  readonly answered = new Map<string, ApprovalOutcome>();
  /** Sends this window made that Core v5 has not echoed yet: their pending lines. */
  readonly pending: { viewId: string; text: string }[] = [];
  live: LiveTurn | null = null;
  nextBefore: number | null = null;
  working = false;
  subagents = 0;
  unread = 0;
  lastActivity: string | null = null;
  initialized = false;
  private told = "";
  /** Turn statuses by user message id, as last seen (for `turn.await`). */
  readonly turns = new Map<number, TurnStatus>();

  constructor(public project: PilotProject, public heads: HeadEngine[] = ["claude"]) {}

  get botId(): string { return this.project.id; }

  timeOf(viewId: string, now: () => string): string {
    let time = this.times.get(viewId);
    if (!time) { time = now(); this.times.set(viewId, time); }
    return time;
  }

  view() {
    return botView(this.project, {
      working: this.working, approvals: this.approvals.size, subagents: this.subagents, unread: this.unread,
      lastActivity: this.lastActivity, heads: this.heads,
    });
  }

  /** `bot.updated` when the row differs from the one last told (or `force`, for a row the list does not have yet). */
  tellRow(host: SyncHost, force = false): void {
    const row = this.view();
    const text = JSON.stringify(row);
    if (!force && text === this.told) return;
    this.told = text;
    host.emit({ type: "bot.updated", bot: row });
  }

  /** Marks the row as told without an event (it went out in a snapshot's list). */
  markTold(): void { this.told = JSON.stringify(this.view()); }

  /** Takes in one snapshot: the first one builds the chat silently, later ones become events. */
  applySnapshot(snapshot: PilotSnapshot, host: SyncHost): void {
    this.project = snapshot.project;
    this.nextBefore = snapshot.nextBefore;
    this.subagents = snapshot.workers.length;
    const recent = snapshot.coordinator?.recent ?? [];
    for (const turn of recent) this.turns.set(turn.messageId, turn.status);
    this.working = !!snapshot.coordinator?.live || recent.some((turn) => turn.status === "queued" || turn.status === "running");
    if (!this.initialized) this.build(snapshot, host);
    else this.diff(snapshot, host);
    this.initialized = true;
  }

  private build(snapshot: PilotSnapshot, host: SyncHost): void {
    const messages: MessageView[] = snapshot.messages.map((message) => {
      const id = String(message.id);
      this.views.set(message.id, id);
      return messageView(message, id, this.timeOf(id, host.now));
    });
    const live = snapshot.coordinator?.live;
    const chat: ChatView = { botId: this.botId, messages, running: null, live: [], runs: [] };
    if (live) {
      const steps = nextSteps([], live.messageId, live.tool);
      const reply = replyViewId(live.messageId);
      messages.push(replyLine(live.messageId, live.text, this.timeOf(reply, host.now)));
      this.live = { messageId: live.messageId, text: live.text, steps };
      chat.running = { turnId: turnViewId(live.messageId), messageId: reply };
      chat.live = steps;
      chat.runs = [{ turnId: turnViewId(live.messageId), messageId: reply, live: steps }];
    }
    this.approvals = new Map();
    for (const approval of snapshot.approvals) {
      const id = approvalViewId(approval.id);
      if (!id) continue;
      this.approvals.set(approval.id, approval);
      messages.push(approvalView(approval, id, this.timeOf(id, host.now)));
    }
    if (snapshot.nextBefore !== null) chat.history = { hasMore: true, older: 0 };
    host.setChat(this.botId, chat);
  }

  private diff(snapshot: PilotSnapshot, host: SyncHost): void {
    const previous = this.live;
    const live = snapshot.coordinator?.live;
    const ended = previous && (!live || live.messageId !== previous.messageId) ? previous : null;
    const status = ended ? this.turns.get(ended.messageId) : undefined;
    const fresh = snapshot.messages.filter((message) => !this.views.has(message.id));
    // The completed turn's reply row: the first new coordinator row after its user message.
    const reply = ended && status === "completed"
      ? fresh.find((message) => message.role === "coordinator" && message.id > ended.messageId) : undefined;
    for (const message of fresh) {
      if (message === reply) continue;
      const echo = message.role === "user" ? this.pending.findIndex((line) => line.text === message.text) : -1;
      if (echo >= 0) {
        const [line] = this.pending.splice(echo, 1);
        this.views.set(message.id, line!.viewId);
        host.emit({ type: "message.updated", botId: this.botId, message: messageView(message, line!.viewId, this.timeOf(line!.viewId, host.now)) });
        continue;
      }
      const id = String(message.id);
      this.views.set(message.id, id);
      const view = messageView(message, id, this.timeOf(id, host.now));
      this.lastActivity = view.time;
      if (view.role !== "user" && host.shown() !== this.botId) this.unread += 1;
      host.emit({ type: "message.added", botId: this.botId, message: view });
    }
    if (ended) this.finish(ended, status, reply, host);
    if (live) this.stream(live, ended ? null : previous, host);
    else this.live = null;
    this.approvalsDiff(snapshot.approvals, host);
    this.tellRow(host);
  }

  private finish(ended: LiveTurn, status: TurnStatus | undefined, reply: PilotSnapshot["messages"][number] | undefined, host: SyncHost): void {
    const id = replyViewId(ended.messageId);
    const turnId = turnViewId(ended.messageId);
    const state = (status && FINISHED[status]) || "failed";
    const text = reply?.text ?? ended.text;
    if (reply) this.views.set(reply.id, id);
    host.emit({ type: "turn.finished", botId: this.botId, turnId, messageId: id, status: state, text });
    const time = this.timeOf(id, host.now);
    if (text) {
      const steps = ended.steps.map((step) => (step.done ? step : { ...step, done: true }));
      host.emit({ type: "message.updated", botId: this.botId, message: {
        ...replyLine(ended.messageId, text, time), state, ...(steps.length ? { steps } : {}),
      } });
      this.lastActivity = time;
      if (host.shown() !== this.botId) this.unread += 1;
    } else if (state === "failed") {
      // Nothing was said and the turn failed: the line says so instead of vanishing (CS-14).
      host.emit({ type: "message.updated", botId: this.botId, message: { id, role: "error", text: "Core v5: this reply failed.", time } });
    } else {
      host.emit({ type: "message.removed", botId: this.botId, messageId: id });
    }
  }

  private stream(live: NonNullable<NonNullable<PilotSnapshot["coordinator"]>["live"]>, previous: LiveTurn | null, host: SyncHost): void {
    const id = replyViewId(live.messageId);
    const turnId = turnViewId(live.messageId);
    const steps = nextSteps(previous?.steps ?? [], live.messageId, live.tool);
    if (!previous) {
      host.emit({ type: "message.added", botId: this.botId, message: replyLine(live.messageId, live.text, this.timeOf(id, host.now)) });
      host.emit({ type: "turn.started", botId: this.botId, turnId, messageId: id });
      if (steps.length) host.emit({ type: "turn.steps", botId: this.botId, turnId, messageId: id, steps });
    } else {
      if (live.text !== previous.text) {
        if (live.text.startsWith(previous.text)) {
          host.emit({ type: "turn.delta", botId: this.botId, turnId, messageId: id, text: live.text.slice(previous.text.length) });
        } else {
          // Core v5 keeps only the last 16 KiB of a turn's text: once the head is cut off, the whole line is sent again.
          host.emit({ type: "message.updated", botId: this.botId, message: replyLine(live.messageId, live.text, this.timeOf(id, host.now)) });
        }
      }
      if (steps !== previous.steps) host.emit({ type: "turn.steps", botId: this.botId, turnId, messageId: id, steps });
    }
    this.live = { messageId: live.messageId, text: live.text, steps };
  }

  private approvalsDiff(list: PilotApproval[], host: SyncHost): void {
    const next = new Map<string, PilotApproval>();
    for (const approval of list) if (approvalViewId(approval.id)) next.set(approval.id, approval);
    for (const [key, approval] of next) {
      const id = approvalViewId(key)!;
      const before = this.approvals.get(key);
      if (!before) host.emit({ type: "message.added", botId: this.botId, message: approvalView(approval, id, this.timeOf(id, host.now)) });
      else if (before.version !== approval.version || before.prompt !== approval.prompt) {
        host.emit({ type: "message.updated", botId: this.botId, message: approvalView(approval, id, this.timeOf(id, host.now)) });
      }
    }
    for (const [key, approval] of this.approvals) {
      if (next.has(key)) continue;
      const id = approvalViewId(key)!;
      const outcome = this.answered.get(key) ?? { elsewhere: true as const };
      this.answered.delete(key);
      host.emit({ type: "message.updated", botId: this.botId, message: approvalView(approval, id, this.timeOf(id, host.now), outcome) });
    }
    this.approvals = next;
  }
}
