// The primary's peer link to one satellite (docs/remote-server-ssh.md "Protocol additions", card R09): dial the socket
// R03's `-O forward` made, say `hello { as: "peer" }` with `peer.token`, read `welcome.peer`, ask `peer.*` requests
// (`req` → `res` / `res.part`), and read the `peer:<this primary>` stream into the primary's own store.
//
// Rules this file holds, each with a test in test/unit/satellite-link.test.ts:
// - Frames go through the protocol codec as a peer session (`SessionKind.peer`): only peer messages, only our own
//   `peer:` stream, only `peer`-scope requests, both ways (S1: `unixDial`, `encodeFrame`, `decodeWireFrame`,
//   `ResAssembler`; the window's FeLink is not reused, it is the window's outbox and table streams).
// - The token is read for each dial (the connector) and goes only into the hello frame: never a field, a log line, a
//   state message or an error text (L-015).
// - The stream: `sub` from the cursor stored in server.db; a batch is written (sink + cursor, one transaction,
//   peer-cursors.ts) before its `ack` is sent, and the ack goes only on the session the batch came on, re-checked after
//   the write's await (CS-02). Batches are written one at a time in order. A crash before the write sends no ack, so
//   the satellite sends the entries again; each is written once (the cursor moves with the write, CS-11).
// - A `reset` that names our logId as retired: retired logIds and a cleared cursor are stored, the owner is told to
//   reconcile by keys, and the stream is read again from `null`. A batch of a retired logId is never applied. A batch of
//   another logId with no such reset before it stops the link (`diverged`), never a live link that skips entries.
// - start()/stop()/retry(): each start() is its own run; stop() ends that run and waits for its loop only; retry() on a
//   running link cuts a backoff wait short (it never waits for a loop that does not end).
// - Fail closed: what a satellite offers comes only from a welcome this primary reads, with a `workerStart` version
//   it speaks; anything else offers nothing (`offersOf`). A welcome the codec refuses (a capability this build does not
//   know), a protocol range without ours, a peer hello refused (`bye{role}`: the far side is a primary or serves another
//   one; `bye{token}`; `bye{version}`) or a stream whose hashes do not chain end in a stop state that waits for
//   `retry()` (a user action), never a retry loop. Drops, closes and timeouts retry with full-jitter backoff.
// - Text from the satellite (a bye detail, an error message) is one clean line before a log or a state (L-004).
// - Requests in flight when the session ends are rejected (`lost`): their effect on the satellite is unknown, and the
//   owner reconciles by key (R12). Each request has a timeout.
import type { z } from "zod";
import type { Command, PeerCapabilities, PeerWelcome } from "../../contract";
import { unixDial } from "../../fe-link/unix-dial";
import type { Dial, FeSocket } from "../../fe-link/link-types";
import {
  decodeWireFrame, encodeFrame, peerStreamId, PROTOCOL_VERSION, ResAssembler, type Entry, type Message, type MessageOf, type SessionKind,
} from "../../protocol";
import { peerCleanLine } from "../peer/dispatch";
import type { Db } from "../store";
import { BackoffSteps, fullJitterBackoff, systemClock, type SupervisorClock } from "./supervisor";
import { PeerCursorError, type PeerCursor, type PeerCursorStore, type RetiredPeerLog } from "./peer-cursors";

/** The `peer.worker.start` versions this primary speaks. A welcome with another one offers nothing. */
export const WORKER_START_VERSIONS: ReadonlySet<number> = new Set([1]);
export const REQUEST_TIMEOUT_MS = 60_000;
/** §5.2, as the server's session: ping after 15 s of silence, dead after 45 s heard nothing. */
export const PING_AFTER_MS = 15_000;
export const DEAD_AFTER_MS = 45_000;
export const WELCOME_TIMEOUT_MS = 10_000;
/** The backoff of a link that keeps dropping starts over once a session stayed up this long. */
export const STABLE_MS = 60_000;
const OUTSIDE_TEXT_MAX = 300;

type Engine = PeerCapabilities["engines"][number]["engine"];
type PeerFolder = PeerWelcome["folders"][number];

