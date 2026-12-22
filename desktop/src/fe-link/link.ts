// The front end's link to its local botlingd (single-machine): one session at a time over an abstract socket,
// durable outbox with origin epoch and counters, stream cursors with reset/snap and retired logIds (D50),
// own `plugin:` rows (`OwnRows`), cmd.retry (D49), live buffer, and connection states.
// Pure TypeScript: no Electron, no core, no Node built-ins; time comes from an injected clock.
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import type { Command } from "../contract";
import {
  decodeWireFrame, encodeFrame, PROTOCOL_VERSION, REFUSE_REASON_TEXT, ResAssembler, slotKey,
  type ConnectionState, type Cursor, type Message, type MessageOf, type OriginEpoch, type Outcome, type Slot, type StreamId, type Target, type Via,
} from "../protocol";
import type { Rows } from "../protocol/table-rows";
import { LiveReceiver, type LiveSegmentView } from "../server/live/receiver";
import { initialConn, versionBelow, type ConnEvent, type ConnModel } from "./connection-state";
import { StreamCursors } from "./cursors";
import { LinkStreams } from "./link-streams";
import { systemClock, type Clock, type ContentAnswer, type Dial, type FeLinkEvent, type FeLinkOptions, type LinkTimers, type PendingRequest, type PendingView, type Session, type SocketHandlers } from "./link-types";
import { Outbox } from "./outbox";
import { OwnRows, type OwnRowsView } from "./own-rows";
import { SerialWriter, type OutboxItem, type RetiredLog, type StoredCursor } from "./storage";

export { systemClock } from "./link-types";
export type { Clock, ContentAnswer, Dial, FeLinkEvent, FeLinkOptions, FeSocket, PendingView, SocketHandlers } from "./link-types";

export class FeLink {
  private readonly clock: Clock;
  private conn: ConnModel;
  private readonly listeners = new Set<(event: FeLinkEvent) => void>();
  private session: Session | null = null;
  private serverId: string | null = null;
  private readonly subs = new Set<StreamId>();
  private readonly receiver = new LiveReceiver();
  private readonly liveStale = new Set<string>();
  private readonly visibleAt = new Map<string, number>();
  private readonly cancelNoted = new Set<string>();
  /** The local server's own `plugin:` rows, sent as `rows` frames after subscribing to `srv:<self>`. */
  private readonly ownRows = new OwnRows();
  private settledRecent: OutboxItem[] = [];
  private reqCounter = 0;
  private welcomeViews: Record<string, unknown> = {};
  private started = false;
  private stopped = false;
  private final = false;
  private lastByeUnsettled = false;
  private readonly unsettledCounts = new Map<string, number>();
  private readonly unsettledStopped = new Set<string>();
  private backoff: number;
  private dialFn: Dial;
  private readonly lifetime = Scope.makeUnsafe();
  private closing: Promise<void> | undefined;
  private readonly half: LinkStreams;

  private constructor(private readonly options: FeLinkOptions, private readonly writer: SerialWriter, private readonly outbox: Outbox, private readonly cursors: StreamCursors) {
    this.clock = options.clock ?? systemClock;
    this.conn = initialConn(this.clock.now());
    this.backoff = options.reconnectMinMs ?? 250;
    this.dialFn = options.dial;
    const link = this;
    this.half = new LinkStreams({
      options, clock: this.clock, writer, outbox, cursors, ownRows: this.ownRows, receiver: this.receiver, liveStale: this.liveStale, subs: this.subs, listeners: this.listeners,
      visibleAt: this.visibleAt, cancelNoted: this.cancelNoted, unsettledCounts: this.unsettledCounts,
      unsettledStopped: this.unsettledStopped, lifetime: this.lifetime,
      get session() { return link.session; }, set session(value) { link.session = value; },
      get conn() { return link.conn; }, set conn(value) { link.conn = value; },
      get settledRecent() { return link.settledRecent; }, set settledRecent(value) { link.settledRecent = value; },
      get backoff() { return link.backoff; }, set backoff(value) { link.backoff = value; },
      get lastByeUnsettled() { return link.lastByeUnsettled; }, set lastByeUnsettled(value) { link.lastByeUnsettled = value; },
      get reqCounter() { return link.reqCounter; }, set reqCounter(value) { link.reqCounter = value; },
      get welcomeViews() { return link.welcomeViews; }, set welcomeViews(value) { link.welcomeViews = value; },
      get serverId() { return link.serverId; }, get stopped() { return link.stopped; }, get final() { return link.final; }, get local() { return link.local; },
      send: (session, message) => this.send(session, message), encodeRefusal: (message) => this.encodeRefusal(message), sendSub: (session, stream) => this.sendSub(session, stream), srvStream: () => this.srvStream(),
      streams: () => this.streams(), dial: () => this.dial(),
    });
  }

