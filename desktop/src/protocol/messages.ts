// Botling 3 wire protocol v1 (single-machine): the messages of a local session, each a plaintext `{t, ...}` JSON frame (§5.2).
import { z } from "zod";
import { BotId, Command, MessageView, WireError } from "../contract";
import { AdminOp } from "./admin";
import { ContentRef, Entry } from "./entries";
import { PeerWelcome } from "../contract/peer";
import { isPeerStream, peerStreamId } from "./peer";
import {
  Cursor, EntryHash, EntryRef, Id, LocalContentId, LogId, OriginEpoch, Outcome, PluginName, PROTOCOL_VERSION, Scope, Seq, ServerId, ServerState, Slot, StreamId, Target,
} from "./ids";

/** A request id chosen by the asker, echoed by the answer. */
export const ReqId = z.string().min(1).max(64).regex(/^[A-Za-z0-9_.:-]+$/);
/** A version number of the front end, e.g. "3.0.0". */
const Version = z.string().min(1).max(40).regex(/^[0-9A-Za-z.+-]+$/);
/** At most this many entries in one batch (catch-up page, §20). */
export const BATCH_ENTRIES_LIMIT = 500;

/**
 * Which plugin's code a command came from (D53, plan change N1): the plugin's name and the hash of its installed code
 * (the whole plugin folder's hash). Written by the front end's shell from the frame broker's attribution when the item
 * goes into the outbox, never by a plugin and never added at send time. It counts in the command hash only when present.
 */
export const Via = z.strictObject({
  plugin: PluginName,
  codeHash: z.string().min(1).max(100).regex(/^[A-Za-z0-9:_.-]+$/),
});
export type Via = z.infer<typeof Via>;

/** The `cmd` envelope without its `t` (also what `hello.outbox` lists). */
export const CmdBody = z.strictObject({
  slot: Slot,
  /** The smallest `n` this origin incarnation still holds unresolved for this target (§11.1, D12). */
  floor: z.number().int().min(1),
  /** The target owner's `srv:` logId as the origin knows it when it sends (§11.1, D49). */
  inc: LogId,
  cmd: Command,
  /** Stated by the server that accepted the command, never by a front end (§11.1). */
  scope: Scope.optional(),
  /** The bot cursor the front end showed, for acts on visible things (§11.5). */
  basis: Cursor.optional(),
  /** The plugin the command came from (N1); absent for a command the user gave. */
  via: Via.optional(),
}).refine((body) => body.floor <= body.slot.n, { message: "floor must not be above the slot's n", path: ["floor"] });
export type CmdBody = z.infer<typeof CmdBody>;

const msg = <T extends string, S extends z.core.$ZodLooseShape>(t: T, shape: S) => z.strictObject({ t: z.literal(t), ...shape });

// ---------------------------------------------------------------------------------------------
// Attach (§13.1)

export const Hello = msg("hello", {
  deviceId: Id,
  feVersion: Version,
  protocol: z.literal(PROTOCOL_VERSION),
  originEpoch: OriginEpoch,
  cursors: z.record(StreamId, Cursor),
  outbox: z.array(CmdBody).max(1_000),
  want: z.array(StreamId).max(1_000),
  /** The local token (local socket, §6.1); on a peer link, the satellite's `peer.token`. */
  token: z.string().min(16).max(256).optional(),
  /**
   * `"peer"`: the primary `botlingd` dialing a satellite (design P). Then `deviceId` is the primary's serverId, the
   * outbox is empty, and `want` / `cursors` name only its own `peer:<deviceId>` stream. Without it no `peer:` stream
   * may be named.
   */
  as: z.literal("peer").optional(),
}).superRefine((hello, ctx) => {
  const own = hello.as === "peer" ? peerStreamId(hello.deviceId) : null;
  const allowed = (stream: string) => (own === null ? !isPeerStream(stream) : stream === own);
  hello.want.forEach((stream, index) => {
    if (!allowed(stream)) ctx.addIssue({ code: "custom", path: ["want", index], message: own ? "a peer reads only its own peer stream" : "a peer stream is read only by a peer" });
  });
  for (const stream of Object.keys(hello.cursors)) {
    if (!allowed(stream)) ctx.addIssue({ code: "custom", path: ["cursors", stream], message: own ? "a peer reads only its own peer stream" : "a peer stream is read only by a peer" });
  }
  if (own !== null && hello.outbox.length > 0) ctx.addIssue({ code: "custom", path: ["outbox"], message: "a peer sends no commands" });
  hello.outbox.forEach((body, index) => {
    if (isPeerStream(body.slot.target)) ctx.addIssue({ code: "custom", path: ["outbox", index, "slot", "target"], message: "a peer stream takes no commands" });
  });
});