/** What a satellite is offered for. Nothing unless linked with a welcome this primary reads (fail closed). */
export interface PeerOffers {
  readonly folders: readonly PeerFolder[];
  /** Engines the satellite found and is signed in to. */
  readonly engines: readonly Engine[];
  readonly contentRead: boolean;
  readonly approvals: boolean;
}

export const NO_OFFERS: PeerOffers = Object.freeze({ folders: [], engines: [], contentRead: false, approvals: false });

/** What a welcome offers: nothing for a `workerStart` version this primary does not speak. */
export function offersOf(welcome: PeerWelcome | null | undefined): PeerOffers {
  if (!welcome) return NO_OFFERS;
  const caps = welcome.capabilities;
  if (!WORKER_START_VERSIONS.has(caps.workerStart)) return NO_OFFERS;
  return {
    folders: welcome.folders.map(({ id, label, path }) => ({ id, label, path })),
    engines: caps.engines.filter((row) => row.found === true && row.signedIn === true).map((row) => row.engine),
    contentRead: caps.contentRead === true,
    approvals: caps.approvals === true,
  };
}

/** Why a link stopped. Each waits for retry(). */
export type PeerLinkStopReason = "not-satellite" | "token" | "incompatible" | "diverged" | "store";

export type PeerLinkState =
  | { kind: "off" }
  | { kind: "connecting" }
  | { kind: "live"; since: number }
  | { kind: "waiting"; until: number; error: string }
  | { kind: "stopped"; reason: PeerLinkStopReason; message: string };

/** One satellite's link as R15 (`welcome.servers`, `srv:` rows) and R19 (Settings) read it. */
export interface PeerLinkStatus {
  readonly satelliteId: string;
  readonly state: PeerLinkState;
  /** When a session was last welcomed (null: never since this link was made): `live` vs `stale`. */
  readonly linkedAt: number | null;
  /** The last welcome's bundle (null before the first). */
  readonly bundle: string | null;
  readonly offers: PeerOffers;
}

export type PeerLinkErrorKind = "offline" | "refused" | "answer" | "invalid" | "lost" | "timeout" | "cancelled";

export class PeerLinkError extends Error {
  constructor(readonly kind: PeerLinkErrorKind, message: string, readonly code?: string) {
    super(message);
    this.name = "PeerLinkError";
  }
}

/** Opens the way to the satellite's socket: the local forwarded path and `peer.token`, read now. */
export type PeerConnector = () => Promise<{ path: string; token: string }>;

/** Where the entries of the `peer:` stream go (R12's ledger). */
export interface PeerEntrySink {
  /**
   * Writes `entries` inside `tx`, the transaction that also moves the cursor (synchronous). A throw rolls both back:
   * nothing is acked and the stream is read again from the old cursor.
   */
  apply(tx: Db, satelliteId: string, entries: readonly Entry[]): void;
  /** A session was welcomed, or the stream was reset: the owner checks its records by key (`peer.worker.status`). */
  reconcile?(satelliteId: string, why: "linked" | "reset"): void;
}

export interface PeerLinkOptions {
  satelliteId: string;
  /** This primary's serverId: the hello's `deviceId`, and the stream `peer:<primary>`. */
  primary: string;
  /** This build's version (the hello's `feVersion`). */
  version: string;
  connect: PeerConnector;
  dial?: (path: string) => Dial;
  cursors: PeerCursorStore;
  sink: PeerEntrySink;
  clock?: SupervisorClock;
  random?: () => number;
  requestTimeoutMs?: number;
  pingAfterMs?: number;
  deadAfterMs?: number;
  welcomeTimeoutMs?: number;
  log?: (line: string) => void;
  onStatus?: (status: PeerLinkStatus) => void;
}

type Ended = { kind: "stop"; reason: PeerLinkStopReason; message: string } | { kind: "retry"; error: string };

/** One start(): on until stop() or a stop state. Each loop checks its own run, so a later start() never revives it. */
type Run = { on: boolean };

