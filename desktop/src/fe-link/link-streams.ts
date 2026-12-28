// The stream half of FeLink (single-machine): session ending and timers, command send/outcomes, stream batches/snaps/resets,
// own `plugin:` rows, requests and connection model.
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { HistoryPage, outcomeOf, slotKey } from "../protocol";
import type { Entry, LogId, Message, MessageOf, Outcome, Slot, StreamId, Target } from "../protocol";
import type { Rows } from "../protocol/table-rows";
import { connReduce, writesSent, type ConnEvent } from "./connection-state";
import { SETTLED_KEPT, TURN_END, UNSETTLED_STOP_AFTER, type ContentAnswer, type FeLinkEvent, type LinkHost, type LinkTimers, type PendingRequest, type Session } from "./link-types";
import type { ResolveResult } from "./outbox";
import type { OutboxItem, RetiredLog, StoredCursor } from "./storage";

/** What a question still out rejects with when its session ends. */
export const SESSION_ENDED = "fe-link: the session ended";

export class LinkStreams {
  constructor(private readonly host: LinkHost) {}
  private readonly sentUnder = new Map<string, LogId>();
  private readonly refusedUnder = new Map<string, LogId>();

  private get options() { return this.host.options; }
  private get clock() { return this.host.clock; }
  private get writer() { return this.host.writer; }
  private get outbox() { return this.host.outbox; }
  private get cursors() { return this.host.cursors; }
  private get ownRows() { return this.host.ownRows; }
  private get receiver() { return this.host.receiver; }
  private get liveStale() { return this.host.liveStale; }
  private get subs() { return this.host.subs; }
  private get listeners() { return this.host.listeners; }
  private get visibleAt() { return this.host.visibleAt; }
  private get cancelNoted() { return this.host.cancelNoted; }
  private get unsettledCounts() { return this.host.unsettledCounts; }
  private get unsettledStopped() { return this.host.unsettledStopped; }
  private readonly timers: LinkTimers = {};
  private get stopped() { return this.host.stopped; }
  private get final() { return this.host.final; }
  private get local() { return this.host.local; }
  private get session() { return this.host.session; }
  private set session(value) { this.host.session = value; }
  private get conn() { return this.host.conn; }
  private set conn(value) { this.host.conn = value; }
  private get settledRecent() { return this.host.settledRecent; }
  private set settledRecent(value) { this.host.settledRecent = value; }
  private outageSince: number | null = null;
  private get backoff() { return this.host.backoff; }
  private set backoff(value) { this.host.backoff = value; }
  private get lastByeUnsettled() { return this.host.lastByeUnsettled; }
  private set lastByeUnsettled(value) { this.host.lastByeUnsettled = value; }
  private get reqCounter() { return this.host.reqCounter; }
  private set reqCounter(value) { this.host.reqCounter = value; }
  private send(session: Session, message: Message) { return this.host.send(session, message); }
  private sendSub(session: Session, stream: StreamId) { return this.host.sendSub(session, stream); }
  private srvStream() { return this.host.srvStream(); }
  private streams() { return this.host.streams(); }
  private dial() { return this.host.dial(); }

  canSend(): boolean {
    return !!this.session?.welcomed && writesSent(this.conn.state);
  }

  private incFor(_target: Target): LogId | null {
    const srv = this.srvStream();
    return srv ? this.cursors.currentLogId(srv) : null;
  }

  sendOutbox(session: Session): void {
    if (!this.canSend()) return;
    for (const item of this.outbox.unresolved()) this.trySend(session, item.slot);
  }

  private isQueueStopped(slot: Slot): boolean {
    if (this.unsettledStopped.size === 0) return false;
    for (const item of this.outbox.unresolved()) {
      if (
        item.slot.originEpoch === slot.originEpoch
        && item.slot.target === slot.target
        && item.slot.n <= slot.n
        && this.unsettledStopped.has(slotKey(item.slot))
      ) return true;
    }
    return false;
  }

