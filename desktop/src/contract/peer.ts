// The `peer` commands (design P, docs/remote-server-ssh.md "`peer` requests"): what the primary `botlingd` asks a
// satellite, as `req` on a peer link. Scope `peer` (protocol/scopes.ts): accepted only from a peer session, refused from
// every other session and never grantable to a plugin (`CommandTypeEnum` leaves them out). Spread into `BASE_COMMANDS`.
import { z } from "zod";
import { ContractId } from "./editor-card";
import { Effort, ModelId } from "./model-discovery";
import { BotId, Engine } from "./views";

/**
 * The most JSON-escaped UTF-8 bytes of one peer command (`peer.worker.start`, `peer.worker.send`): the frame limit
 * (256 KiB, protocol/frame.ts `FRAME_LIMIT`) less 4 KiB for the `req` envelope, so every schema-valid command fits a frame.
 */
export const PEER_COMMAND_BYTES = 252 * 1024;
/** The most bytes one `peer.content.read` asks for. Its base64 answer is larger than a frame and goes as `res.part`s. */
export const PEER_READ_MAX_BYTES = 256 * 1024;
/** The most keys one `peer.worker.status` names (and the most items its answer has). */
export const PEER_STATUS_MAX = 500;

const encoder = new TextEncoder();
/** UTF-8 bytes of a value's JSON text (escapes included). */
function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}
const fitsFrame = { message: `the command is over ${PEER_COMMAND_BYTES} bytes of JSON` };

/** `sha256(JSON.stringify([primary serverId, bot id, task_id, run]))` as 64 lower-case hex digits: one per run. */
export const PeerKey = z.string().regex(/^[0-9a-f]{64}$/);
/** One of the satellite's allowed folders, by id (a path part: "." and ".." fail). */
export const PeerFolderId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/** A worker on the satellite, by the satellite's id for it. */
export const PeerWorkerId = ContractId;
/** The primary's `task_id` the worker belongs to. */
export const PeerTaskId = z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:-]+$/);
/** The run of a task (1 for the first, +1 for each `app_send_message`). */
export const PeerRun = z.number().int().min(1).max(1_000_000);
/** An approval's id, as the satellite wrote it in its `peer:` entry. */
export const PeerApprovalId = z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:-]+$/);
/** A display text: one clean line, no control characters or line separators. */
const OneLine = (max: number) => z.string().min(1).max(max).regex(/^[^\p{Cc}\u2028\u2029]+$/u, "one line without control characters");
/** Worker text (instructions, a message), free text; the whole command's bytes are capped by `PEER_COMMAND_BYTES`. */
const WorkerText = z.string().min(1).max(PEER_COMMAND_BYTES);

/**
 * A path inside an allowed folder: relative, `/`-separated, no empty, "." or ".." part, no NUL, at most 4,096 UTF-8
 * bytes. The satellite checks containment again through one opened descriptor (CS-17); this only refuses early.
 */
export const PeerRelativePath = z.string().min(1).max(4_096).refine(
  (path) => !path.includes("\u0000") && path.split("/").every((part) => part !== "" && part !== "." && part !== "..") && encoder.encode(path).length <= 4_096,
  { message: "a relative path inside the folder" },
);

export const PEER_COMMANDS = [
  /** Start a worker in an allowed folder; a known `key` returns its worker with `created: false` and starts nothing. */
  z.strictObject({
    type: z.literal("peer.worker.start"),
    key: PeerKey,
    folder: PeerFolderId,
    engine: Engine,
    model: ModelId.optional(),
    effort: Effort.optional(),
    /** The starting bot's worker permission setting, as local workers get it. */
    bypassPermissions: z.boolean(),
    name: OneLine(200),
    instructions: WorkerText,
    /** The starting bot's id on the primary: the satellite keeps one worker owner per primary bot id (R10). */
    botId: BotId,
    bot: OneLine(200),
    task: PeerTaskId,
    run: PeerRun,
  }).refine((cmd) => jsonBytes(cmd) <= PEER_COMMAND_BYTES, fitsFrame),
  /** A follow-up run (`app_send_message`); `key` is this run's: a repeated key returns the first answer. */
  z.strictObject({ type: z.literal("peer.worker.send"), key: PeerKey, worker: PeerWorkerId, run: PeerRun, message: WorkerText })
    .refine((cmd) => jsonBytes(cmd) <= PEER_COMMAND_BYTES, fitsFrame),
  /** Cancel the worker that any run's `key` names (works before the primary learned the worker id); idempotent. */
  z.strictObject({ type: z.literal("peer.worker.cancel"), key: PeerKey }),
  z.strictObject({ type: z.literal("peer.worker.status"), keys: z.array(PeerKey).min(1).max(PEER_STATUS_MAX) }),
  /** The answer to an approval the satellite sent on the `peer:` stream. An unknown or expired id is a deny there. */
  z.strictObject({
    type: z.literal("peer.worker.approve"), key: PeerKey, approval: PeerApprovalId, decision: z.enum(["allow", "deny"]), reason: z.string().max(2_000).optional(),
  }),
  z.strictObject({
    type: z.literal("peer.content.read"),
    folder: PeerFolderId,
    path: PeerRelativePath,
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    length: z.number().int().min(1).max(PEER_READ_MAX_BYTES),
  }),
] as const;