interface Pending {
  readonly session: LinkSession;
  readonly type: string;
  readonly result: z.ZodType;
  readonly timer: ReturnType<typeof setTimeout>;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface LinkSession {
  readonly socket: { current: FeSocket | null };
  readonly kind: SessionKind;
  readonly assembler: ResAssembler;
  readonly openedAt: number;
  welcomed: boolean;
  open: boolean;
  lastHeard: number;
  lastSent: number;
  cursor: PeerCursor | null;
  retired: RetiredPeerLog[];
  end(ended: Ended): void;
}

const clean = (text: string) => peerCleanLine(text, OUTSIDE_TEXT_MAX);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

type BatchDecision =
  | { kind: "apply"; entries: Entry[] }
  | { kind: "drop"; why: string }
  | { kind: "gap" }
  | { kind: "mismatch"; why: string };

/**
 * Where a batch stands against the cursor. Unlike the window's StreamCursors there is no snap on a peer link (`snap` is
 * not a peer message): with no cursor, the first batch of a logId that is not retired is taken from wherever it starts
 * (the satellite never drops an unacked entry, so anything before it was acked earlier).
 */
export function decideBatch(batch: MessageOf<"batch">, cursor: PeerCursor | null, retired: readonly RetiredPeerLog[]): BatchDecision {
  if (retired.some((old) => old.logId === batch.logId)) return { kind: "drop", why: "a retired logId" };
  if (cursor === null) return { kind: "apply", entries: batch.entries };
  // Another incarnation without a reset we took: its entries never continue ours, and dropping them would leave a live
  // link that reads nothing and acks nothing (the satellite's unacked entries pile up). A stop the user sees instead.
  if (batch.logId !== cursor.logId) return { kind: "mismatch", why: "another logId without a reset that retires ours" };
  if (batch.to <= cursor.seq) return { kind: "drop", why: "already applied" };
  if (batch.from > cursor.seq + 1) return { kind: "gap" };
  const before = batch.from === cursor.seq + 1 ? batch.prevHash : batch.entries[cursor.seq - batch.from]!.hash;
  if (cursor.hash !== null && before !== cursor.hash) return { kind: "mismatch", why: "hash mismatch" };
  return { kind: "apply", entries: batch.entries.filter((entry) => entry.seq > cursor.seq) };
}

export class PeerLink {
  readonly satelliteId: string;
  private readonly clock: SupervisorClock;
  private readonly backoff: BackoffSteps;
  private readonly stream: string;
  private readonly kind: SessionKind;
  private current: PeerLinkState = { kind: "off" };
  private run: Run | undefined;
  private looping: Promise<void> | undefined;
  private sleeping: AbortController | undefined;
  private session: LinkSession | null = null;
  private welcome: PeerWelcome | null = null;
  private linkedAt: number | null = null;
  private readonly pending = new Map<string, Pending>();
  private reqCounter = 0;
  private readonly watchers = new Set<(status: PeerLinkStatus) => void>();
  /** The stream's writes, one at a time in order (batches and resets). */
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly options: PeerLinkOptions) {
    this.satelliteId = options.satelliteId;
    this.clock = options.clock ?? systemClock;
    this.backoff = new BackoffSteps(fullJitterBackoff(options.random));
    this.stream = peerStreamId(options.primary);
    this.kind = { local: false, peer: { primary: options.primary } };
  }

  get state(): PeerLinkState { return this.current; }

  status(): PeerLinkStatus {
    return { satelliteId: this.satelliteId, state: this.current, linkedAt: this.linkedAt, bundle: this.welcome?.bundle ?? null, offers: this.offers() };
  }

  /** What the satellite is offered for now: nothing unless a session is live (fail closed). */
  offers(): PeerOffers {
    return this.current.kind === "live" && this.session?.welcomed === true ? offersOf(this.welcome) : NO_OFFERS;
  }

  private set(state: PeerLinkState): void {
    this.current = state;
    const why = state.kind === "stopped" ? ` (${state.reason})` : state.kind === "waiting" ? ` (${state.error})` : "";
    this.log(`${state.kind}${why}`);
    this.emitStatus();
  }

  /**
   * Calls `listener` on every status change (beside `options.onStatus`), e.g. SatelliteLinks for R15's `srv:` rows.
   * A listener that throws is logged and does not stop the others or the link.
   */
  watch(listener: (status: PeerLinkStatus) => void): () => void {
    this.watchers.add(listener);
    return () => { this.watchers.delete(listener); };
  }

