// One bot's Core v5 snapshot → the v3 events that bring the mirror (and the renderer) to it (plan §3.3, §3.4 Phase 1.2).
// Core v5's SSE only says "this project changed"; the new snapshot is compared with what the bot's track already told:
//   - rows not told yet → `message.added` (a user row that is a pending send's echo keeps the pending line's id)
//   - `coordinator.live` → the reply line `r.<mid>`: `message.added` + `turn.started` when it starts, `turn.delta` while
//     its text grows by an append (else one `message.updated`), `turn.steps` as the running tool changes, and
//     `turn.finished` when it ends. A completed turn's reply row lands in the same snapshot (core-v5 writes it with the
//     turn's status in one transaction, and the route reads both in one tick): it takes the `r.<mid>` id, so nothing flickers.
//   - pending approvals → `ap.<id>` cards; an answered one stays in the chat with its answer (CS-14).
//   - the bot's row (working, approvals, workers, unread) → `bot.updated` when it changed.
//   - a told row whose metadata changed (reactions, the line it answers, a question's buttons) → `message.updated`.
//   - a row's `html_render` refs (`htmlRenders`) → its `displays`, one `HTML_RENDER_COMPONENT` card each, after its text
//     (`html-renders.ts`; the documents are read before the snapshot is applied, `loadRenders`). Core v5 hangs them on the
//     turn's user row until its reply row lands, then on the reply: a told row whose cards changed goes out again whole.
//   - workers: Core v5 lists only queued and running ones; a worker that leaves the list ends `completed` when its report
//     row came, `stopped` when this window stopped it, and is dropped otherwise (its end is not known until C7). Changes
//     go out as the bot's `subagentRows` and `subagent.updated`.
// Live frames (`/api/events?live=1`, `applyLive`) carry a running turn's text and steps between snapshots, numbered by
// `seq`: a frame applies only when it is the next one after what this track holds; one that does not fit is kept (at most
// 256) and the snapshot is read again, after which the kept frames above its `coordinator.live.seq` apply in order. A
// snapshot whose `seq` is not above the frames already applied changes nothing of the live line, so it never goes back.
import type { Event, MessageView, StepView, SubagentRowView } from "../../contract";
import type { PilotApproval, PilotAttachment, PilotLiveFrame, PilotMessage, PilotProject, PilotSnapshot } from "../../contract/pilot";
import type { ChatView } from "../../contract/workspace-view";
import { HtmlRenderStore } from "./html-renders";
import {
  approvalView, approvalViewId, botView, isoTime, mergeSteps, messageView, nextSteps, replyLine, replyViewId, stepView, turnViewId,
  workerRow, workerView, type ApprovalOutcome, type HeadEngine, type LineContext, type WorkerState,
} from "./views";

export interface SyncHost {
  emit(event: Event): void;
  setChat(botId: string, chat: ChatView): void;
  presentMessage?(message: MessageView): MessageView;
  chat(botId: string): ChatView | undefined;
  /** The bot whose chat is on screen (its new lines are not unread). */
  shown(): string | null;
  /** Now, ISO-8601: the time of a row Core v5 kept no time for (rows from before its message times) is when this window first saw it. */
  now(): string;
  /** Now, ms since 1970 (workers' first and last sight). */
  nowMs(): number;
}

/** A running turn as told: `seq` is the last live frame its text and steps hold (null: a core without live frames). */
interface LiveTurn { messageId: number; text: string; steps: StepView[]; seq: number | null }

/** A file waiting in the input box: uploaded to Core v5 already, sent with the next message by its `attachmentId`. */
export interface PendingFile { id: string; name: string; kind: "image" | "file"; attachmentId: string; size: number }

const FRAME_BUFFER = 256;
const ENDED_ROW_MS = 10 * 60_000;
const KEPT_FILES = 200;
type TurnStatus = "queued" | "running" | "completed" | "failed" | "interrupted";

const FINISHED: Record<string, "done" | "failed" | "stopped"> = { completed: "done", failed: "failed", interrupted: "stopped" };