  onByeUnsettled(slot?: Slot): void {
    this.lastByeUnsettled = true;
    if (!slot) return;
    const key = slotKey(slot);
    for (const other of this.unsettledCounts.keys()) if (other !== key) this.unsettledCounts.delete(other);
    const item = this.outbox.get(key);
    if (!item || (item.state !== "waiting" && item.state !== "held")) return;
    const count = (this.unsettledCounts.get(key) ?? 0) + 1;
    this.unsettledCounts.set(key, count);
    if (count >= UNSETTLED_STOP_AFTER && !this.unsettledStopped.has(key)) {
      this.unsettledStopped.add(key);
      this.emit({ type: "pending" });
    }
  }

  trySend(session: Session, slot: Slot): void {
    const key = slotKey(slot);
    const item = this.outbox.forSend(key);
    if (!item || session.sent.has(key) || session.closed || this.isQueueStopped(item.slot)) return;
    const inc = this.incFor(item.slot.target);
    if (!inc) return;
    if (item.retryInc && item.retryInc !== inc && this.refusedUnder.get(key) === inc) return;
    if (this.unsendableBefore(item.slot) || this.behindHole(item)) return;
    const refused = this.options.unsendable?.(item.cmd, this.host.welcomeViews) ?? null;
    if (refused !== null) { void this.setAside(item, refused); return; }
    const message = { t: "cmd", ...this.outbox.envelope(item, inc) } as Message;
    if (!this.send(session, message)) {
      const refusal = !session.closed && session.socket ? this.host.encodeRefusal(message) : null;
      if (refusal) void this.setAside(item, refusal.reason === "too-large" ? "too large to send" : "could not be encoded");
      return;
    }
    session.sent.add(key);
    this.sentUnder.set(key, inc);
    if (this.sentUnder.size > 256) {
      for (const other of this.sentUnder.keys()) if (!this.outbox.get(other)) { this.sentUnder.delete(other); this.refusedUnder.delete(other); }
    }
    if (item.cancel) this.send(session, { t: "cancel", slot: item.slot });
  }

  private readonly settingAside = new Set<string>();

  private unsendableBefore(slot: Slot): boolean {
    for (const key of this.settingAside) {
      const other = this.outbox.get(key)?.slot;
      if (other && other.originEpoch === slot.originEpoch && other.target === slot.target && other.n < slot.n) return true;
    }
    return false;
  }

  private readonly holes = new Map<string, number>();

  private behindHole(item: OutboxItem): boolean {
    const hole = this.holes.get(`${item.slot.originEpoch}\u0000${item.slot.target}`);
    return hole !== undefined && item.slot.n > hole && this.outbox.floor(item) < hole;
  }

  private sendAfterHole(): void {
    const session = this.session;
    if (this.holes.size === 0 || !session || !this.canSend()) return;
    this.sendOutbox(session);
  }

  private async setAside(item: OutboxItem, why: string): Promise<void> {
    const key = slotKey(item.slot);
    if (this.settingAside.has(key)) return;
    this.settingAside.add(key);
    try {
      const done = await this.outbox.markUnsendable(item.slot, why);
      if (!done) return;
      const queue = `${item.slot.originEpoch}\u0000${item.slot.target}`;
      this.holes.set(queue, Math.max(this.holes.get(queue) ?? 0, item.slot.n));
      this.visibleAt.delete(key);
      this.cancelNoted.delete(key);
      this.sentUnder.delete(key);
      this.refusedUnder.delete(key);
      this.unsettledCounts.delete(key);
      this.unsettledStopped.delete(key);
      this.emit({ type: "outcome", item: done });
    } catch (error) {
      this.emit({ type: "error", error });
      return;
    } finally {
      this.settingAside.delete(key);
    }
    this.emit({ type: "pending" });
    const session = this.session;
    if (!session || !this.canSend()) return;
    this.sendOutbox(session);
  }