  private emitStatus(): void {
    const status = this.status();
    this.options.onStatus?.(status);
    for (const listener of [...this.watchers]) {
      try { listener(status); } catch (error) { this.log(`status listener: ${peerCleanLine(error instanceof Error ? error.message : String(error))}`); }
    }
  }

  private log(line: string): void { this.options.log?.(`peer link ${this.satelliteId}: ${line}`); }

  /**
   * Keeps a session up from now on. No-op while running or stopped (a stop state waits for retry()). After a stop() that
   * has not finished yet, the new loop begins once the old one has ended (one session at a time, CS-15).
   */
  start(): void {
    if (this.current.kind === "stopped" || this.run?.on) return;
    const run: Run = { on: true };
    this.run = run;
    const loop: Promise<void> = (this.looping ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.loop(run))
      .finally(() => { if (this.looping === loop) this.looping = undefined; });
    this.looping = loop;
  }

  /** Resolves once no connect loop is running. */
  idle(): Promise<void> { return this.looping ?? Promise.resolve(); }

  /** Writes still under way (a batch or a reset). */
  settled(): Promise<void> { return this.writes; }

  /** A waiting link tries now (the SSH master came up). The backoff of a link that keeps failing is unchanged. */
  nudge(): void { this.sleeping?.abort(); }

  /** The user's action on a stop state: clears it and connects. On a running link it only cuts a backoff wait short. */
  async retry(): Promise<void> {
    if (this.run?.on) {
      this.nudge();
      return;
    }
    await this.idle();
    if (this.current.kind === "stopped") this.set({ kind: "off" });
    this.backoff.reset();
    this.start();
  }

  /** Ends the session (bye closing) and every retry. */
  async stop(): Promise<void> {
    if (this.run) this.run.on = false;
    this.run = undefined;
    const ending = this.looping;
    this.sleeping?.abort();
    const session = this.session;
    if (session) {
      this.sendOn(session, { t: "bye", reason: "closing" });
      session.end({ kind: "retry", error: "closed by the primary" });
    }
    await ending;
    await this.writes;
    // A start() while we stopped owns the state from here on.
    if (!this.run && this.current.kind !== "stopped") this.set({ kind: "off" });
  }

  private async loop(run: Run): Promise<void> {
    while (run.on) {
      await this.writes; // the next session reads the cursor the last write stored
      if (!run.on) break;
      this.set({ kind: "connecting" });
      const started = this.clock.now();
      const ended = await this.connectOnce(run);
      if (!run.on) break;
      if (ended.kind === "stop") {
        run.on = false;
        if (this.run === run) this.run = undefined;
        this.set({ kind: "stopped", reason: ended.reason, message: ended.message });
        break;
      }
      if (this.linkedAt !== null && this.linkedAt >= started && this.clock.now() - this.linkedAt >= STABLE_MS) this.backoff.reset();
      const now = this.clock.now();
      const delay = await this.backoff.next(now);
      if (!run.on) break;
      this.set({ kind: "waiting", until: now + delay, error: ended.error });
      const sleeping = (this.sleeping = new AbortController());
      await this.clock.sleep(delay, sleeping.signal);
      this.sleeping = undefined;
    }
  }