type PeerCommandType = (typeof PEER_COMMANDS)[number]["shape"]["type"]["value"];
/** Every peer command name (`plugin.grant` may not name one: `CommandTypeEnum` excludes them). */
export const PEER_COMMAND_TYPES = PEER_COMMANDS.map((schema) => schema.shape.type.value) as [PeerCommandType, ...PeerCommandType[]];

// ---------------------------------------------------------------------------------------------
// Answers (`res.result` of each peer command; `res` itself carries `result: unknown`)

/** `peer.worker.start`: the worker for this key; `created: false` when the key was known (nothing started). */
export const PeerStartResult = z.strictObject({ worker: PeerWorkerId, created: z.boolean() });
export type PeerStartResult = z.infer<typeof PeerStartResult>;
/** `peer.worker.send`: taken, the worker is busy, or it has ended. */
export const PeerSendResult = z.strictObject({ state: z.enum(["accepted", "busy", "ended"]) });
export type PeerSendResult = z.infer<typeof PeerSendResult>;
/** `peer.worker.cancel`: noted (idempotent, as `cancel.noted`). */
export const PeerCancelResult = z.strictObject({ noted: z.literal(true) });
export type PeerCancelResult = z.infer<typeof PeerCancelResult>;
/** How a worker run ended on the satellite. */
export const PeerOutcome = z.enum(["done", "failed", "cancelled"]);
/** One item per key asked: `unknown`, or the worker, its run and state (`ended` with its outcome). */
export const PeerStatusItem = z.discriminatedUnion("state", [
  z.strictObject({ key: PeerKey, state: z.literal("unknown") }),
  z.strictObject({ key: PeerKey, worker: PeerWorkerId, run: PeerRun, state: z.literal("running") }),
  z.strictObject({ key: PeerKey, worker: PeerWorkerId, run: PeerRun, state: z.literal("ended"), outcome: PeerOutcome }),
  z.strictObject({ key: PeerKey, worker: PeerWorkerId, run: PeerRun, state: z.literal("interrupted") }),
]);
export const PeerStatusResult = z.strictObject({ items: z.array(PeerStatusItem).max(PEER_STATUS_MAX) });
export type PeerStatusResult = z.infer<typeof PeerStatusResult>;
/** `peer.worker.approve`: applied, or the id was unknown (the satellite denied it). */
export const PeerApproveResult = z.strictObject({ state: z.enum(["applied", "unknown"]) });
export type PeerApproveResult = z.infer<typeof PeerApproveResult>;