  onBatch(session: Session, batch: MessageOf<"batch">): void {
    if (!this.followed(batch.stream)) return;
    const decision = this.cursors.onBatch(batch);
    switch (decision.kind) {
      case "drop": return;
      case "gap": this.send(session, { t: "sub", stream: batch.stream, cursor: decision.cursor }); return;
      case "mismatch":
        this.cursors.drop(batch.stream);
        this.persistCursor(batch.stream, null);
        this.emit({ type: "dropped", stream: batch.stream, why: "hash mismatch" });
        this.sendSub(session, batch.stream);
        return;
      case "apply": {
        this.emit({ type: "entries", stream: batch.stream, entries: decision.entries });
        this.persistCursor(batch.stream, decision.cursor);
        this.send(session, { t: "ack", stream: batch.stream, cursor: { logId: decision.cursor.logId, seq: decision.cursor.seq } });
        this.takeEntries(batch.stream, decision.entries);
        void this.settle(batch.stream as Target);
        this.updateCatching();
      }
    }
  }

  private takeEntries(stream: StreamId, entries: Entry[]): void {
    for (const entry of entries) {
      if (TURN_END.has(entry.kind)) this.dropLive(stream);
      const body = entry.body as Record<string, unknown>;
      const outcome = outcomeOf(entry);
      const slot = (entry.slot ?? body.slot) as Slot | undefined;
      if (outcome && entry.kind !== "cmd.skipped" && slot && slot.origin === this.options.deviceId) {
        void this.resolveSlot(slot, outcome, { logId: entry.logId, seq: entry.seq });
      }
      if (entry.kind === "cmd.skipped" && body.origin === this.options.deviceId) {
        void this.outbox.skipped({ originEpoch: String(body.originEpoch), target: String(body.target) as Target }, Number(body.from), Number(body.to), { logId: entry.logId, seq: entry.seq })
          .then((changed) => {
            if (changed?.length) {
              for (const item of changed) {
                const key = slotKey(item.slot);
                this.unsettledCounts.delete(key);
                this.unsettledStopped.delete(key);
                this.emit({ type: "outcome", item });
              }
              this.emit({ type: "pending" });
              this.sendAfterHole();
            }
          }, (error) => this.emit({ type: "error", error }));
      }
    }
  }

  onSubError(message: MessageOf<"sub.error">): void {
    if (!this.subs.has(message.stream)) return;
    // Retry or reconnect from a full view even when this failed after a cursor was stored.
    this.cursors.drop(message.stream);
    this.persistCursor(message.stream, null);
    this.dropLive(message.stream);
    this.emit({ type: "message", message });
    this.updateCatching();
  }

  onSnap(session: Session, snap: MessageOf<"snap">): void {
    if (!this.followed(snap.stream)) return;
    if (!this.cursors.onSnap(snap)) return;
    this.emit({ type: "snap", snap });
    this.persistCursor(snap.stream, { logId: snap.logId, seq: snap.seq, hash: snap.hash });
    this.send(session, { t: "ack", stream: snap.stream, cursor: { logId: snap.logId, seq: snap.seq } });
    this.dropLive(snap.stream);
    void this.settle(snap.stream as Target);
    if (snap.stream === this.srvStream()) this.sendOutbox(session);
    this.updateCatching();
  }

  onReset(session: Session, reset: MessageOf<"reset">): void {
    if (!this.followed(reset.stream)) return;
    const added = this.cursors.onReset(reset);
    if (added === null) return;
    void this.writer.run(() => ({ ops: [{ op: "retired", stream: reset.stream, retired: reset.retired.map((old) => ({ logId: old.logId, keptSeq: old.keptSeq })) }], commit: () => undefined }))
      .catch((error) => this.emit({ type: "error", error }));
    void this.outbox.markLost(reset.stream as Target, reset.retired).then((changed) => { if (changed?.length) this.emit({ type: "pending" }); }, (error) => this.emit({ type: "error", error }));
    this.reviveLost(reset.stream as Target, reset.retired);
    this.dropLive(reset.stream);
    this.reduce({ type: "reset", ...(reset.restoredTo !== undefined ? { restoredTo: reset.restoredTo } : {}) });
    this.emit({ type: "reset", reset });
    if (reset.stream === this.srvStream()) this.sendOutbox(session);
    this.updateCatching();
  }