  /** One session, from the connector to its end. */
  private async connectOnce(run: Run): Promise<Ended> {
    let path: string;
    let token: string;
    try {
      ({ path, token } = await this.options.connect());
    } catch (error) {
      return { kind: "retry", error: clean(messageOf(error)) };
    }
    let stored;
    try {
      stored = await this.options.cursors.load(this.satelliteId);
    } catch (error) {
      if (error instanceof PeerCursorError) return { kind: "stop", reason: "store", message: error.message };
      return { kind: "retry", error: clean(messageOf(error)) };
    }
    // CS-02: stop() may have come during the connector's or the load's await; no session after it.
    if (!run.on) return { kind: "retry", error: "stopped" };
    const dial = (this.options.dial ?? ((socketPath: string) => unixDial({ path: socketPath })))(path);
    return new Promise<Ended>((resolve) => {
      const now = this.clock.now();
      const socket: { current: FeSocket | null } = { current: null };
      let cancelTick: (() => void) | undefined;
      const session: LinkSession = {
        socket, kind: this.kind, assembler: new ResAssembler(), openedAt: now, welcomed: false, open: true, lastHeard: now, lastSent: now,
        cursor: stored.cursor, retired: [...stored.retired],
        end: (ended) => {
          if (!session.open) return;
          session.open = false;
          token = ""; // a session that never opened drops it too (L-015)
          cancelTick?.();
          if (this.session === session) this.session = null;
          this.failPending(session, new PeerLinkError("lost", "The link to the satellite closed before it answered; the request's effect there is unknown."));
          session.assembler.drop();
          socket.current?.close();
          if (this.current.kind === "live") this.emitStatus();
          resolve(ended);
        },
      };
      this.session = session;
      cancelTick = this.clock.every(Math.min(5_000, Math.max(50, Math.floor((this.options.pingAfterMs ?? PING_AFTER_MS) / 3))), () => this.keepalive(session));
      socket.current = dial({
        open: () => {
          if (!session.open) return;
          // The token goes into this frame only; it is never kept in a field or written to a log (L-015).
          const hello = encodeFrame({
            t: "hello", deviceId: this.options.primary, feVersion: this.options.version, protocol: PROTOCOL_VERSION, originEpoch: "0".repeat(32),
            cursors: {}, outbox: [], want: [this.stream], token, as: "peer",
          }, "fe", this.kind);
          token = "";
          if (!hello.ok) { session.end({ kind: "stop", reason: "incompatible", message: `This primary cannot say a peer hello (${hello.reason}).` }); return; }
          this.write(session, hello.text);
        },
        frame: (frame) => this.onFrame(session, frame),
        close: (detail) => session.end({ kind: "retry", error: clean(detail ?? "closed") }),
      });
      if (!session.open) socket.current.close();
    });
  }

  private keepalive(session: LinkSession): void {
    if (!session.open) return;
    const now = this.clock.now();
    if (!session.welcomed && now - session.openedAt > (this.options.welcomeTimeoutMs ?? WELCOME_TIMEOUT_MS)) {
      session.end({ kind: "retry", error: "no welcome from the satellite" });
      return;
    }
    if (now - session.lastHeard > (this.options.deadAfterMs ?? DEAD_AFTER_MS)) { session.end({ kind: "retry", error: "nothing heard from the satellite" }); return; }
    if (now - session.lastSent >= (this.options.pingAfterMs ?? PING_AFTER_MS)) this.sendOn(session, { t: "ping", at: now });
  }

  private write(session: LinkSession, text: string): void {
    if (!session.open) return;
    session.lastSent = this.clock.now();
    session.socket.current?.send(text);
  }

  /** Sends a message through the codec as the primary on this peer session; false when the codec refuses it. */
  private sendOn(session: LinkSession, message: Message): boolean {
    if (!session.open) return false;
    const encoded = encodeFrame(message, "fe", session.kind);
    if (!encoded.ok) { this.log(`not sent: ${message.t} (${encoded.reason})`); return false; }
    this.write(session, encoded.text);
    return true;
  }

  private onFrame(session: LinkSession, frame: string | Uint8Array): void {
    if (!session.open) return;
    session.lastHeard = this.clock.now();
    const decoded = decodeWireFrame(frame, "server", session.kind);
    if (!decoded.ok) {
      if (!session.welcomed) {
        session.end({ kind: "stop", reason: "incompatible", message: `The satellite's first answer is not one this primary reads: ${clean(decoded.detail)}` });
      } else {
        this.sendOn(session, decoded.bye);
        session.end({ kind: "retry", error: `refused a frame from the satellite (${decoded.reason})` });
      }
      return;
    }
    const message = decoded.message;
    if (!session.welcomed && message.t !== "welcome" && message.t !== "bye" && message.t !== "ping") {
      session.end({ kind: "retry", error: `"${message.t}" before the welcome` });
      return;
    }
    switch (message.t) {
      case "welcome": this.onWelcome(session, message); return;
      case "bye": this.onBye(session, message); return;
      case "batch": this.queue(() => this.onBatch(session, message)); return;
      case "reset": this.queue(() => this.onReset(session, message)); return;
      case "res": this.onRes(session, message); return;
      case "res.part": this.onResPart(session, message); return;
      default: return; // ping: heard is enough
    }
  }