/** The bytes a padded base64 text decodes to. */
function base64Bytes(data: string): number {
  return (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
}
/** `peer.content.read`: the bytes read (base64, at most `PEER_READ_MAX_BYTES`) and the file's size when read. */
export const PeerReadResult = z.strictObject({
  data: z.string().max(Math.ceil(PEER_READ_MAX_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]*={0,2}$/)
    .refine((data) => data.length % 4 === 0 && base64Bytes(data) <= PEER_READ_MAX_BYTES, { message: `padded base64 of at most ${PEER_READ_MAX_BYTES} bytes` }),
  size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type PeerReadResult = z.infer<typeof PeerReadResult>;

// ---------------------------------------------------------------------------------------------
// Entries of the `peer:<primary>` stream (card R11, docs/remote-server-ssh.md "The `peer:` stream")
//
// Each is also an entry kind of the protocol (protocol/entries.ts `ProtocolEntryEvent`): `peer.event`, `peer.report`,
// `peer.note`, `peer.interrupted`. Every body names the run by its `key` (the `start` or `send` key the primary
// recorded), the satellite's worker id and the primary's run number. A run gets exactly one `peer.report` or one
// `peer.interrupted`, never both (the satellite settles it once, in the transaction that writes that entry).

/**
 * The most JSON-escaped UTF-8 bytes of one `peer:` entry (the whole entry, header fields and hash included): well under
 * the frame limit (256 KiB) less the batch envelope, so every entry fits one `batch`. A longer event or report text is
 * cut to fit; the satellite worker's ledger keeps the whole report.
 */
export const PEER_ENTRY_BYTES = 192 * 1024;
const PeerRunRef = { key: PeerKey, worker: PeerWorkerId, run: PeerRun };
/** One normalized worker event (core/worker-core/events.ts `WorkerEvent`) as an object with its own `type`. */
export const PeerWorkerEvent = z.record(z.string(), z.unknown()).refine((event) => typeof event.type === "string" && event.type.length > 0 && event.type.length <= 64, { message: "a worker event with its type" });
/** `peer.event`: one worker event of a run (text deltas joined, see workers.ts; `process` is never sent). */
export const PeerEventBody = z.strictObject({ ...PeerRunRef, event: PeerWorkerEvent });
/** `peer.report`: the run ended; its outcome and the worker's report text. */
export const PeerReportBody = z.strictObject({ ...PeerRunRef, outcome: PeerOutcome, text: z.string().max(PEER_ENTRY_BYTES) });
/** `peer.note`: an app_notify_owner from the run under way. */
export const PeerNoteBody = z.strictObject({
  ...PeerRunRef, kind: z.enum(["report", "question"]), name: z.string().max(200), message: z.string().max(PEER_ENTRY_BYTES),
  files: z.array(z.string().max(4_096)).max(100),
});
/**
 * `peer.interrupted`: the satellite's `botlingd` stopped or crashed while the run was under way (`turn.interrupted`
 * semantics, protocol/interrupted.ts): the run is over and is never run again by itself; the head decides.
 */
export const PeerInterruptedBody = z.strictObject({ ...PeerRunRef, reason: z.literal("restart") });
export type PeerEventBody = z.infer<typeof PeerEventBody>;
export type PeerReportBody = z.infer<typeof PeerReportBody>;
export type PeerNoteBody = z.infer<typeof PeerNoteBody>;
export type PeerInterruptedBody = z.infer<typeof PeerInterruptedBody>;

// ---------------------------------------------------------------------------------------------
// The satellite's `welcome` to a peer (`welcome.peer`)

/** An installed bundle: `<package version>+<bundle sha256>`. */
export const PeerBundle = z.string().regex(/^[0-9A-Za-z.-]{1,40}\+[0-9a-f]{64}$/);
/** One allowed folder as the satellite enforces it: id and label as path parts, the absolute real path. */
export const PeerFolder = z.strictObject({
  id: PeerFolderId,
  label: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  path: z.string().min(2).max(4_096).refine((path) => path.startsWith("/") && !path.includes("\u0000") && encoder.encode(path).length <= 4_096, { message: "an absolute path" }),
});
/** What the satellite offers, checked in the service's environment. The primary offers a place only for what is declared. */
export const PeerCapabilities = z.strictObject({
  engines: z.array(z.strictObject({ engine: Engine, found: z.boolean(), signedIn: z.boolean() })).max(8)
    .refine((engines) => new Set(engines.map((row) => row.engine)).size === engines.length, { message: "each engine once" }),
  contentRead: z.boolean(),
  /** The `peer.worker.start` version the satellite speaks. */
  workerStart: z.number().int().min(1).max(1_000),
  approvals: z.boolean(),
});
export type PeerCapabilities = z.infer<typeof PeerCapabilities>;
/**
 * The most JSON-escaped UTF-8 bytes of a satellite's folder list (CS-10): 64 folders of 4 KiB paths (control characters
 * escaped six-fold) would be far over a frame, and a `welcome` that does not fit is never sent. 192 KiB leaves the rest
 * of the `welcome` (server entry, bundle, capabilities: under 2 KiB) 64 KiB of room under `FRAME_LIMIT`.
 */
export const PEER_FOLDERS_BYTES = 192 * 1024;
/** A satellite's allowed folders: each id once, the whole list within `PEER_FOLDERS_BYTES` (satellite.json and `welcome.peer`). */
export const PeerFolders = z.array(PeerFolder).max(64)
  .refine((folders) => new Set(folders.map((folder) => folder.id)).size === folders.length, { message: "each folder id once" })
  .refine((folders) => jsonBytes(folders) <= PEER_FOLDERS_BYTES, { message: `the folder list is over ${PEER_FOLDERS_BYTES} bytes of JSON` });
export const PeerWelcome = z.strictObject({
  bundle: PeerBundle,
  folders: PeerFolders,
  capabilities: PeerCapabilities,
});
export type PeerWelcome = z.infer<typeof PeerWelcome>;