  onRows(batch: Rows): void {
    if (batch.stream !== this.srvStream()) return;
    const own = this.ownRows.onRows(batch);
    if (own) this.emit({ type: "servers", table: { stream: batch.stream, changed: own.changed, removed: own.removed } });
  }

  private reviveLost(target: Target, retired: RetiredLog[]): void {
    const settled = this.settledRecent.filter((item) => item.slot.target === target);
    if (!settled.length) return;
    void this.outbox.reviveLost(target, retired, settled).then((back) => {
      if (!back?.length) return;
      const keys = new Set(back.map((item) => slotKey(item.slot)));
      this.settledRecent = this.settledRecent.filter((item) => !keys.has(slotKey(item.slot)));
      for (const item of back) this.emit({ type: "outcome", item });
      this.emit({ type: "pending" });
    }, (error) => this.emit({ type: "error", error }));
  }

  onLive(session: Session, frame: MessageOf<"live">): void {
    if (!this.followed(frame.stream)) return;
    const applied = this.receiver.apply(frame);
    if (applied === "resync") this.send(session, { t: "live.resync", stream: frame.stream });
    if (applied !== "applied") return;
    this.liveStale.delete(frame.stream);
    this.emit({ type: "live", stream: frame.stream, view: this.receiver.view(frame.stream), stale: false });
  }

  private dropLive(stream: StreamId): void {
    if (!this.receiver.view(stream)) return;
    this.receiver.drop(stream);
    this.liveStale.delete(stream);
    this.emit({ type: "live", stream, view: null, stale: false });
  }

  private followed(stream: StreamId): boolean {
    return this.subs.has(stream) || stream === this.srvStream();
  }

  private persistCursor(stream: StreamId, cursor: StoredCursor | null): void {
    void this.writer.run(() => ({ ops: [{ op: "cursor", stream, cursor }], commit: () => undefined })).catch((error) => this.emit({ type: "error", error }));
  }

  onResult(result: MessageOf<"cmd.result">): void {
    if (this.cursors.isRetired(result.slot.target, result.logId)) return;
    void this.resolveSlot(result.slot, result.outcome, { logId: result.logId, seq: result.seq });
  }

  onCancelNoted(noted: MessageOf<"cancel.noted">): void {
    const key = slotKey(noted.slot);
    const item = this.outbox.get(key);
    if (!item || !item.cancel || (item.state !== "waiting" && item.state !== "held") || this.cancelNoted.has(key)) return;
    this.unsettledCounts.delete(key);
    this.unsettledStopped.delete(key);
    this.cancelNoted.add(key);
    this.emit({ type: "pending" });
  }

  onRetry(session: Session, retry: MessageOf<"cmd.retry">): void {
    const key = slotKey(retry.slot);
    if (!this.outbox.forSend(key)) return;
    const refused = this.sentUnder.get(key);
    if (refused) this.refusedUnder.set(key, refused);
    void this.outbox.retry(retry.slot, retry.inc).then(() => {
      session.sent.delete(key);
      if (this.session === session && this.canSend()) this.trySend(session, retry.slot);
    }, (error) => this.emit({ type: "error", error }));
  }