  private onWelcome(session: LinkSession, welcome: MessageOf<"welcome">): void {
    if (session.welcomed) { session.end({ kind: "retry", error: "a second welcome" }); return; }
    if (welcome.protocol.min > PROTOCOL_VERSION || welcome.protocol.max < PROTOCOL_VERSION) {
      session.end({ kind: "stop", reason: "incompatible", message: `The satellite speaks protocol ${welcome.protocol.min}–${welcome.protocol.max}; this primary speaks ${PROTOCOL_VERSION}.` });
      return;
    }
    if (welcome.serverId === this.options.primary) {
      session.end({ kind: "stop", reason: "not-satellite", message: "The forwarded socket leads back to this primary." });
      return;
    }
    if (!welcome.peer) { session.end({ kind: "stop", reason: "incompatible", message: "The satellite's welcome has no peer part." }); return; }
    session.welcomed = true;
    this.welcome = welcome.peer;
    this.linkedAt = this.clock.now();
    this.set({ kind: "live", since: this.linkedAt });
    this.sendOn(session, { t: "sub", stream: this.stream, cursor: session.cursor === null ? null : { logId: session.cursor.logId, seq: session.cursor.seq } });
    this.options.sink.reconcile?.(this.satelliteId, "linked");
  }

  private onBye(session: LinkSession, bye: MessageOf<"bye">): void {
    const detail = bye.detail === undefined ? "" : `: ${clean(bye.detail)}`;
    if (!session.welcomed) {
      if (bye.reason === "role") { session.end({ kind: "stop", reason: "not-satellite", message: `The far side refused the peer hello${detail}` }); return; }
      if (bye.reason === "token") { session.end({ kind: "stop", reason: "token", message: `The satellite refused the peer token${detail}` }); return; }
      if (bye.reason === "version") { session.end({ kind: "stop", reason: "incompatible", message: `The satellite refused this version${detail}` }); return; }
    }
    session.end({ kind: "retry", error: `bye ${bye.reason}${detail}` });
  }

  private queue(step: () => Promise<void>): void {
    this.writes = this.writes.then(step).catch((error: unknown) => { this.log(`stream write failed: ${clean(messageOf(error))}`); });
  }

  private async onBatch(session: LinkSession, batch: MessageOf<"batch">): Promise<void> {
    // A batch of a session that ended meanwhile is still written (it is valid data); only its ack goes nowhere.
    const decision = decideBatch(batch, session.cursor, session.retired);
    switch (decision.kind) {
      case "drop": return;
      case "gap":
        this.sendOn(session, { t: "sub", stream: this.stream, cursor: session.cursor === null ? null : { logId: session.cursor.logId, seq: session.cursor.seq } });
        return;
      case "mismatch":
        session.end({ kind: "stop", reason: "diverged", message: `The satellite's peer stream does not continue the entries this primary stored (${decision.why}).` });
        return;
      default: break;
    }
    const expected = session.cursor;
    let result;
    try {
      result = await this.options.cursors.commit(this.satelliteId, expected, decision.entries, (tx, entries) => this.options.sink.apply(tx, this.satelliteId, entries));
    } catch (error) {
      if (error instanceof PeerCursorError) { session.end({ kind: "stop", reason: "store", message: error.message }); return; }
      session.end({ kind: "retry", error: `could not store the satellite's entries: ${clean(messageOf(error))}` });
      return;
    }
    if (!result.ok) { session.end({ kind: "retry", error: `entries not stored (${result.why})` }); return; }
    session.cursor = result.cursor;
    // The ack follows the write, on the session the batch came on; `sendOn` sends nothing once it ended (CS-02).
    this.sendOn(session, { t: "ack", stream: this.stream, cursor: { logId: result.cursor.logId, seq: result.cursor.seq } });
  }