  static async open(options: FeLinkOptions): Promise<FeLink> {
    const clock = options.clock ?? systemClock;
    const state = await options.storage.load();
    const writer = new SerialWriter(options.storage);
    const outbox = await Outbox.open({ origin: options.deviceId, state, writer, newEpoch: options.newEpoch, now: () => clock.now() });
    return new FeLink(options, writer, outbox, new StreamCursors(state.cursors, state.retired));
  }

  get status(): ConnModel { return this.conn; }
  get state(): ConnectionState { return this.conn.state; }
  get epoch(): OriginEpoch { return this.outbox.epoch; }
  cursor(stream: StreamId): StoredCursor | null { return this.cursors.get(stream); }
  retired(stream: StreamId): RetiredLog[] { return this.cursors.retiredOf(stream); }

  on(listener: (event: FeLinkEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.armOffline();
    this.dial();
  }

  replaceSocket(dial?: Dial): void {
    if (dial) this.dialFn = dial;
    if (!this.started || this.stopped || this.final) return;
    this.clearTimer("reconnect");
    this.lastByeUnsettled = false;
    this.backoff = this.options.reconnectMinMs ?? 250;
    const session = this.session;
    if (session) {
      this.send(session, { t: "bye", reason: "closing" });
      this.endSession(session, "switching path");
      this.clearTimer("reconnect");
    }
    this.dial();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const session = this.session;
    if (session) {
      this.send(session, { t: "bye", reason: "closing" });
      this.endSession(session, "closing");
    }
    Effect.runSync(Scope.close(this.lifetime, Exit.void));
    await this.writer.drain();
  }

  async close(): Promise<void> {
    await (this.closing ??= this.stop().then(() => this.options.storage.close()));
  }

  idle(): Promise<void> { return this.writer.idle(); }

  async submit(target: Target, cmd: Command, basis?: Cursor, via?: Via): Promise<OutboxItem> {
    const item = await this.outbox.submit(target, cmd, basis, via);
    const key = slotKey(item.slot);
    this.visibleAt.set(key, this.clock.now());
    if (this.stopped) return item;
    this.half.schedule(this.lifetime, () => {
      if (this.outbox.get(key)?.state === "waiting" && !this.unsettledStopped.has(key)) this.emit({ type: "pending" });
    }, this.markerMs);
    this.emit({ type: "pending" });
    if (this.session && this.canSend()) this.trySend(this.session, item);
    return item;
  }

  async cancel(slot: Slot): Promise<void> {
    const item = await this.outbox.requestCancel(slot);
    if (item && this.session?.welcomed && !this.unsettledStopped.has(slotKey(slot))) this.send(this.session, { t: "cancel", slot });
  }

  async giveUp(slot: Slot): Promise<void> {
    const item = await this.outbox.giveUp(slot);
    if (!item) return;
    const key = slotKey(slot);
    this.visibleAt.delete(key);
    this.cancelNoted.delete(key);
    this.unsettledCounts.delete(key);
    this.unsettledStopped.delete(key);
    this.emit({ type: "outcome", item });
    this.emit({ type: "pending" });
    if (this.session && this.canSend()) this.sendOutbox(this.session);
  }

  async dismiss(slot: Slot): Promise<void> {
    if (await this.outbox.dismiss(slot)) this.emit({ type: "pending" });
  }

  dismissRestored(): void { this.reduce({ type: "restore seen" }); }

  subscribe(stream: StreamId): void {
    if (this.subs.has(stream)) return;
    this.subs.add(stream);
    if (this.session?.welcomed) this.sendSub(this.session, stream);
  }

  unsubscribe(stream: StreamId): void {
    if (!this.subs.delete(stream)) return;
    if (this.session?.welcomed) this.send(this.session, { t: "unsub", stream });
    this.receiver.drop(stream);
  }

  async dropCache(stream: StreamId): Promise<void> {
    this.cursors.drop(stream);
    await this.writer.run(() => ({ ops: [{ op: "cursor", stream, cursor: null }], commit: () => undefined }));
    if (this.session?.welcomed && this.subs.has(stream)) this.sendSub(this.session, stream);
  }

  pending(target?: Target): PendingView[] {
    const now = this.clock.now();
    return this.outbox.list().filter((item) => !target || item.slot.target === target).map((item) => {
      const key = slotKey(item.slot);
      const shown = this.visibleAt.get(key) ?? item.createdAt;
      const stopped = this.unsettledStopped.has(key) && (item.state === "waiting" || item.state === "held");
      const result = item.cmd.type === "chat.send" && item.state === "delivered" && !item.lost && item.outcome?.kind === "applied"
        ? item.outcome.result : null;
      const messageId = result && typeof result === "object" && Object.hasOwn(result, "messageId")
        ? (result as { messageId: unknown }).messageId : undefined;
      return {
        key, slot: item.slot, cmd: item.cmd, ...(item.basis ? { basis: item.basis } : {}),
        state: item.state, ...(item.heldAt ? { heldAt: item.heldAt } : {}),
        ...(item.state === "not sent" && item.outcome ? { reason: reasonOf(item.outcome) } : {}),
        ...(item.state === "not sent" && item.outcome?.kind === "refused" && REFUSE_REASON_TEXT[item.outcome.reason] ? { reasonText: REFUSE_REASON_TEXT[item.outcome.reason] } : {}),
        ...(item.state === "not sent" && item.unsendable ? { reasonText: item.unsendable } : {}),
        lost: item.lost === true,
        ...(typeof messageId === "string" ? { confirmedMessageId: messageId } : {}),
        sending: item.state === "waiting" && !stopped && now - shown >= this.markerMs,
        ...(this.cancelNoted.has(key) && (item.state === "waiting" || item.state === "held") ? { cancelNoted: true as const } : {}),
        ...(stopped ? { stopped: true as const } : {}),
        createdAt: item.createdAt,
      };
    });
  }

  /** This local server's own `plugin:` rows; null before they arrive or for any other id. */
  table(serverId: string): OwnRowsView | null {
    return serverId === this.serverId ? this.ownRows.view(serverId) : null;
  }

  live(stream: StreamId): { view: LiveSegmentView; stale: boolean } | null {
    const view = this.receiver.view(stream);
    return view ? { view: { ...view }, stale: this.liveStale.has(stream) } : null;
  }

  post(message: MessageOf<"shell.done">): boolean {
    const session = this.session;
    return !!session?.welcomed && this.send(session, message);
  }

  get server(): string | null { return this.serverId; }
  attachedServerId(): string | null { return this.serverId; }

  request(cmd: Command): Promise<unknown> {
    return this.ask({ t: "req", req: this.nextReq(), cmd }, "res");
  }

  content(message: Omit<MessageOf<"content.find">, "req"> | Omit<MessageOf<"content.open">, "req">): Promise<ContentAnswer> {
    return this.ask({ ...message, req: this.nextReq() } as Message & { req: string }, "content") as Promise<ContentAnswer>;
  }

  get attached(): boolean { return !!this.session?.welcomed; }
  /** `welcome.views` of the session attached now; null without one. */
  get views(): Readonly<Record<string, unknown>> | null { return this.session?.welcomed ? this.welcomeViews : null; }

  newReq(): string { return this.nextReq(); }

  history(stream: StreamId, before: string, bytes?: number): Promise<MessageOf<"history.page">> {
    return this.ask({ t: "history", req: this.nextReq(), stream, before, ...(bytes ? { bytes } : {}) }, "history.page", stream) as Promise<MessageOf<"history.page">>;
  }

  private get markerMs(): number { return this.options.sendingMarkerMs ?? 150; }
  private get local(): boolean { return this.options.local ?? true; }
  private srvStream(): StreamId | null { return this.serverId ? (`srv:${this.serverId}` as StreamId) : null; }
  private streams(): StreamId[] {
    const srv = this.srvStream();
    return srv && !this.subs.has(srv) ? [...this.subs, srv] : [...this.subs];
  }

  private dial(): void {
    if (this.stopped || this.final || this.session) return;
    const scope = Scope.forkUnsafe(this.lifetime);
    const session: Session = { scope, socket: null, requests: new Map(), resParts: new ResAssembler(), openedEarly: false, helloSent: false, welcomed: false, closed: false, sent: new Set() };
    this.session = session;
    Effect.runSync(Scope.addFinalizer(scope, Effect.sync(() => this.half.finishRequests(session))));
    const handlers: SocketHandlers = {
      open: () => {
        if (this.session !== session || session.closed) return;
        if (session.socket) this.sendHello(session);
        else session.openedEarly = true;
      },
      frame: (frame) => { if (this.session === session && !session.closed) this.onFrame(session, frame); },
      close: (detail) => { if (this.session === session) this.onClosed(session, detail ?? "closed"); },
    };
    // Dial may synchronously report a refusal. Acquiring into a closed scope releases the returned handle immediately.
    const socket = Effect.acquireRelease(
      Effect.try({ try: () => this.dialFn(handlers), catch: (error) => error }),
      (connection) => Effect.ignore(Effect.try(() => connection.close())),
    );
    const result = Effect.runSyncExit(Scope.provide(socket, scope));
    if (Exit.isFailure(result)) {
      this.onClosed(session, "dial failed");
      return;
    }
    session.socket = result.value;
    if (session.openedEarly && !session.closed) this.sendHello(session);
  }

  private sendHello(session: Session): void {
    if (session.helloSent) return;
    session.helloSent = true;
    this.armDead(session);
    const cursors: Record<string, Cursor> = {};
    for (const stream of this.streams()) {
      const cursor = this.cursors.get(stream);
      if (cursor) cursors[stream] = { logId: cursor.logId, seq: cursor.seq };
    }
    this.send(session, {
      t: "hello", deviceId: this.options.deviceId, feVersion: this.options.feVersion, protocol: PROTOCOL_VERSION,
      originEpoch: this.outbox.epoch, cursors, outbox: [], want: [...this.subs], ...(this.options.token ? { token: this.options.token } : {}),
    });
  }

  private encodeRefusal(message: Message): { reason: string; detail: string } | null {
    const encoded = encodeFrame(message, "fe", { local: this.local });
    return encoded.ok ? null : { reason: encoded.reason, detail: encoded.detail };
  }

  private send(session: Session, message: Message): boolean {
    if (session.closed || !session.socket) return false;
    const encoded = encodeFrame(message, "fe", { local: this.local });
    if (!encoded.ok) { this.emit({ type: "error", error: new Error(`fe-link: cannot send ${message.t}: ${encoded.detail}`) }); return false; }
    try { session.socket.send(encoded.text); } catch (error) { this.onClosed(session, String(error)); return false; }
    if (!session.closed) this.armPing(session);
    return true;
  }

  private onFrame(session: Session, frame: string | Uint8Array): void {
    this.armDead(session);
    let decoded = decodeWireFrame(frame, "server", { local: this.local });
    if (!decoded.ok && decoded.reason === "malformed" && this.options.tolerate) {
      const taken = this.options.tolerate(frame, decoded.detail);
      if (taken) decoded = { ok: true, message: taken };
    }
    if (!decoded.ok) {
      this.send(session, { t: "bye", reason: decoded.bye.reason, detail: decoded.detail });
      this.endSession(session, decoded.detail);
      return;
    }
    if (decoded.message.t === "rows") {
      if (!session.welcomed) { this.send(session, { t: "bye", reason: "malformed", detail: `"rows" before welcome` }); this.endSession(session, "message before welcome"); return; }
      this.onRows(decoded.message as Rows);
      return;
    }
    const message = decoded.message as Message;
    if (!session.welcomed && message.t !== "welcome" && message.t !== "ping" && message.t !== "bye") {
      this.send(session, { t: "bye", reason: "malformed", detail: `"${message.t}" before welcome` });
      this.endSession(session, "message before welcome");
      return;
    }
    switch (message.t) {
      case "welcome": if (!session.welcomed) this.onWelcome(session, message); return;
      case "batch": this.onBatch(session, message); return;
      case "snap": this.onSnap(session, message); return;
      case "sub.error": this.half.onSubError(message); return;
      case "reset": this.onReset(session, message); return;
      case "live": this.onLive(session, message); return;
      case "cmd.result": this.onResult(message); return;
      case "cmd.retry": this.onRetry(session, message); return;
      case "cancel.noted": this.onCancelNoted(message); return;
      case "res": case "history.page": this.half.onAnswer(session, message); return;
      case "res.part": this.half.onResPart(session, message); return;
      case "content.found": case "content.file": case "content.gone": this.half.onContentAnswer(session, message); return;
      case "bye":
        if (message.reason === "version") this.updateRequired(session, "a newer version");
        else {
          if (message.reason === "unsettled") this.onByeUnsettled(message.slot);
          this.emit({ type: "bye", reason: message.reason, ...(message.detail ? { detail: message.detail } : {}) });
          this.endSession(session, `bye: ${message.reason}`);
        }
        return;
      case "ping": return;
      default: this.emit({ type: "message", message });
    }
  }

  private onWelcome(session: Session, welcome: MessageOf<"welcome">): void {
    if (welcome.protocol.min > PROTOCOL_VERSION || welcome.protocol.max < PROTOCOL_VERSION) { this.updateRequired(session, welcome.minFeVersion); return; }
    if (versionBelow(this.options.feVersion, welcome.minFeVersion)) { this.updateRequired(session, welcome.minFeVersion); return; }
    session.welcomed = true;
    this.serverId = welcome.serverId;
    this.welcomeViews = welcome.views;
    if (!this.lastByeUnsettled) this.backoff = this.options.reconnectMinMs ?? 250;
    this.lastByeUnsettled = false;
    this.clearTimer("offline");
    if (Object.entries(welcome.next).some(([target, next]) => next > this.outbox.nextN(target as Target))) {
      void this.outbox.rotateEpoch().catch((error) => this.emit({ type: "error", error }));
    }
    this.ownRows.attach(welcome.serverId);
    for (const stream of this.streams()) this.send(session, { t: "sub", stream, cursor: this.cursors.subCursor(stream) });
    this.emit({ type: "servers" });
    this.reduce({ type: "welcome", catching: this.catchingNow() });
    this.sendOutbox(session);
    this.emit({ type: "attached", attached: true });
  }

  private updateRequired(session: Session, minFeVersion: string): void {
    this.final = true;
    this.reduce({ type: "update required", minFeVersion });
    this.send(session, { t: "bye", reason: "version" });
    this.endSession(session, "update required");
  }

  private sendSub(session: Session, stream: StreamId): void {
    this.send(session, { t: "sub", stream, cursor: this.cursors.subCursor(stream) });
    this.updateCatching();
  }

  private canSend(): boolean { return this.half.canSend(); }
  private sendOutbox(session: Session): void { this.half.sendOutbox(session); }
  private trySend(session: Session, item: OutboxItem): void { this.half.trySend(session, item.slot); }
  private onBatch(session: Session, batch: MessageOf<"batch">): void { this.half.onBatch(session, batch); }
  private onSnap(session: Session, snap: MessageOf<"snap">): void { this.half.onSnap(session, snap); }
  private onReset(session: Session, reset: MessageOf<"reset">): void { this.half.onReset(session, reset); }
  private onRows(batch: Rows): void { this.half.onRows(batch); }
  private onLive(session: Session, frame: MessageOf<"live">): void { this.half.onLive(session, frame); }
  private onResult(result: MessageOf<"cmd.result">): void { this.half.onResult(result); }
  private onCancelNoted(noted: MessageOf<"cancel.noted">): void { this.half.onCancelNoted(noted); }
  private onRetry(session: Session, retry: MessageOf<"cmd.retry">): void { this.half.onRetry(session, retry); }
  private onByeUnsettled(slot?: Slot): void { this.half.onByeUnsettled(slot); }
  private ask(message: Message & { req: string }, kind: PendingRequest["kind"], stream?: string): Promise<unknown> { return this.half.ask(message, kind, stream); }
  private nextReq(): string { return this.half.nextReq(); }
  private endSession(session: Session, why: string): void { this.half.endSession(session, why); }
  private onClosed(session: Session, _why: string): void { this.half.onClosed(session, _why); }
  private armOffline(): void { this.half.armOffline(); }
  private armPing(session: Session): void { this.half.armPing(session); }
  private armDead(session: Session): void { this.half.armDead(session); }
  private clearTimer(name: keyof LinkTimers): void { this.half.clearTimer(name); }
  private updateCatching(): void { this.half.updateCatching(); }
  private catchingNow(): boolean { return this.half.catchingNow(); }
  private reduce(event: ConnEvent): void { this.half.reduce(event); }
  private emit(event: FeLinkEvent): void { this.half.emit(event); }
}

function reasonOf(outcome: Outcome): string {
  switch (outcome.kind) {
    case "refused": return outcome.reason;
    case "cancelled": return "cancelled";
    case "skipped": return "skipped";
    default: return "";
  }
}