export const WelcomeServer = z.strictObject({
  id: ServerId,
  name: z.string().min(1).max(200),
  state: ServerState,
  since: z.number().int().nonnegative().nullable(),
});
export type WelcomeServer = z.infer<typeof WelcomeServer>;

/**
 * The key in `welcome.views` with which a server says its `chat.send` takes `uploads` (value: the version, 1). A server
 * without it refuses such a command as a malformed frame and would be sent it again for ever, so a front end sends none
 * to it (remote/daemon-port.ts). `views` is an open record: every build reads a welcome with or without the key.
 */
export const WELCOME_UPLOADS = "uploads";
/**
 * The key in `welcome.views` with which a server says its `plugins.web` takes `byRef` and `need` (value: 1). A window asks
 * with them only then: a server without them refuses the whole frame, which ends the session.
 */
export const WELCOME_PLUGIN_WEB_BY_REF = "pluginWebByRef";
/**
 * The key in `welcome.views` with which a server says its `chat.snapshot` takes `botsOnly: true` (value: 1). Older
 * servers (which check `chat.snapshot` as a strict object) leave it out, so a front end falls back to an ordinary
 * `chat.snapshot` without triggering a malformed-frame disconnect.
 */
export const WELCOME_BOTS_ONLY = "botsOnly";
/** The same for `chat.search` (value: the version, 1): a front end offers no search of chats without it. */
/** `chat.open` takes `have` (the keys of lines the client holds) and answers with `lineKeys`. */
export const WELCOME_HELD_LINES = "heldLines";
export const WELCOME_CHAT_SEARCH = "chatSearch";
/**
 * The same for `files.add` with `clipboard` (value: 1): an older server refuses the whole frame, so a window never
 * stores or sends one for it (main-v3/adapter-types.ts `oldServerRefusal`).
 */
export const WELCOME_CLIPBOARD_FILES = "clipboardFiles";
/**
 * The key in `welcome.views` with which a server says it hands the model the window's smaller copy of a picture too large
 * for it (value: 1; core/model-picture.ts). A window tells the user when a picture needs one and the server lacks it.
 */
export const WELCOME_MODEL_PICTURES = "modelPictures";
/** The same for `doctor.update` (value: 1): 4.0.0 has only the command it replaced, and ends the link on this one. */
export const WELCOME_ENGINE_UPDATES = "engineUpdates";

export const Welcome = msg("welcome", {
  serverId: ServerId,
  protocol: z.strictObject({ min: z.number().int().min(1), max: z.number().int().min(1) }).refine((range) => range.min <= range.max, { message: "min above max" }),
  minFeVersion: Version,
  rosterDigest: EntryHash.nullable(),
  servers: z.array(WelcomeServer).max(64),
  /** The owner's `next` for this front end's current epoch, per target this server owns (§11.4). */
  next: z.record(Target, z.number().int().min(1)),
  views: z.record(z.string().max(100), z.unknown()),
  /** Only in a satellite's welcome to a peer session: its bundle, its allowed folders and what it offers (design P). */
  peer: PeerWelcome.optional(),
});

// ---------------------------------------------------------------------------------------------
// Streams (§8)

export const Sub = msg("sub", { stream: StreamId, cursor: Cursor.nullable() });
export const Unsub = msg("unsub", { stream: StreamId });
/** The reader applied everything up to `cursor`. */
export const Ack = msg("ack", { stream: StreamId, cursor: Cursor });
/** Older lines before message `before` (the `chat.history` paging, §8.4). */
export const History = msg("history", { req: ReqId, stream: StreamId, before: Id, bytes: z.number().int().min(1024).max(8 * 1024 * 1024).optional() });
/** One page of older lines; `logId` is the incarnation it was read from. */
export const HistoryPage = msg("history.page", {
  req: ReqId, stream: StreamId, logId: LogId, messages: z.array(MessageView).max(2_000), hasMore: z.boolean(), older: z.number().int().nonnegative(),
});

/** Entries `from`…`to` of one incarnation; `prevHash` is the hash before `from` (§8.1). */
export const Batch = msg("batch", {
  stream: StreamId, logId: LogId, from: Seq.min(1), to: Seq.min(1), prevHash: EntryHash, entries: z.array(Entry).min(1).max(BATCH_ENTRIES_LIMIT), more: z.boolean(),
}).superRefine((batch, ctx) => {
  if (batch.to - batch.from + 1 !== batch.entries.length) ctx.addIssue({ code: "custom", path: ["entries"], message: "entries do not cover from…to" });
  batch.entries.forEach((entry, index) => {
    if (entry.stream !== batch.stream || entry.logId !== batch.logId) ctx.addIssue({ code: "custom", path: ["entries", index], message: "entry of another stream or logId" });
    if (entry.seq !== batch.from + index) ctx.addIssue({ code: "custom", path: ["entries", index, "seq"], message: "seq out of order" });
  });
});
/** This local subscription ended before it could supply a usable view. Other streams stay attached. */
export const SubError = msg("sub.error", { stream: StreamId.refine((stream) => stream.startsWith("bot:")), code: z.enum(["not_found", "forbidden", "too_large", "internal"]) });
/** The read model at `seq` (newest page of messages, open cards, bot state), then entries after it (§8.4). */
export const Snap = msg("snap", { stream: StreamId, logId: LogId, seq: Seq, hash: EntryHash, view: z.record(z.string().max(100), z.unknown()) });
/**
 * The stream has a new incarnation `logId`; `retired` lists every earlier one with the last seq the restore kept of it.
 * A reader never goes back to a retired logId (§7.6, §8.3, D50).
 */