  private async onReset(session: LinkSession, reset: MessageOf<"reset">): Promise<void> {
    if (session.retired.some((old) => old.logId === reset.logId)) return;
    const current = session.cursor?.logId ?? null;
    if (current === reset.logId) return;
    if (current !== null && !reset.retired.some((old) => old.logId === current)) return;
    let stored;
    try {
      stored = await this.options.cursors.reset(this.satelliteId, session.cursor, reset.retired);
    } catch (error) {
      if (error instanceof PeerCursorError) { session.end({ kind: "stop", reason: "store", message: error.message }); return; }
      session.end({ kind: "retry", error: `could not store the reset: ${clean(messageOf(error))}` });
      return;
    }
    if (stored === null) { session.end({ kind: "retry", error: "reset not stored (the stored position moved)" }); return; }
    session.cursor = null;
    session.retired = [...stored.retired];
    this.options.sink.reconcile?.(this.satelliteId, "reset");
    this.sendOn(session, { t: "sub", stream: this.stream, cursor: null });
  }

  /**
   * Asks the satellite one `peer` command and returns its result, checked against `result` (an answer outside it is
   * refused, `invalid`). Rejects with PeerLinkError: `offline` (no live session), `refused` (the codec would not send
   * it: not a `peer` command, or too large), `answer` (the satellite said no; `code` is its error code), `lost`,
   * `timeout`, `cancelled` (`signal` aborted: the request is forgotten here, its answer's parts are dropped unbuffered;
   * the satellite may still answer it). After `lost`, `timeout` or `cancelled` the effect on the satellite is unknown:
   * reconcile by key.
   */
  request<T>(cmd: Command, result: z.ZodType<T>, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    const session = this.session;
    if (!session || !session.open || !session.welcomed) return Promise.reject(new PeerLinkError("offline", "The satellite is not linked."));
    const signal = opts.signal;
    if (signal?.aborted) return Promise.reject(new PeerLinkError("cancelled", `"${cmd.type}" was cancelled.`));
    this.reqCounter += 1;
    const req = `peer-${this.reqCounter}`;
    const encoded = encodeFrame({ t: "req", req, cmd }, "fe", session.kind);
    if (!encoded.ok) return Promise.reject(new PeerLinkError("refused", `"${cmd.type}" cannot be asked on a peer link (${encoded.reason}).`));
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const pending = this.pending.get(req);
        if (!pending) return;
        this.pending.delete(req);
        clearTimeout(pending.timer);
        session.assembler.drop(req);
        pending.reject(new PeerLinkError("cancelled", `"${cmd.type}" was cancelled.`));
      };
      const done = () => signal?.removeEventListener("abort", onAbort);
      const timer = setTimeout(() => {
        if (!this.pending.delete(req)) return;
        session.assembler.drop(req);
        done();
        reject(new PeerLinkError("timeout", `The satellite did not answer "${cmd.type}" in time; its effect there is unknown.`));
      }, opts.timeoutMs ?? this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(req, {
        session, type: cmd.type, result, timer,
        resolve: (value) => { done(); resolve(value as T); },
        reject: (error) => { done(); reject(error); },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.write(session, encoded.text);
    });
  }

  /** Requests waiting for an answer (tests: a cancelled one is gone at once). */
  pendingCount(): number { return this.pending.size; }

  private settle(session: LinkSession, res: MessageOf<"res">): void {
    const pending = this.pending.get(res.req);
    if (!pending) return; // not ours, or already timed out: dropped (a session's requests end with it, failPending)
    this.pending.delete(res.req);
    clearTimeout(pending.timer);
    if (!res.ok) {
      pending.reject(new PeerLinkError("answer", `The satellite refused "${pending.type}": ${clean(res.error.message)}`, res.error.code));
      return;
    }
    const parsed = pending.result.safeParse(res.result);
    if (!parsed.success) { pending.reject(new PeerLinkError("invalid", `The satellite's answer to "${pending.type}" is not one this primary reads.`)); return; }
    pending.resolve(parsed.data);
  }

  private onRes(session: LinkSession, res: MessageOf<"res">): void {
    session.assembler.drop(res.req);
    this.settle(session, res);
  }