  private async resolveSlot(slot: Slot, outcome: Outcome, from: { logId: LogId; seq: number | null }): Promise<void> {
    let result: ResolveResult | undefined;
    try {
      result = await this.outbox.resolve(slot, outcome, from);
    } catch (error) {
      this.emit({ type: "error", error });
      return;
    }
    if (!result) return;
    const key = slotKey(slot);
    this.visibleAt.delete(key);
    this.cancelNoted.delete(key);
    this.sentUnder.delete(key);
    this.refusedUnder.delete(key);
    this.unsettledCounts.delete(key);
    this.unsettledStopped.delete(key);
    if (result.kind === "moved") {
      this.visibleAt.set(slotKey(result.item.slot), this.clock.now());
      if (this.session && this.canSend()) this.trySend(this.session, result.item.slot);
    } else {
      this.emit({ type: "outcome", item: result.item });
      if (result.kind === "delivered") await this.settle(slot.target);
    }
    this.emit({ type: "pending" });
    this.sendAfterHole();
  }

  private async settle(target: Target): Promise<void> {
    try {
      const gone = await this.outbox.settle(target, this.cursors.get(target), !this.followed(target));
      if (gone?.length) {
        this.settledRecent = [...this.settledRecent, ...gone].slice(-SETTLED_KEPT);
        this.emit({ type: "pending" });
      }
    } catch (error) {
      this.emit({ type: "error", error });
    }
  }

  nextReq(): string { return `r${++this.reqCounter}`; }

  ask(message: Message & { req: string }, kind: PendingRequest["kind"], stream?: string): Promise<unknown> {
    const session = this.session;
    if (!session?.welcomed) return Promise.reject(new Error("fe-link: not attached"));
    return Effect.runPromise(Effect.callback<unknown, Error>((resume) => {
      session.requests.set(message.req, {
        resolve: (value) => resume(Effect.succeed(value)),
        reject: (error) => resume(Effect.fail(error)),
        kind, stream,
      });
      if (!this.send(session, message)) {
        this.finishRequest(session, message.req);
        resume(Effect.fail(new Error("fe-link: not sent")));
      }
    }));
  }

  private finishRequest(session: Session, req: string): void {
    session.requests.delete(req);
    session.resParts.drop(req);
  }

  onContentAnswer(session: Session, message: ContentAnswer): void {
    const pending = session.requests.get(message.req);
    if (!pending || pending.kind !== "content") return;
    this.finishRequest(session, message.req);
    pending.resolve(message);
  }

  onResPart(session: Session, part: MessageOf<"res.part">): void {
    const pending = session.requests.get(part.req);
    if (!pending || pending.kind === "content") { session.resParts.drop(part.req); return; }
    const joined = session.resParts.push(part, { local: this.local });
    if (!joined.ok) {
      this.finishRequest(session, part.req);
      pending.reject(Object.assign(new Error(`fe-link: ${joined.detail}`), { wire: { code: "internal", message: joined.detail.slice(0, 2_000) } }));
      return;
    }
    if (joined.message) this.onAnswer(session, joined.message);
  }

  onAnswer(session: Session, message: MessageOf<"res"> | MessageOf<"history.page">): void {
    const pending = session.requests.get(message.req);
    if (!pending || pending.kind === "content" || (message.t === "history.page" && pending.kind !== message.t)) return;
    this.finishRequest(session, message.req);
    if (message.t === "res" && !message.ok) {
      pending.reject(Object.assign(new Error(message.error.message), { wire: message.error }));
    } else if (pending.kind === "history.page") {
      const parsed = HistoryPage.safeParse(message.t === "history.page" ? message : message.result);
      if (!parsed.success || parsed.data.req !== message.req || parsed.data.stream !== pending.stream) {
        pending.reject(new Error("fe-link: invalid history page for this request"));
      } else if (this.cursors.isRetired(parsed.data.stream, parsed.data.logId)) {
        pending.reject(new Error("fe-link: a page of a retired logId"));
      } else {
        pending.resolve(parsed.data);
      }
    } else if (message.t === "res") {
      pending.resolve(message.result);
    }
  }

  finishRequests(session: Session): void {
    for (const [req, pending] of session.requests) {
      this.finishRequest(session, req);
      pending.reject(new Error(SESSION_ENDED));
    }
    session.resParts.drop();
  }

  endSession(session: Session, why: string): void {
    this.onClosed(session, why);
  }