export const Reset = msg("reset", {
  stream: StreamId, logId: LogId, retired: z.array(z.strictObject({ logId: LogId, keptSeq: Seq })).min(1).max(1_000), reason: z.enum(["restored", "rewind"]),
  /** A restore from a backup: when that backup was taken (ms), so the window can say "restored to <time>". */
  restoredTo: z.number().int().nonnegative().optional(),
}).refine((reset) => !reset.retired.some((old) => old.logId === reset.logId), { message: "the new logId cannot be retired", path: ["retired"] });

// ---------------------------------------------------------------------------------------------
// Live channel (§9.2)

export const Live = msg("live", {
  stream: StreamId, turnId: Id, seg: z.number().int().nonnegative(), rev: z.number().int().nonnegative(), at: z.number().int().nonnegative(), text: z.string().max(200_000),
});
export const LiveResync = msg("live.resync", { stream: StreamId });

// ---------------------------------------------------------------------------------------------
// Commands (§11)

export const Cmd = z.strictObject({ t: z.literal("cmd"), ...CmdBody.shape })
  .refine((body) => body.floor <= body.slot.n, { message: "floor must not be above the slot's n", path: ["floor"] });
/** The origin no longer wants slot `slot` (§11.3). */
export const Cancel = msg("cancel", { slot: Slot });
/**
 * The slot's outcome, from the owner's incarnation `logId` (D50); `seq` is the entry that carried it, or null when
 * nothing was appended (`slot conflict`). Sent again for every duplicate.
 */
export const CmdResult = msg("cmd.result", { slot: Slot, outcome: Outcome, logId: LogId, seq: Seq.min(1).nullable() })
  .refine(
    (result) => result.seq !== null || (result.outcome.kind === "refused" && (result.outcome.reason === "slot conflict" || result.outcome.reason === "revoked" || result.outcome.reason === "invalid")),
    { message: "only a slot conflict, a revoked owner or a command that could not be sent has no entry", path: ["seq"] },
  );
/** Sent to an earlier incarnation of the owner: re-send with `inc` once you have its `reset`. Not an outcome (D49). */
export const CmdRetry = msg("cmd.retry", { slot: Slot, inc: LogId });
/**
 * The answer to a `cancel` that came before the slot was decided (D59): the cancel is committed, the slot will be
 * `cmd.cancelled`. A cancel of a slot already decided is answered by that slot's stored `cmd.result` instead.
 */
export const CancelNoted = msg("cancel.noted", { slot: Slot });

// ---------------------------------------------------------------------------------------------
// Reads that need no slot (§11.1): local socket requests answered by `res`

/** A `peer`-scope command (contract/peer.ts) is asked only on a peer link, and a peer link asks only those (roles.ts `peerRefusal`). */
export const Req = msg("req", { req: ReqId, cmd: Command });
export const Res = z.union([
  msg("res", { req: ReqId, ok: z.literal(true), result: z.unknown() }),
  msg("res", { req: ReqId, ok: z.literal(false), error: WireError }),
]);
/** The most UTF-16 units of a `res` one `res.part` carries: even all escaped (6 bytes each) it fits a frame. */
export const RES_PART_CHARS = 32 * 1024;
/** The most parts one answer is cut into (a `res` of at most 64 Mi characters of JSON). */
export const RES_PARTS_MAX = 2048;
/**
 * A `res` too large for one frame: its JSON text cut into `n` parts, sent in order (`i` from 0).
 * The front end joins the texts and reads them as the `res` frame they are (same `req`).
 */
export const ResPart = msg("res.part", {
  req: ReqId, i: z.number().int().min(0).max(RES_PARTS_MAX - 1), n: z.number().int().min(2).max(RES_PARTS_MAX), text: z.string().min(1).max(RES_PART_CHARS),
}).refine((part) => part.i < part.n, { message: "i is below n", path: ["i"] });

// ---------------------------------------------------------------------------------------------
// Content, local part (§9A.4): Electron main asks the server for the pinned file of a reference

