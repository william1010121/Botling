// Botling 3 wire protocol v1: identifiers, cursors, slots and the states a front end may show.
// Design: protocol-v1.md §2 (terms), §8.1 (cursors), §11.1 (slots), §11.6 (delivery), §13.3 (connection states).
// Pure schemas: no Electron, no core, no Node built-ins, so the phone page can use it too (M2).
import { z } from "zod";
import { ContractId } from "../contract/editor-card";
import { STREAM_ID_MAX_LENGTH, STREAM_ID_PATTERN } from "./stream-id-constraints";

/** The protocol name and version the handshake binds (`botling/3`, v1). */
export const PROTOCOL_NAME = "botling/3" as const;
export const PROTOCOL_VERSION = 1 as const;

/** A bot, server, device or turn id: the contract's id rule (bots keep their 2.x ids). */
export const Id = ContractId;

/** A server's id (`serverId`), as members are named in the roster. */
export const ServerId = Id;

/** A random id of one incarnation of a stream; it changes on restore or a detected rewind (§2, §7.6). */
export const LogId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export type LogId = z.infer<typeof LogId>;

/** 128 random bits made when an origin creates its counter store, as 32 lower-case hex digits (§11.1). */
export const OriginEpoch = z.string().regex(/^[0-9a-f]{32}$/);
export type OriginEpoch = z.infer<typeof OriginEpoch>;

/** Who issues a command: a device id, the local desktop front end, or a server id (§2). */
export const Origin = Id;

/**
 * A stream: `bot:<botId>` (a log stream, §8.1), `srv:<serverId>` (a table stream, §8.2) or `peer:<primary serverId>` (a
 * satellite's worker events for one primary, a log stream read only on a peer session; peer.ts, roles.ts).
 */
export const StreamId = z.string().max(STREAM_ID_MAX_LENGTH).regex(STREAM_ID_PATTERN);
export type StreamId = z.infer<typeof StreamId>;
/** A command's target names the stream whose owner applies it (§11.1). */
export const Target = StreamId;
export type Target = StreamId;

/** A log `seq` (log stream) or `rev` (table stream). 0 means "nothing yet". */
export const Seq = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** A reader's position `(logId, n)`: the last `seq` (or `rev`) it applied (§2, §8.3). */
export const Cursor = z.strictObject({ logId: LogId, seq: Seq });
export type Cursor = z.infer<typeof Cursor>;

/** An entry hash in the chain: SHA-256 as 64 lower-case hex digits (§8.1). */
export const EntryHash = z.string().regex(/^[0-9a-f]{64}$/);
/** The `prevHash` before the first entry of a stream incarnation. */
export const GENESIS_HASH = "0".repeat(64);

/**
 * A content id (§9A.2). Since 2026-12-15 it names a source file, `sha256:` + the SHA-256 of "botling-content-source", NUL
 * and its real path (server/content/source.ts), never its bytes: nothing may check bytes against it. Older entries hold
 * ids that were hashes of bytes.
 */
export const ContentId = z.string().regex(/^sha256:[0-9a-f]{64}$/);
/**
 * The id of a pinned version whose hash was not ready yet (local socket only, M1 step 13; servers before 2026-12-15).
 * No server makes one now; an old one still opens through `content_aliases` until the move off kept copies drops it.
 */
export const PendingContentId = z.string().regex(/^pending:[0-9a-f]{32}$/);
/** What a local `content.open` may name: a content id, or an older server's pending id. */
export const LocalContentId = z.union([ContentId, PendingContentId]);

/** A hybrid logical clock for display order only; no safety rule reads it (§8.1). */
export const Hlc = z.strictObject({ ms: z.number().int().nonnegative(), c: z.number().int().nonnegative().max(0xffff) });
export type Hlc = z.infer<typeof Hlc>;

// ---------------------------------------------------------------------------------------------
// Slots (§11.1, §11.3)

/** The n-th command one origin incarnation sends to one target. `n` starts at 1 and is gapless. */
export const Slot = z.strictObject({ origin: Origin, originEpoch: OriginEpoch, target: Target, n: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) });
export type Slot = z.infer<typeof Slot>;