export function hidesProgramMessage(raw: MessageView, shown: MessageView): boolean {
  return raw.role === "bot" && raw.state === "done" && !!raw.text && !shown.text && !shown.displays?.length;
}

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
  /** Files waiting in the input box, in order. */
  readonly files: PendingFile[] = [];
  /** Local copies of files this window showed (`pending:<id>` and `v5:<message>/<position>` refs → path and type), newest last. */
  readonly kept = new Map<string, { path: string; type: string }>();
  /** Each told row's files, by v5 message id (for `attachment.file`'s type and the line's chips). */
  readonly attachments = new Map<number, PilotAttachment[]>();
  /** Each told row's metadata as last told (JSON), and the values (`chat.react` and replies build on them). */
  readonly metaText = new Map<number, string>();
  /** Each told row's `html_render` cards as last told (`HtmlRenderStore.signature`). */
  readonly renderText = new Map<number, string>();
  readonly meta = new Map<number, NonNullable<PilotMessage["meta"]>>();
  /** The start of each told row's text (a reply's preview of the line it answers). */
  readonly texts = new Map<number, string>();
  /** Workers as last seen, by id; ones this window stopped. */
  readonly workers = new Map<string, WorkerState>();
  readonly stopped = new Set<string>();
  private workerTold = new Map<string, string>();
  /** Live frames that did not fit yet (a turn the snapshot has not shown, a gap): applied after the next snapshot. */
  private frames: PilotLiveFrame[] = [];
  live: LiveTurn | null = null;
  nextBefore: number | null = null;
  childRows: SubagentRowView[] = [];
  working = false;
  subagents = 0;
  unread = 0;
  lastActivity: string | null = null;
  initialized = false;
  private told = "";
  /** Turn statuses by user message id, as last seen (for `turn.await`). */
  readonly turns = new Map<number, TurnStatus>();

  /** `renders`: the window's `html_render` documents (one store for all bots; absent: none are read, the cards say so). */
  constructor(public project: PilotProject, public heads: HeadEngine[] = ["claude"], readonly renders: HtmlRenderStore = new HtmlRenderStore(null),
    private readonly projectLine: (track: BotTrack, line: MessageView) => MessageView = (_track, line) => line) {}

  get botId(): string { return this.project.id; }

  timeOf(viewId: string, now: () => string): string {
    let time = this.times.get(viewId);
    if (!time) { time = now(); this.times.set(viewId, time); }
    return time;
  }

  /** A row's time: Core v5's own (`createdAt`) when it kept one, else when this window first saw it. */
  timeFor(message: PilotMessage, viewId: string, now: () => string): string {
    const time = isoTime(message.createdAt);
    if (!time) return this.timeOf(viewId, now);
    this.times.set(viewId, time);
    return time;
  }

  /** What a row's line shows besides its text: its files and the line it answers. */
  context(): LineContext {
    return {
      botId: this.botId,
      replied: (v5Id) => {
        const text = this.texts.get(v5Id);
        return text === undefined ? null : { id: this.views.get(v5Id) ?? String(v5Id), text };
      },
    };
  }

  /** A row as its line, remembering what later lines and commands read of it (its text, files and metadata). */
  lineOf(message: PilotMessage, viewId: string, now: () => string, present?: SyncHost["presentMessage"]): MessageView {
    this.metaText.set(message.id, JSON.stringify(message.meta ?? null));
    this.renderText.set(message.id, this.renders.signature(this.botId, message.htmlRenders));
    if (message.meta) this.meta.set(message.id, message.meta);
    else this.meta.delete(message.id);
    const line = this.projectLine(this, messageView(message, viewId, this.timeFor(message, viewId, now), {
      ...this.context(), files: this.attachments.get(message.id) ?? [], displays: this.renders.displays(this.botId, message.htmlRenders),
    }));
    this.texts.set(message.id, (present?.(line) ?? line).text.slice(0, 2_000));
    return line;
  }

  /** Reads the `html_render` documents these rows name that the window does not have yet (before they are told). */
  loadRenders(messages: readonly PilotMessage[]): Promise<void> {
    const refs = messages.flatMap((message) => message.htmlRenders ?? []);
    return refs.length ? this.renders.load(this.botId, refs) : Promise.resolve();
  }

  /** Keeps a file's local copy; the oldest go past `KEPT_FILES` (they are read again when asked for). */
  keep(ref: string, file: { path: string; type: string }): void {
    this.kept.delete(ref);
    this.kept.set(ref, file);
    while (this.kept.size > KEPT_FILES) this.kept.delete(this.kept.keys().next().value!);
  }

  view() {
    const children = this.childRows.slice(0, 100);
    const workers = [...this.workers.values()].reverse().slice(0, 100 - children.length).reverse();
    return botView(this.project, {
      working: this.working, approvals: this.approvals.size, subagents: this.subagents, unread: this.unread,
      lastActivity: this.lastActivity, heads: this.heads,
    }, [...children, ...workers.map((worker) =>
      workerRow(worker, !this.project.parentId && (this.project.role ?? "project") === "project"))]);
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
    this.noteLatest(snapshot.project.latestAt);
    this.takeAttachments(snapshot.attachments ?? []);
    const recent = snapshot.coordinator?.recent ?? [];
    for (const turn of recent) this.turns.set(turn.messageId, turn.status);
    this.working = !!snapshot.coordinator?.live || recent.some((turn) => turn.status === "queued" || turn.status === "running");
    this.workersDiff(snapshot, host);
    if (!this.initialized) this.build(snapshot, host);
    else this.diff(snapshot, host);
    this.initialized = true;
    this.replay(host);
  }

  /** The newest message time Core v5 lists for the project, when it is newer than what the row says. */
  noteLatest(latestAt: number | null | undefined): void {
    const latest = isoTime(latestAt);
    if (latest && (!this.lastActivity || latest > this.lastActivity)) this.lastActivity = latest;
  }

  takeAttachments(files: readonly PilotAttachment[]): void {
    const by = new Map<number, PilotAttachment[]>();
    for (const file of files) by.set(file.messageId, [...(by.get(file.messageId) ?? []), file]);
    for (const [id, list] of by) this.attachments.set(id, list.sort((a, b) => a.id - b.id));
  }

  private build(snapshot: PilotSnapshot, host: SyncHost): void {
    const messages: MessageView[] = snapshot.messages.map((message) => {
      const id = String(message.id);
      this.views.set(message.id, id);
      return this.lineOf(message, id, host.now, host.presentMessage);
    });
    const live = snapshot.coordinator?.live;
    const chat: ChatView = { botId: this.botId, messages, running: null, live: [], runs: [] };
    if (live) {
      const steps = live.steps ? live.steps.map(stepView).slice(-500) : nextSteps([], live.messageId, live.tool);
      const reply = replyViewId(live.messageId);
      messages.push(replyLine(live.messageId, live.text, this.timeOf(reply, host.now)));
      this.live = { messageId: live.messageId, text: live.text, steps, seq: live.seq ?? null };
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
        host.emit({ type: "message.updated", botId: this.botId, message: this.lineOf(message, line!.viewId, host.now, host.presentMessage) });
        continue;
      }
      const id = String(message.id);
      this.views.set(message.id, id);
      const view = this.lineOf(message, id, host.now, host.presentMessage);
      this.lastActivity = view.time;
      if (view.role !== "user" && host.shown() !== this.botId) this.unread += 1;
      host.emit({ type: "message.added", botId: this.botId, message: view });
    }
    if (ended) this.finish(ended, status, reply, host);
    if (live) this.stream(live, ended ? null : previous, host);
    else this.live = null;
    this.metaDiff(snapshot.messages, new Set(fresh.map((message) => message.id)), host);
    this.approvalsDiff(snapshot.approvals, host);
    this.tellRow(host);
  }

  /** Told rows whose metadata or `html_render` cards changed (a reaction, the line answered, a question answered elsewhere, a render) go out again whole. */
  private metaDiff(messages: readonly PilotMessage[], fresh: ReadonlySet<number>, host: SyncHost): void {
    for (const message of messages) {
      if (fresh.has(message.id)) continue;
      const id = this.views.get(message.id);
      if (id === undefined) continue;
      if (this.metaText.get(message.id) === JSON.stringify(message.meta ?? null)
        && (this.renderText.get(message.id) ?? "") === this.renders.signature(this.botId, message.htmlRenders)) continue;
      host.emit({ type: "message.updated", botId: this.botId, message: this.lineOf(message, id, host.now, host.presentMessage) });
    }
  }

  private finish(ended: LiveTurn, status: TurnStatus | undefined, reply: PilotSnapshot["messages"][number] | undefined, host: SyncHost): void {
    const id = replyViewId(ended.messageId);
    const turnId = turnViewId(ended.messageId);
    const state = (status && FINISHED[status]) || "failed";
    const text = reply?.text ?? ended.text;
    if (reply) this.views.set(reply.id, id);
    host.emit({ type: "turn.finished", botId: this.botId, turnId, messageId: id, status: state, text });
    const time = reply ? this.timeFor(reply, id, host.now) : this.timeOf(id, host.now);
    const line = reply ? this.lineOf(reply, id, host.now, host.presentMessage) : null;
    const final = { ...line, ...replyLine(ended.messageId, line?.text ?? text, time), state };
    const visible = host.presentMessage?.(final) ?? final;
    // A reply with no words but `html_render` cards is still a line (CS-14: the cards are not dropped with it).
    if (visible.text || visible.displays?.length) {
      // The steps Core v5 kept with the reply (settled with the turn), else the ones the stream told, settled here.
      const steps = reply?.steps?.length ? reply.steps.map(stepView).slice(-500)
        : ended.steps.map((step) => (step.done ? step : { ...step, done: true }));
      host.emit({ type: "message.updated", botId: this.botId, message: {
        ...final, ...(steps.length ? { steps } : {}),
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
    const seq = live.seq ?? null;
    // Live frames already brought the line this far (or further): this snapshot is not newer.
    if (previous && previous.seq !== null && seq !== null && seq <= previous.seq) return;
    const told = live.steps ? live.steps.map(stepView).slice(-500) : nextSteps(previous?.steps ?? [], live.messageId, live.tool);
    const steps = previous && sameSteps(told, previous.steps) ? previous.steps : told;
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
    this.live = { messageId: live.messageId, text: live.text, steps, seq };
  }

  /**
   * One live frame of a running turn. "refresh": it does not fit what this track holds (a turn not shown yet, a gap, a
   * core snapshot without `seq`): it is kept and the snapshot must be read again.
   */
  applyLive(frame: PilotLiveFrame, host: SyncHost): "applied" | "ignored" | "refresh" {
    if (!this.initialized) return "ignored";
    const live = this.live;
    if (!live || live.messageId !== frame.id) {
      const status = this.turns.get(frame.id);
      if (status === "completed" || status === "failed" || status === "interrupted") return "ignored";
      this.hold(frame);
      return "refresh";
    }
    if (live.seq !== null && frame.seq <= live.seq) return "ignored";
    if (live.seq === null || frame.seq !== live.seq + 1) {
      this.hold(frame);
      return "refresh";
    }
    this.applyFrame(live, frame, host);
    return "applied";
  }

  private hold(frame: PilotLiveFrame): void {
    this.frames.push(frame);
    if (this.frames.length > FRAME_BUFFER) this.frames.splice(0, this.frames.length - FRAME_BUFFER);
  }

  /** After a snapshot: the kept frames that follow it apply in order; the rest go. */
  private replay(host: SyncHost): void {
    if (!this.frames.length) return;
    const frames = this.frames.sort((a, b) => a.seq - b.seq);
    this.frames = [];
    for (const frame of frames) {
      const live = this.live;
      if (live && live.messageId === frame.id && live.seq !== null && frame.seq === live.seq + 1) this.applyFrame(live, frame, host);
    }
  }

  private applyFrame(live: LiveTurn, frame: PilotLiveFrame, host: SyncHost): void {
    const id = replyViewId(live.messageId);
    const turnId = turnViewId(live.messageId);
    live.seq = frame.seq;
    if (frame.textDelta) {
      live.text += frame.textDelta;
      host.emit({ type: "turn.delta", botId: this.botId, turnId, messageId: id, text: frame.textDelta });
    }
    if (frame.steps?.length || frame.removed?.length) {
      live.steps = mergeSteps(live.steps, frame.steps, frame.removed);
      host.emit({ type: "turn.steps", botId: this.botId, turnId, messageId: id, steps: live.steps });
    }
  }

  /** Workers from a snapshot: the ones listed run; one gone from the list ended (see the header). */
  private workersDiff(snapshot: PilotSnapshot, host: SyncHost): void {
    const now = host.nowMs();
    const live = new Map((snapshot.workerLive ?? []).map((row) => [row.workerId, row]));
    const reports = new Map<string, string>();
    for (const message of snapshot.messages) if (message.workerId) reports.set(message.workerId, message.text);
    const listed = new Set<string>();
    for (const row of snapshot.workers) {
      listed.add(row.id);
      const before = this.workers.get(row.id);
      const now_ = live.get(row.id);
      this.workers.set(row.id, {
        id: row.id, task: row.task, status: "running", engine: headOf(row.engine) ?? before?.engine ?? null,
        model: row.model ?? before?.model ?? null, startedAt: before?.startedAt ?? now, endedAt: null,
        tool: now_?.tool ?? null, text: (now_?.text ?? "").slice(-20_000), report: null, settled: before?.settled ?? false,
      });
    }
    for (const [id, worker] of [...this.workers]) {
      if (listed.has(id)) continue;
      if (worker.status === "running") {
        const report = reports.get(id) ?? null;
        const status = this.stopped.has(id) ? "stopped" as const : report !== null ? "completed" as const : null;
        if (status === null) { this.workers.delete(id); continue; }
        this.workers.set(id, { ...worker, status, endedAt: now, tool: null, report });
      } else if (worker.endedAt !== null && now - worker.endedAt > ENDED_ROW_MS) {
        this.workers.delete(id);
        this.stopped.delete(id);
      }
    }
    if (!this.initialized) {
      for (const worker of this.workers.values()) this.workerTold.set(worker.id, JSON.stringify(worker));
      return;
    }
    for (const worker of this.workers.values()) {
      const text = JSON.stringify(worker);
      if (this.workerTold.get(worker.id) === text) continue;
      this.workerTold.set(worker.id, text);
      host.emit({ type: "subagent.updated", botId: this.botId, subagent: workerView(worker, this.botId) });
    }
    for (const id of [...this.workerTold.keys()]) if (!this.workers.has(id)) this.workerTold.delete(id);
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

function sameSteps(a: readonly StepView[], b: readonly StepView[]): boolean {
  return a.length === b.length && JSON.stringify(a) === JSON.stringify(b);
}

function headOf(engine: string | undefined): HeadEngine | null {
  return engine === "claude" || engine === "codex" || engine === "agy" ? engine : null;
}
