// Types a local session shares with its host (`SessionHost`, `AdminHost`, `SessionTables`, `SessionOptions`).
import type { AdminOp, Cursor, MessageOf, WelcomeServer, WireMessage } from "../../protocol";
import type { TurnEngine } from "../effects";
import type { IntentRuntime } from "../intents";
import type { LiveChannel } from "../live";
import type { LogHub } from "../log";
import type { Satellite } from "../peer/satellite";
import type { ShellBridge } from "../shell-bridge";
import type { LiveGateClock } from "./live-gate";

/** The content path's local part (`ContentService.handle`). */
export interface ContentHandler {
  handle(message: MessageOf<"content.find"> | MessageOf<"content.open">): Promise<MessageOf<"content.found"> | MessageOf<"content.file"> | MessageOf<"content.gone">>;
}

/** Local socket `admin` requests (`botlingd plugins`). */
export interface AdminHost {
  /** The `res` result of one request; throws (with an optional `code`) to refuse it. */
  handle(op: AdminOp, session?: object): Promise<unknown>;
  sessionClosed?(session: object): void;
}

/** What every local session shares: botlingd's parts. */
export interface SessionHost {
  serverId: string;
  /** This server's entry in `welcome.servers`: the host name or the name the user gave (botlingd-config `serverName`). */
  serverName: string;
  startedAt: number;
  /**
   * R15: the primary's satellites, listed after this server in `welcome.servers` (display data only). Absent, or a
   * satellite: none. Their changes after attach reach the window as `server:<id>` rows of the own `srv:` table.
   */
  satelliteServers?(): readonly WelcomeServer[];
  minFeVersion: string;
  /** A `chat.snapshot` answer to a local front end has left this process (start-up work waits for the first one). */
  viewSent?(): void;
  /** Resolves when the `plugin:` rows have had their first sync (held at start-up; asking releases it). */
  pluginRows?(): Promise<void>;
  /** The local token as it is now (§6.1). */
  token(): string;
  hub: LogHub;
  live: LiveChannel;
  runtime: IntentRuntime;
  engine: TurnEngine;
  content: ContentHandler | null;
  shell: ShellBridge;
  /** `slots.next` per target for one origin incarnation (welcome.next, §11.4). */
  nextFor(origin: string, originEpoch: string): Record<string, number>;
  /** A bot the engine has whose stream is not made yet: make it (true: the stream exists now). */
  ensureBotStream(botId: string): Promise<boolean>;
  log(text: string): void;
  /** Local `admin` requests; without it they are answered with an error. */
  admin?: AdminHost;
  /** Own `srv:` table feed for `plugin:` rows. */
  tables?: SessionTables;
  /**
   * Satellite mode (design P): the peer hello gate and request dispatcher. Absent or null on a primary, which refuses
   * every `hello { as: "peer" }` and every `peer` command.
   */
  satellite?: Satellite | null;
}

/** Own table feed for `plugin:` and `server:` rows pushed to local front ends beside the log stream. */
export interface SessionTables {
  isOwnTable?(stream: string): boolean;
  subscribe(stream: string, cursor: Cursor | null, sink: (message: WireMessage) => boolean): { close(): void };
}

/** The kinds of own-table rows a front end gets (`plugin:`; `server:`, R15: a satellite's `welcome.servers` entry now). */
const OWN_ROW_PREFIXES = ["plugin:", "server:"] as const;

/**
 * What of the own table's feed a front end gets: `rows` frames cut to the `plugin:` and `server:` rows (`after`/`to` stay, so the
 * reader's rev still moves); anything else of the feed (e.g. `reset`, which the log path sends itself) is dropped.
 */
export function ownTableFrame(frame: WireMessage): WireMessage | null {
  if (frame.t !== "rows") return null;
  return { ...frame, rows: frame.rows.filter((row) => OWN_ROW_PREFIXES.some((prefix) => row.key.startsWith(prefix))) };
}

export interface SessionOptions {
  helloTimeoutMs?: number;
  pingAfterMs?: number;
  deadAfterMs?: number;
  /** Bytes waiting to be written (socket buffer) above which the session is dropped. */
  maxBuffered?: number;
  liveIntervalMs?: number;
  liveClock?: LiveGateClock;
  /** After a `bye`, the local socket gets this long to write what is queued (the `bye` last) before it is destroyed. */
  byeFlushMs?: number;
}