  onClosed(session: Session, _why: string): void {
    if (session.closed || this.session !== session) return;
    session.closed = true;
    this.session = null;
    this.clearTimer("ping");
    this.clearTimer("dead");
    Effect.runSync(Scope.close(session.scope, Exit.void));
    this.cursors.detach();
    this.ownRows.detach();
    if (session.welcomed) this.emit({ type: "attached", attached: false });
    for (const stream of this.subs) {
      const view = this.receiver.view(stream);
      if (view && !this.liveStale.has(stream)) { this.liveStale.add(stream); this.emit({ type: "live", stream, view: { ...view }, stale: true }); }
    }
    this.reduce({ type: "lost" });
    if (this.stopped || this.final) return;
    this.armOffline();
    const maxMs = this.options.reconnectMaxMs ?? 5_000;
    if (session.welcomed || this.outageSince === null) this.outageSince = this.clock.now();
    const fastMs = this.options.reconnectFastMs;
    const fast = fastMs !== undefined && this.local && !this.lastByeUnsettled
      && this.clock.now() - this.outageSince < (this.options.reconnectFastWindowMs ?? 60_000);
    const delay = fast ? Math.min(this.backoff, fastMs) : this.backoff;
    this.backoff = Math.min(this.backoff * 2, fast ? Math.min(fastMs, maxMs) : maxMs);
    this.clearTimer("reconnect");
    this.timers.reconnect = this.schedule(this.host.lifetime, () => { this.timers.reconnect = undefined; this.dial(); }, delay);
  }

  armOffline(): void {
    if (this.timers.offline !== undefined || this.conn.offline) return;
    this.timers.offline = this.schedule(this.host.lifetime, () => { this.timers.offline = undefined; this.reduce({ type: "offline" }); }, this.options.offlineAfterMs ?? 10_000);
  }

  armPing(session: Session): void {
    this.clearTimer("ping");
    this.timers.ping = this.schedule(session.scope, () => {
      this.timers.ping = undefined;
      if (this.session === session) this.send(session, { t: "ping", at: this.clock.now() });
    }, this.options.pingAfterMs ?? 15_000);
  }

  armDead(session: Session): void {
    this.clearTimer("dead");
    this.timers.dead = this.schedule(session.scope, () => {
      this.timers.dead = undefined;
      if (this.session !== session) return;
      this.send(session, { t: "bye", reason: "dead" });
      this.endSession(session, "no frame for too long");
    }, this.options.deadAfterMs ?? 45_000);
  }

  clearTimer(name: keyof LinkTimers): void {
    const scope = this.timers[name];
    delete this.timers[name];
    if (scope) Effect.runSync(Scope.close(scope, Exit.void));
  }

  /** Use the injected clock at the synchronous socket boundary, including for backoff. */
  schedule(parent: Scope.Scope, fn: () => void, ms: number): Scope.Closeable {
    const scope = Scope.forkUnsafe(parent);
    const timer = Effect.acquireRelease(
      Effect.sync(() => this.clock.setTimeout(() => {
        Effect.runSync(Scope.close(scope, Exit.void));
        fn();
      }, ms)),
      (handle) => Effect.sync(() => this.clock.clearTimeout(handle)),
    );
    Effect.runSync(Scope.provide(timer, scope));
    return scope;
  }

  updateCatching(): void {
    if (!this.session?.welcomed) return;
    this.reduce({ type: "catching", catching: this.catchingNow() });
  }

  catchingNow(): boolean {
    return this.cursors.catching(this.streams());
  }

  reduce(event: ConnEvent): void {
    const next = connReduce(this.conn, event, this.clock.now());
    if (next === this.conn) return;
    const changed = next.state !== this.conn.state || next.restoredAt !== this.conn.restoredAt || next.restoredTo !== this.conn.restoredTo;
    this.conn = next;
    if (changed) this.emit({ type: "state", status: next });
  }

  emit(event: FeLinkEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* a listener's error is its own */ }
    }
  }
}