  private onResPart(session: LinkSession, part: MessageOf<"res.part">): void {
    const pending = this.pending.get(part.req);
    if (!pending) return; // parts of nothing we wait for are never buffered
    const pushed = session.assembler.push(part, session.kind);
    if (!pushed.ok) {
      this.pending.delete(part.req);
      clearTimeout(pending.timer);
      pending.reject(new PeerLinkError("invalid", `The satellite's answer to "${pending.type}" came in broken parts.`));
      session.end({ kind: "retry", error: `broken res.part: ${clean(pushed.detail)}` });
      return;
    }
    if (pushed.message) this.settle(session, pushed.message);
  }

  private failPending(session: LinkSession, error: PeerLinkError): void {
    for (const [req, pending] of this.pending) {
      if (pending.session !== session) continue;
      this.pending.delete(req);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

/** The SSH side of a link: R03's transport as the connector needs it. */
export interface PeerTransport {
  forward(remoteSocket: string): Promise<string>;
  cancelForward(remoteSocket: string): Promise<void>;
  readSecret(remotePath: string): Promise<string>;
}

/** Where botlingd's socket and `peer.token` are on the satellite (from setup, R07/R08). */
export interface PeerRemotePaths {
  readonly socket: string;
  readonly token: string;
}

/**
 * The connector over a satellite's SSH master (R03 `SshTransport` under R05's supervisor): only while `live()` (the
 * supervisor's state), checked again after each await (CS-02). A forward this connector made before is cancelled
 * first, so a reconnect over the same master does not fail on the socket it left. The token is read for each dial.
 */
export function sshPeerConnector(transport: PeerTransport, remote: PeerRemotePaths, live: () => boolean): PeerConnector {
  let forwarded = false;
  const requireLive = () => { if (!live()) throw new PeerLinkError("offline", "The satellite's ssh master is not up."); };
  return async () => {
    requireLive();
    if (forwarded) {
      await transport.cancelForward(remote.socket).catch(() => undefined);
      forwarded = false;
      requireLive();
    }
    const path = await transport.forward(remote.socket);
    forwarded = true;
    requireLive();
    const token = await transport.readSecret(remote.token);
    requireLive();
    return { path, token };
  };
}

/**
 * The links of this primary, one per satellite (the seam R12, R15 and R19 use). Who makes a link decides its connector:
 * `sshPeerConnector` over the satellite's supervisor, whose `onState` calls `nudge(id)` when the master comes up.
 */
export class SatelliteLinks {
  private readonly links = new Map<string, PeerLink>();
  private readonly unwatch = new Map<string, () => void>();
  private readonly listeners = new Set<(satelliteId: string) => void>();

  constructor(private readonly log: (line: string) => void = () => undefined) {}

  /** Calls `listener` with a satellite's id when its link's status changes, or a link is made or removed (R15). */
  onChange(listener: (satelliteId: string) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private changed(satelliteId: string): void {
    for (const listener of [...this.listeners]) {
      try { listener(satelliteId); } catch (error) { this.log(`satellite links: listener: ${peerCleanLine(error instanceof Error ? error.message : String(error))}`); }
    }
  }

  get(satelliteId: string): PeerLink | undefined { return this.links.get(satelliteId); }

  /** The satellite's link, made by `make` and started the first time. */
  ensure(satelliteId: string, make: () => PeerLink): PeerLink {
    let link = this.links.get(satelliteId);
    if (!link) {
      link = make();
      this.links.set(satelliteId, link);
      this.unwatch.set(satelliteId, link.watch(() => this.changed(satelliteId)));
      link.start();
      this.changed(satelliteId);
    }
    return link;
  }

  nudge(satelliteId: string): void { this.links.get(satelliteId)?.nudge(); }

  /** Every link's status (R15: `welcome.servers` and `srv:` rows). */
  statuses(): PeerLinkStatus[] { return [...this.links.values()].map((link) => link.status()); }

  async remove(satelliteId: string): Promise<void> {
    const link = this.links.get(satelliteId);
    if (!link) return;
    this.links.delete(satelliteId);
    this.unwatch.get(satelliteId)?.();
    this.unwatch.delete(satelliteId);
    this.changed(satelliteId);
    await link.stop();
  }

  async close(): Promise<void> {
    await Promise.all([...this.links.keys()].map((id) => this.remove(id)));
  }
}