export const ContentFind = msg("content.find", { req: ReqId, botId: BotId, line: Id, url: z.string().min(1).max(8_000) });
export const ContentFound = msg("content.found", {
  req: ReqId,
  ref: z.strictObject({
    owner: ServerId, id: LocalContentId, type: z.string().min(1).max(200), state: ContentRef.shape.state,
    entry: EntryRef,
  }).nullable(),
});
export const ContentOpen = msg("content.open", {
  req: ReqId, owner: ServerId, id: LocalContentId, variant: z.string().min(1).max(100), entry: EntryRef,
});
/** The stat signature main re-checks before it streams a line's file as it is now (§9A.3). Nanoseconds and inodes as decimal text. */
export const StatSignature = z.strictObject({ size: z.number().int().nonnegative(), mtimeNs: z.string().regex(/^[0-9]{1,24}$/), ino: z.string().regex(/^[0-9]{1,24}$/) });
/** One SHA-256 per 1 MiB of a file, as the raw digests one after another in base64 (≤ 5,625 chunks in one frame). No longer sent since 2026-12-15. */
export const ChunkHashes = z.string().max(240_000).regex(/^[A-Za-z0-9+/]*={0,2}$/);
export const CONTENT_CHUNK_BYTES = 1024 * 1024;
export const ContentFile = msg("content.file", {
  req: ReqId, id: LocalContentId, path: z.string().min(1).max(4_096), type: z.string().min(1).max(200), pin: ContentRef.shape.pin, sig: StatSignature,
  chunkHashes: ChunkHashes.optional(),
});
export const ContentGone = msg("content.gone", { req: ReqId, id: LocalContentId, reason: z.enum(["changed", "deleted", "denied", "offline", "too-large"]) });

// ---------------------------------------------------------------------------------------------
// Admin, local socket only: `botlingd plugins` CLI

export const Admin = msg("admin", { req: ReqId, op: AdminOp });

// ---------------------------------------------------------------------------------------------
// The server's requests of the attached window (local socket; core app ops)

const ShellArgs = z.record(z.string().max(100), z.string().max(64_000));
export const ShellScreenshot = msg("shell.screenshot", { req: ReqId, args: ShellArgs.optional() });
// Not sent since the bot browser tools were removed (2026-12-27); kept so a botlingd from before is understood, and refused.
export const ShellBrowser = msg("shell.browser", { req: ReqId, args: ShellArgs.optional() });
export const ShellInstall = msg("shell.install", { req: ReqId, args: ShellArgs.optional() });
export const ShellQuit = msg("shell.quit", { req: ReqId, args: ShellArgs.optional() });
export const ShellSeal = msg("shell.seal", { req: ReqId, text: z.string().max(100_000) });
export const ShellOpen = msg("shell.open", { req: ReqId, sealed: z.string().max(140_000) });
export const ShellDone = msg("shell.done", { req: ReqId, ok: z.boolean(), file: z.string().max(4_096).optional(), error: z.string().max(2_000).optional(), data: z.unknown().optional() });

// ---------------------------------------------------------------------------------------------
// Session (§5.2)

export const Ping = msg("ping", { at: z.number().int().nonnegative().optional() });
export const Bye = msg("bye", { reason: z.enum(["role", "malformed", "too-large", "version", "token", "closing", "dead", "revoked", "unsettled"]), detail: z.string().max(500).optional(), slot: Slot.optional() });

/** Every v1 local-session message schema, by its `t`. */
export const MESSAGES = {
  hello: Hello, welcome: Welcome,
  sub: Sub, unsub: Unsub, ack: Ack, history: History, "history.page": HistoryPage,
  batch: Batch, snap: Snap, reset: Reset, "sub.error": SubError,
  live: Live, "live.resync": LiveResync,
  cmd: Cmd, cancel: Cancel, "cmd.result": CmdResult, "cmd.retry": CmdRetry,
  "cancel.noted": CancelNoted,
  req: Req, res: Res, "res.part": ResPart,
  "content.find": ContentFind, "content.found": ContentFound, "content.open": ContentOpen, "content.file": ContentFile, "content.gone": ContentGone,
  admin: Admin,
  "shell.screenshot": ShellScreenshot, "shell.browser": ShellBrowser, "shell.install": ShellInstall, "shell.quit": ShellQuit, "shell.seal": ShellSeal, "shell.open": ShellOpen, "shell.done": ShellDone,
  ping: Ping, bye: Bye,
} as const;
export type MessageType = keyof typeof MESSAGES;
export type Message = { [T in MessageType]: z.infer<(typeof MESSAGES)[T]> }[MessageType];
export type MessageOf<T extends MessageType> = z.infer<(typeof MESSAGES)[T]>;
