// The types of the front end's link (single-machine): the socket, clock and options, events, views, session and `LinkHost`.
import type * as Scope from "effect/Scope";
import type { Command } from "../contract";
import type { Cursor, DeliveryState, Entry, Message, MessageOf, OriginEpoch, ResAssembler, Slot, StreamId, Target } from "../protocol";
import type { LiveReceiver, LiveSegmentView } from "../server/live/receiver";
import type { ConnModel } from "./connection-state";
import type { StreamCursors } from "./cursors";
import type { Outbox } from "./outbox";
import type { OwnRows } from "./own-rows";
import type { FeStorage, OutboxItem, SerialWriter } from "./storage";

/** One transport connection. Frames are whole messages (a byte-stream transport packs them with `packFrame`). */
export interface FeSocket {
  send(frame: string): void;
  close(): void;
}

export interface SocketHandlers {
  open(): void;
  frame(frame: string | Uint8Array): void;
  close(detail?: string): void;
}
/** Opens a connection; reports through the handlers (open may come before or after it returns). */
export type Dial = (handlers: SocketHandlers) => FeSocket;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface FeLinkOptions {
  storage: FeStorage;
  dial: Dial;
  /** The origin of this front end's slots (§2). */
  deviceId: string;
  feVersion: string;
  /** The local token (local socket, §6.1). */
  token?: string;
  /**
   * Why this command must not be sent to the server this session welcomed (`views`: its `welcome.views`), or null. Such
   * a command is set aside as not sent ("skipped", `unsendable` holding the reason), so the ones after it still go.
   */
  unsendable?: (cmd: Command, views: Readonly<Record<string, unknown>>) => string | null;
  /** The session runs on the local socket (default true). */
  local?: boolean;
  clock?: Clock;
  newEpoch?: () => OriginEpoch;
  /** Reconnect backoff (default 250 ms doubling to 5 s). */
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  /** Local socket fast retry while the outage is younger than `reconnectFastWindowMs` (default 60 s). */
  reconnectFastMs?: number;
  reconnectFastWindowMs?: number;
  /** Without a session this long, "connecting" turns "offline" (default 10 s). */
  offlineAfterMs?: number;
  /** §5.2: ping after 15 s of sending nothing; no frame for 45 s ends the session. */
  pingAfterMs?: number;
  deadAfterMs?: number;
  /** §13.4: the "sending" marker shows only after this long without an outcome (default 150 ms). */
  sendingMarkerMs?: number;
  /**
   * A frame from the server that this build's check refused as malformed (`detail` says why): the message to take
   * anyway, or null to end the session as usual. Only the Remote v1 agent sets it, for a botlingd of another build
   * (src/remote/daemon-port.ts `tolerateBatch`); the window and the CLI never do.
   */
  tolerate?: (frame: string | Uint8Array, detail: string) => Message | null;
}

export type FeLinkEvent =
  | { type: "state"; status: ConnModel }
  | { type: "pending" }
  /** An item got its outcome (also for items removed right away). */
  | { type: "outcome"; item: OutboxItem }
  | { type: "snap"; snap: MessageOf<"snap"> }
  | { type: "entries"; stream: StreamId; entries: Entry[] }
  | { type: "reset"; reset: MessageOf<"reset"> }
  /** The stream's cache must be dropped (hash mismatch); a snap follows. */
  | { type: "dropped"; stream: StreamId; why: string }
  | { type: "live"; stream: StreamId; view: LiveSegmentView | null; stale: boolean }
  /** Any other server message (shell.*, content.*). */
  | { type: "message"; message: Message }
  /** A session was welcomed (true) or ended (false). */
  | { type: "attached"; attached: boolean }
  /** This server's own `plugin:` rows updated (or the link attached). */
  | { type: "servers"; table?: { stream: string; changed: string[]; removed: string[] } }
  /** The server ended the session with `bye`. */
  | { type: "bye"; reason: string; detail?: string }
  | { type: "error"; error: unknown };

/** An outbox item as the UI renders it in place (§11.6, §13.4). */
export interface PendingView {
  key: string;
  slot: Slot;
  cmd: Command;
  basis?: Cursor;
  state: DeliveryState;
  heldAt?: string;
  /** For "not sent": refused reason, "cancelled" or "skipped". */
  reason?: string;
  /** For "not sent": the reason's words when it has words of its own (`REFUSE_REASON_TEXT`, e.g. `grant`, N2). */
  reasonText?: string;
  /** "delivered, then lost when this machine's history was restored" (D50). */
  lost: boolean;
  /** The durable outcome identifies this line even if its entry was folded into a snap. */
  confirmedMessageId?: string;
  /** Show the "sending" marker (waiting longer than ~150 ms). */
  sending: boolean;
  /** The owner committed this item's cancel (D59 `cancel.noted`). */
  cancelNoted?: true;
  /** D67: 5 consecutive sessions ended `unsettled` on this slot; stopped sending until the user gives up. */
  stopped?: true;
  createdAt: number;
}

const SETTLED_KEPT = 200;
const UNSETTLED_STOP_AFTER = 5;
const TURN_END = new Set(["turn.finished", "turn.interrupted", "turn.cancelled"]);

interface Session {
  scope: Scope.Closeable;
  socket: FeSocket | null;
  requests: Map<string, PendingRequest>;
  resParts: ResAssembler;
  openedEarly: boolean;
  helloSent: boolean;
  welcomed: boolean;
  closed: boolean;
  sent: Set<string>;
}

interface PendingRequest { resolve(value: unknown): void; reject(error: Error): void; kind: "res" | "history.page" | "content"; stream?: string }
/** What a content request is answered with (§9A.4, local part). */
export type ContentAnswer = MessageOf<"content.found"> | MessageOf<"content.file"> | MessageOf<"content.gone">;

export { SETTLED_KEPT, UNSETTLED_STOP_AFTER, TURN_END };
export type { Session, PendingRequest };

export type LinkTimers = Partial<Record<"reconnect" | "offline" | "ping" | "dead", Scope.Closeable>>;

export interface LinkHost {
  readonly options: FeLinkOptions;
  readonly clock: Clock;
  readonly writer: SerialWriter;
  readonly outbox: Outbox;
  readonly cursors: StreamCursors;
  readonly ownRows: OwnRows;
  readonly receiver: LiveReceiver;
  readonly liveStale: Set<string>;
  readonly subs: Set<StreamId>;
  readonly listeners: Set<(event: FeLinkEvent) => void>;
  readonly visibleAt: Map<string, number>;
  readonly cancelNoted: Set<string>;
  readonly unsettledCounts: Map<string, number>;
  readonly unsettledStopped: Set<string>;
  readonly lifetime: Scope.Scope;
  session: Session | null;
  conn: ConnModel;
  settledRecent: OutboxItem[];
  backoff: number;
  lastByeUnsettled: boolean;
  reqCounter: number;
  /** `welcome.views` of the session welcomed last. */
  welcomeViews: Record<string, unknown>;
  readonly serverId: string | null;
  readonly stopped: boolean;
  readonly final: boolean;
  readonly local: boolean;
  send(session: Session, message: Message): boolean;
  encodeRefusal(message: Message): { reason: string; detail: string } | null;
  sendSub(session: Session, stream: StreamId): void;
  srvStream(): StreamId | null;
  streams(): StreamId[];
  dial(): void;
}