/** One key for a slot, for maps and the receipts table. */
export function slotKey(slot: Slot): string {
  return `${slot.origin}\u0000${slot.originEpoch}\u0000${slot.target}\u0000${slot.n}`;
}
/** One key for the (origin, originEpoch, target) queue a slot belongs to. */
export function queueKey(slot: Pick<Slot, "origin" | "originEpoch" | "target">): string {
  return `${slot.origin}\u0000${slot.originEpoch}\u0000${slot.target}`;
}

/** Scopes (§11.7). `local` is the desktop window on its own server, stated by that server (M1 has only it). */
export const Scope = z.enum(["read", "reply", "approve", "manage", "admin", "local"]);
export type Scope = z.infer<typeof Scope>;

/**
 * Why an owner refused a slot (§11.3, §11.5, §12). `grant` (plan change N2, D52–D57): the command came from a plugin
 * (`via`) whose code hash holds no grant for it; until M5 every command carrying `via` is refused so (fail closed).
 */
export const RefuseReason = z.enum(["slot conflict", "changed", "scope", "origin", "invalid", "turn ended", "grant", "revoked"]);
export type RefuseReason = z.infer<typeof RefuseReason>;

/** How the UI words a refusal reason after "not sent" (§11.6); only reasons with words of their own are listed. */
export const REFUSE_REASON_TEXT: Partial<Record<RefuseReason, string>> = {
  grant: "the plugin may not do this",
};

/** The detail the owner gives a `grant` refusal until plugin grants exist (M5). */
export const GRANT_REFUSAL_DETAIL = "plugin grants arrive in M5";

/** The outcome of a slot: exactly one of applied / cancelled / refused, or skipped below a `floor` (§11.3). */
export const Outcome = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("applied"), result: z.unknown().optional() }),
  z.strictObject({ kind: z.literal("cancelled") }),
  z.strictObject({ kind: z.literal("refused"), reason: RefuseReason, detail: z.string().max(2_000).optional() }),
  z.strictObject({ kind: z.literal("skipped") }),
]);
export type Outcome = z.infer<typeof Outcome>;

/**
 * An `applied` outcome's `result` when the real result did not fit one log entry (N2, 2026-11-15): the handler ran, so
 * the slot is applied, never refused. `kept`: the owner keeps the result (`slot_results`, the newest few only) and the
 * front end fetches it with a `slot.result` req, whose answer may be large (`res.part`s); false: too large even for that
 * (over `KEPT_RESULT_MAX_BYTES`), nothing kept. `bytes` counts the result's JSON as UTF-8. It travels inside `result`,
 * so older front ends and forwarders take it as an ordinary result. A legacy command's top-level result is built by
 * the core, never by plugin code, so a plugin cannot forge it.
 */
export const KeptResultMarker = z.strictObject({
  resultKept: z.strictObject({ bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), kept: z.boolean() }),
});
export type KeptResultMarker = z.infer<typeof KeptResultMarker>;

/** The command hash a receipt stores: SHA-256 hex over `cmd`, `scope` and `basis`, never `floor` or `inc` (§11.1). */
export const CmdHash = EntryHash;

/** The owner's stored outcome of a slot (§2). `seq` is the entry that carried it. */
export const Receipt = z.strictObject({ slot: Slot, cmdHash: CmdHash, outcome: Outcome, logId: LogId, seq: Seq });
export type Receipt = z.infer<typeof Receipt>;

// ---------------------------------------------------------------------------------------------
// What the UI may show

/** Delivery states, the only ones the UI may show for an outbox item (§11.6). "Failed" is not one. */
export const DeliveryState = z.enum(["waiting", "held", "delivered", "not sent"]);
export type DeliveryState = z.infer<typeof DeliveryState>;

/** Connection states, the only ones the UI may show (§13.3). */
export const ConnectionState = z.enum([
  "connecting", "live", "offline", "catching up", "history restored", "update required",
]);
export type ConnectionState = z.infer<typeof ConnectionState>;

/** A server as a front end sees it (`welcome.servers`, `peer`). */
export const ServerState = z.enum(["live", "stale", "gone"]);
export type ServerState = z.infer<typeof ServerState>;

/** A plugin's package name (same rule as `Via.plugin`). */
export const PluginName = z.string().min(1).max(214).regex(/^[a-z0-9][a-z0-9._-]*$/);
export type PluginName = z.infer<typeof PluginName>;

/** The entry that holds a reference: the proof of reference (§9A.7). */
export const EntryRef = z.strictObject({ stream: StreamId, seq: Seq.min(1) });
export type EntryRef = z.infer<typeof EntryRef>;
