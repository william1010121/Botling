// Remote v1 (docs/remote-v1.md): what a paired device and a host agent say inside the relay's `d` strings. JSON, one
// message per `d`. The relay never reads them. The host answers only the operations listed in `REMOTE_OPS`: a fixed
// whitelist, separate from botlingd's session dispatch (no `cmd`, `req`, `shell.*`, `content.*` or `admin` reaches a device).
import { z } from "zod";
import { UPLOAD_ID, UPLOADS_LIMIT } from "../contract";
import { HTML_RENDER_ID } from "../contract/html-render";
import { MAX_SEND_BYTES, MAX_SEND_CHARS, sendBytes, SHORT_SEND_CHARS } from "./limits";

/** Largest serialized UTF-8 `d` the host sends (well under the relay's 2 MiB frame limit, leaving room for the envelope). */
export const MAX_D_BYTES = 192 * 1024;
/** Whether an answer with this result fits one `d` (its real serialized UTF-8 size, with room for the envelope). */
export function fitsOneFrame(result: unknown): boolean {
  return Buffer.byteLength(JSON.stringify({ t: "res", id: "x".repeat(40), ok: true, result })) <= MAX_D_BYTES - 1_024;
}
/** Most chat lines one read gives (`chat.read`'s `limit`); a chart is given only for a line among them. */
export const MAX_READ_LINES = 80;
/** Longest text of one chat line a device gets; a longer line is cut and marked `cut`. */
export const MAX_LINE_CHARS = 16_000;
export { MAX_SEND_BYTES, MAX_SEND_CHARS, SHORT_SEND_CHARS };
/** Largest picture a device may upload (botlingd takes no larger), the most one message carries, and one chunk. */
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_UPLOADS = UPLOADS_LIMIT;
export const MAX_CHUNK_BYTES = 96 * 1024;
export const UPLOAD_MIMES = ["image/jpeg", "image/png"] as const;
/** Largest file a device may read (`file.read`), and the most one piece carries (base64 of it fits one `d`). */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_FILE_CHUNK = 128 * 1024;
/** Longest own words for one question of a group (the contract's `other`). */
export const MAX_OTHER_CHARS = 1_000;
/** Pinned widgets (widgets.ts): the most one bot lists, the largest template or data (UTF-8 bytes), and one gzipped piece. */
export const MAX_WIDGETS = 20;
export const MAX_WIDGET_BYTES = 1024 * 1024;
export const MAX_WIDGET_CHUNK = 96 * 1024;

const Id = z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:-]+$/);
/** A device's idempotency key for one action (one per tap, kept while it waits for a receipt). */
const Key = z.string().min(8).max(80).regex(/^[A-Za-z0-9_-]+$/);
/** A card's place among its line's (the core draws at most 20). */
const CardIndex = z.number().int().min(0).max(19);

/**
 * What this agent adds beyond v1's first version, told to the page in `ready` (`features`): 1 = `watch` and `live`
 * frames, and `have` on `chat.read` / `bots.list`. A page asks for none of it unless told (an older agent closes a
 * device that sends a message it does not know), and an older page never asks. 2 = `turn.stop`, and `chat.answer` with
 * words (`text`, or `{ other }` for one question of a group). 3 = pictures: `upload.begin`, `upload.chunk`, and
 * `uploads` on `chat.send`. 3 is said only while botlingd takes uploads (`welcome.views`, else 2); when that changes,
 * the agent says `ready` again on the same connection.
 */
export const FEATURES = 2;
export const FEATURES_UPLOADS = 3;
/** A picture's id, made by the page (the same rule as botlingd's). */
const UploadId = z.string().regex(UPLOAD_ID);
/** A content hash of one line, bot or waiting item (`h`), as `have` lists them. */
const Hash = z.string().regex(/^[A-Za-z0-9_-]{12}$/);
/** `allow.read`'s hash of what it showed (a sha256, base64url). */
const ShownHash = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/**
 * A number the page makes for one following of a list or a chat (`follow` on its read, or the `follow` message): what
 * the host pushes carries it, so a push for an earlier one is dropped. Only to an agent that says `push` in `ready`.
 */
const Follow = z.number().int().min(1).max(2 ** 31);
export const PUSH_PARTS = ["list", "chat"] as const;
export type PushPart = (typeof PUSH_PARTS)[number];
const Part = z.enum(PUSH_PARTS);
/** Which push of a following (0: none yet). */
const Push = z.number().int().min(0).max(2 ** 40);

/** The engines, and the only fields of one a device may change (`bot.configure`). */
export const REMOTE_ENGINES = ["claude", "codex", "agy"] as const;
export type RemoteEngine = (typeof REMOTE_ENGINES)[number];
export const PREF_FIELDS = ["model", "effort", "workerModel", "workerEffort"] as const;
export type PrefField = (typeof PREF_FIELDS)[number];
/** The only switches `bot.graphic` may change (graphic.ts): visual replies and their two refinements. */
export const GRAPHIC_FIELDS = ["graphicMode", "polishedMode", "slidesMode"] as const;
export type GraphicField = (typeof GRAPHIC_FIELDS)[number];
/** A bot's visual replies as its computer holds them (graphic.ts). `on` absent: nothing to switch; `blocked`: why not. */
export interface RemoteGraphic { on?: boolean; blocked?: "readOnly" | "unsupported"; polished?: true; slides?: true }
/** A model id or effort level (null: the default); which values are taken is the host's to say (prefs.ts). */
const PrefValue = z.string().min(1).max(200).nullable();
/** Pin or Idle: the wanted value and the one the page showed. */
const Listed = z.strictObject({ botId: Id, value: z.boolean(), was: z.boolean() });

/** A chart's id (html_render): 64 lowercase hex digits. */
const RenderId = z.string().regex(HTML_RENDER_ID);

export const REMOTE_OPS = [
  "host.info", "bots.list", "chat.read", "chat.older", "chat.search", "chat.markRead", "render.get", "chat.send", "chat.choose", "chat.answer", "approval.answer", "turn.stop", "receipt",
  "upload.begin", "upload.chunk", "file.read", "work.read", "bot.settings", "bot.configure", "bot.pin", "bot.idle", "bot.graphic", "bot.answer",
  "widgets.read", "widgets.part", "widgets.refresh", "card.read", "card.part", "card.pin", "allow.read", "allow.run",
] as const;
export type RemoteOp = (typeof REMOTE_OPS)[number];

export const OpArgs = {
  "host.info": z.strictObject({}),
  /** `have`: the `h` of bots and waiting items the page holds; those still the same come back as `{ same: h }`. */
  "bots.list": z.strictObject({ have: z.array(Hash).max(600).optional(), follow: Follow.optional() }),
  "chat.read": z.strictObject({
    botId: Id, limit: z.number().int().min(1).max(MAX_READ_LINES).optional(), have: z.array(Hash).max(MAX_READ_LINES * 2).optional(),
    /** Read ahead of a tap: the chat is not followed. Only to an agent whose bot list says `peek`. */
    peek: z.literal(true).optional(),
    follow: Follow.optional(),
  }),
  /**
   * The lines before line `before` of this bot's chat, a page of them (older.ts), back to the start of the chat. An agent
   * that takes it says `history: true` in `ready`.
   */
  "chat.older": z.strictObject({ botId: Id, before: Id, limit: z.number().int().min(1).max(MAX_READ_LINES).optional() }),
  /**
   * The newest lines of the device's chats that say `query` (search.ts). For reading only. An agent whose botlingd can
   * search says `search: true` in `ready`.
   */
  "chat.search": z.strictObject({ query: z.string().min(1).max(100) }),
  /** The chat's newest line (`through`) has been seen: its unread count goes to 0 (remote/mark-read.ts). */
  "chat.markRead": z.strictObject({ botId: Id, through: Id }),
  /**
   * One chart a line of this bot's chat names (`RemoteLine.renders`), nothing else (remote/render.ts). `before` (only to
   * an agent that says `history`): the line after it, for a line further back than a read shows (as `file.read`'s).
   */
  "render.get": z.strictObject({ botId: Id, id: RenderId, before: Id.optional() }),
  /**
   * The steps of one reply (`messageId`) or of one of the bot's own workers (`workerId`), newest page first; `step`: the
   * ones before it. For reading only (worklog.ts). `ready` says `work: true`; an older agent does not know it.
   */
  "work.read": z.strictObject({ botId: Id, messageId: Id.optional(), workerId: Id.optional(), before: Id.optional(), step: z.string().min(1).max(200).optional() })
    .refine((args) => (args.messageId === undefined) !== (args.workerId === undefined)),
  /**
   * `uploads`: pictures already uploaded by this device for this bot; with them the text may be empty. `to`: the engine
   * this message goes to (the computer's `chat.send`); only to an agent that says `answerWith` in `ready`. Text over
   * 8,000 characters: only to an agent that says `longSend`.
   */
  "chat.send": z.strictObject({
    botId: Id, text: z.string().max(MAX_SEND_CHARS).refine((text) => sendBytes(text) <= MAX_SEND_BYTES, "Too large to send."), key: Key, to: z.enum(REMOTE_ENGINES).optional(),
    uploads: z.array(z.strictObject({ uploadId: UploadId, name: z.string().min(1).max(200) })).min(1).max(MAX_UPLOADS).optional(),
  }).refine((args) => args.text.length > 0 || args.uploads !== undefined),
  /** Says what is coming and asks how much of it the host already has (to go on from there). */
  "upload.begin": z.strictObject({
    botId: Id, uploadId: UploadId,
    size: z.number().int().min(1).max(MAX_UPLOAD_BYTES), sha256: z.string().regex(/^[0-9a-f]{64}$/), mime: z.enum(UPLOAD_MIMES),
  }),
  /** One piece at `offset` (base64); sent again, it changes nothing. */
  "upload.chunk": z.strictObject({
    uploadId: UploadId, offset: z.number().int().min(0).max(MAX_UPLOAD_BYTES),
    data: z.string().min(1).max(Math.ceil(MAX_CHUNK_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  }),
  /**
   * A piece of a file a bot's own line links (files.ts): `link` is the hash of the link as written (file-links.ts),
   * never a path; `length` 0 asks only what the file is. After the first piece, `version` says which file it was.
   */
  "file.read": z.strictObject({
    botId: Id, messageId: Id, link: z.string().regex(/^[0-9a-f]{16}$/),
    offset: z.number().int().min(0).max(MAX_FILE_BYTES), length: z.number().int().min(0).max(MAX_FILE_CHUNK),
    version: z.string().regex(/^[A-Za-z0-9_-]{16}$/).optional(),
    before: Id.optional(),
  }).refine((args) => args.offset === 0 || args.version !== undefined),
  /** One button of an ordinary (non-approval) choice, once. */
  "chat.choose": z.strictObject({ botId: Id, messageId: Id, index: z.number().int().min(0).max(19), key: Key }),
  /**
   * A question group where every question takes one option or its own words (`picks`, one per question), or an ordinary
   * choice answered in words instead of a button (`text`). Exactly one of the two; once.
   */
  "chat.answer": z.strictObject({
    botId: Id, messageId: Id, key: Key,
    picks: z.array(z.union([z.number().int().min(0).max(11), z.strictObject({ other: z.string().trim().min(1).max(MAX_OTHER_CHARS) })])).min(1).max(5).optional(),
    text: z.string().trim().min(1).max(SHORT_SEND_CHARS).optional(),
  }).refine((args) => (args.picks === undefined) !== (args.text === undefined)),
  /**
   * One button of a tool approval card (approval.ts), once. `action` and `hash` are what the page showed: a card that
   * reads otherwise now is not answered. An older agent does not know the op, and gives no card to answer.
   */
  "approval.answer": z.strictObject({
    botId: Id, messageId: Id, index: z.number().int().min(0).max(19), action: z.enum(["allowOnce", "alwaysAllow", "deny"]),
    hash: z.string().regex(/^[A-Za-z0-9_-]{43}$/), key: Key,
  }),
  /** Stops that one reply of this bot (botlingd refuses a turn that ended, so an old tap never stops a newer one). */
  "turn.stop": z.strictObject({ botId: Id, turnId: Id, key: Key }),
  "receipt": z.strictObject({ key: Key }),
  /** One bot's settings (prefs.ts), and one change of them. `was`: what the page showed; else `changed`, nothing written. */
  "bot.settings": z.strictObject({ botId: Id }),
  "bot.configure": z.strictObject({ botId: Id, engine: z.enum(REMOTE_ENGINES), field: z.enum(PREF_FIELDS), value: PrefValue, was: PrefValue }),
  "bot.graphic": z.strictObject({ botId: Id, field: z.enum(GRAPHIC_FIELDS), value: z.boolean(), was: z.boolean() }),
  /** Who the bot's new messages go to from now on: the computer's composer pick (`heads.answerWith`). */
  "bot.answer": z.strictObject({ botId: Id, engine: z.enum(REMOTE_ENGINES), was: z.enum(REMOTE_ENGINES) }),
  "bot.pin": Listed,
  "bot.idle": Listed,
  /** The bot's pinned widgets (widgets.ts). `ready` says `widgets: true`; an older agent does not know these three. */
  "widgets.read": z.strictObject({ botId: Id }),
  /** One gzipped piece of a listed pin's template or data; `hash` is the one the list gave. */
  "widgets.part": z.strictObject({ botId: Id, id: Id, part: z.enum(["template", "data"]), hash: z.string().regex(/^[A-Za-z0-9_-]{16}$/), offset: z.number().int().min(0).max(2 * MAX_WIDGET_BYTES) }),
  /** `id`: that pin's ↻; none: what being shown does. Never a command: only what the computer already allowed runs. */
  "widgets.refresh": z.strictObject({ botId: Id, id: Id.optional() }),
  /**
   * The component cards of a line (chat-cards.ts), named by bot, line and place alone (`before`: an older line, as
   * `render.get`). Only a line with `cards` is asked about: an older agent names none.
   */
  "card.read": z.strictObject({ botId: Id, messageId: Id, card: CardIndex, before: Id.optional() }),
  "card.part": z.strictObject({ botId: Id, messageId: Id, card: CardIndex, before: Id.optional(), part: z.enum(["template", "data"]),
    hash: z.string().regex(/^[A-Za-z0-9_-]{16}$/), offset: z.number().int().min(0).max(2 * MAX_WIDGET_BYTES) }),
  /** Pins or unpins the card's component on its bot. Never a command, component or path from the device. */
  "card.pin": z.strictObject({ botId: Id, messageId: Id, card: CardIndex, before: Id.optional(), on: z.boolean(), key: Key }),
  /** What a waiting component would run, and allowing it (allow.ts). `ready` says `allow: true`. Never a command. */
  "allow.read": z.union([z.strictObject({ botId: Id, pin: Id }), z.strictObject({ botId: Id, messageId: Id, card: CardIndex, before: Id.optional() })]),
  "allow.run": z.union([z.strictObject({ botId: Id, pin: Id, hash: ShownHash, key: Key }),
    z.strictObject({ botId: Id, messageId: Id, card: CardIndex, before: Id.optional(), hash: ShownHash, key: Key })]),
} satisfies Record<RemoteOp, z.ZodType>;

/** Device → host. */
export const DeviceMessage = z.discriminatedUnion("t", [
  z.strictObject({ t: z.literal("pair"), v: z.literal(1), name: z.string().min(1).max(60) }),
  z.strictObject({ t: z.literal("ack") }),
  /** The chat this connection shows (null: none): its running reply is sent as `live` frames. Reads nothing new. */
  z.strictObject({ t: z.literal("watch"), botId: Id.nullable() }),
  z.strictObject({ t: z.literal("call"), id: z.string().min(1).max(40), op: z.string().max(40), args: z.unknown() }),
  /** The hashes it holds, in order (the list's `bots` and `waiting`, or a chat's `lines`): send what differs, then changes. */
  z.strictObject({
    t: z.literal("follow"), part: Part, f: Follow, botId: Id.optional(), limit: z.number().int().min(1).max(MAX_READ_LINES).optional(),
    bots: z.array(Hash).max(600).optional(), waiting: z.array(Hash).max(100).optional(), lines: z.array(Hash).max(MAX_READ_LINES * 2).optional(),
  }),
  z.strictObject({ t: z.literal("unfollow"), part: Part }),
  /** Push `n` of following `f` has arrived: the host sends no more than two ahead of this. */
  z.strictObject({ t: z.literal("got"), part: Part, f: Follow, n: Push }),
  /** The page's slow safety check: answered with `same`, with what differs, or with `resync`. */
  z.strictObject({ t: z.literal("check"), part: Part, f: Follow, n: Push }),
]);
export type DeviceMessage = z.infer<typeof DeviceMessage>;

export type RemoteErrorCode = "bad_request" | "forbidden" | "not_found" | "revoked" | "unavailable" | "already_answered" | "not_answerable" | "changed" | "finished" | "too_large" | "busy" | "internal"
  /** A picture of a send is not (or no longer) on the host: upload it again and send under the same key. */
  | "upload_missing"
  /** botlingd takes no pictures (an older app). */
  | "uploads_unsupported"
  /** Too many pictures waiting, or the disk is nearly full. */
  | "quota"
  /** A file being read is not the one its first piece came from. */
  | "changed"
  /** A settings change went out and no answer came: it may still apply. */
  | "unconfirmed"
  /** That widget was refreshed a moment ago. */
  | "too_soon"
  /** The engine asked for is no longer on for this bot. */
  | "engine_off";
export interface RemoteError { code: RemoteErrorCode; message: string }

/** Host → device. */
export type HostMessage =
  /** The device's token; the device answers `ack`, then gets `ready` (the pairing is stored only on the ack). */
  | { t: "paired"; token: string; hostId: string; hostName: string }
  | { t: "pair.refused"; reason: string }
  | { t: "ready"; hostId: string; hostName: string; deviceId: string; expiresAt: number; features?: number; files?: true; reads?: true; history?: true; search?: true;
        work?: true; prefs?: true; graphic?: true; answerWith?: true; widgets?: true; allow?: true; push?: true; longSend?: true }
  /** The running reply of a watched chat: its line's text from `at` on (cut there, then `text` appended). */
  | { t: "live"; botId: string; messageId: string; at: number; text: string }
  | { t: "res"; id: string; ok: true; result: unknown }
  | { t: "res"; id: string; ok: false; error: RemoteError }
  /** Something a device may read changed (no content): `bots` null means the bot list itself. */
  | { t: "changed"; rev: number; bots: string[] | null }
  /**
   * A followed list or chat changed (delta.ts): `head` is the read's result without its lists, which come as runs of what
   * the page holds and whole items (`bots`, `waiting` / `lines`). `same`: nothing differs (to `check`). `resync`: read again.
   */
  | { t: "push"; part: PushPart; f: number; n: number; head: object; bots?: unknown[]; waiting?: unknown[]; lines?: unknown[] }
  | { t: "push"; part: PushPart; f: number; n: number; same: true }
  | { t: "push"; part: PushPart; f: number; resync: true }
  | { t: "revoked" };

// ------------------------------------------------------------------------------------------------
// Views a device gets (narrow copies of the contract views: no paths of the machine's own; an approval card carries what
// it asks to run, as the computer shows it).

/** A tool approval card, whole (approval.ts). */
export interface RemoteApproval {
  /** A hash of the card's text and buttons, sent back with an answer. */
  hash: string;
  tool: string;
  /** Who asks, when not the bot itself. */
  asker: { kind: "worker" | "subagent"; name: string } | null;
  /** Auto mode blocked the call (else it asks before running it). */
  blocked: boolean;
  command: string;
  /** The card's reason and notes, if any. */
  note: string;
  buttons: Array<{ label: string; detail: string | null; action: "allowOnce" | "alwaysAllow" | "deny" }>;
}

/** A line that says the words searched for, with the words around them. */
export interface RemoteHit { botId: string; id: string; role: string; time: string; before: string; match: string; after: string }
export interface RemoteFound { hits: RemoteHit[]; more: boolean; superseded?: true }

export interface RemoteWorker {
  id: string; title: string; status: "running" | "completed" | "failed" | "stopped"; startedAt: number; endedAt: number | null; waiting: string | null;
  /** The engine it runs on (its icon); null: not known. */
  engine: "claude" | "codex" | "agy" | null;
  /** A running worker's last step (≤ 200 chars); null: finished, not read, or none yet. */
  step: string | null;
  /**
   * Its run ended and it waits for a job (`app_wait`): the wait's label (≤ 80 chars). `status` says how the run ended,
   * so an older page lists it nowhere. Absent: not waiting (or an older agent).
   */
  held?: string;
}
export interface RemoteBot {
  id: string; name: string; role: "main" | "manager" | "bot"; avatar: string; parent: string | null;
  phase: string; working: boolean; unread: number; problem: string | null; job: string | null;
  /** Tool approvals waiting on it, those of its chat that never expire included (not earlier ones). */
  approvals: number;
  /**
   * Those a device may answer (`here` of them): the oldest one's line, tool and one line of what it would run. Absent:
   * none (or an older agent): they are answered on the computer.
   */
  ask?: { here: number; messageId: string; tool: string; text: string };
  /** Its first "In progress" line, when it has one. */
  doing: string | null;
  workers: RemoteWorker[];
  /** Pinned in the desktop's left column (settings.json `pinnedBots`). */
  pinned: boolean;
  /** In the desktop's Idle group (settings.json `idleBots`); absent: not known (an older agent or app). */
  idle?: boolean;
  /** Its place in the group that holds it: in Idle the order sent there, else the order pinned. */
  rank?: number;
  /** Its face colour as the desktop settled it (`#RRGGBB`, settings.json `botColors`); null: its shape's own. */
  color: string | null;
  /** The Maintainer bot. */
  maintainer: boolean;
  /** Its visual replies (absent: an older agent; `ready` says `graphic` when they can be changed). */
  graphic?: RemoteGraphic;
  /** When its chat's newest line was said (ISO-8601); null: not known. */
  lastAt: string | null;
  /**
   * An idle bot's last said sentence (≤ 80 chars), when it was read; left out when a list does not fit even without
   * finished workers (neither marks it `cut`).
   */
  last?: string;
}
/**
 * `bots.list`'s answer. A list that does not fit one `d` whole loses, in this order, finished workers (newest 3 kept per
 * idle bot, then 10, 3, none per bot) and the `last` sentences; neither marks it `cut`. Then `cut`: the waiting items'
 * option details, their questions and options (kept on the first half, quarter, … of the items), running workers,
 * waiting items (halved), then the last bots; what a cut list leaves out shows only on the computer.
 */
export interface RemoteBotList { hostId: string; rev: number; bots: RemoteBot[]; waiting: RemoteWaiting[]; cut?: true; peek?: true }
export interface RemoteWaiting {
  botId: string; messageId: string | null; text: string; at: string | null; answerable: boolean;
  /** The user wrote in this chat after it was asked (the page files it under earlier questions); absent: no, or not known. */
  replied?: true;
  /** The question itself (the asking line's last paragraph, ≤ 400 chars), when the line was read. */
  question?: string;
  /** An ordinary choice's options (answered with `chat.choose`). */
  choices?: RemoteChoice[];
  /** A question group, every question single-choice (answered with `chat.answer`). */
  questions?: RemoteQuestion[];
}
export interface RemoteChoice { label: string; detail: string | null; recommended: boolean }
export interface RemoteQuestion { question: string; options: RemoteChoice[] }
export interface RemoteLine {
  /** It has steps to open (`work.read`): how many tool calls. */
  work?: number;
  id: string; role: "user" | "bot" | "relay" | "notice" | "error"; text: string; time: string; state: string | null; cut: boolean;
  /** An ordinary choice (no tool approval): its buttons, and what was picked. */
  choices?: RemoteChoice[]; chosen?: number | null;
  /** A question group, every question single-choice. */
  questions?: RemoteQuestion[]; picked?: number[] | null;
  /** The bot asked something the device may answer now (once). */
  answerable?: boolean;
  /** It asks for an approval or something the device may not answer: shown, answered on the computer. */
  elsewhere?: true;
  /**
   * A tool approval card shown whole: a newer page draws it, and answers it with `approval.answer` while `answerable`
   * (`chosen`: what was picked; `closed`: the words it was closed with instead). `elsewhere` stays for older pages.
   */
  approval?: RemoteApproval; closed?: string;
  /** An open tool approval whose card does not hold all it would run (too long, cut, or its tool): answered on the computer. */
  approvalCut?: true;
  /** An open approval that never expires (auto mode's blocked call): an earlier one is counted as earlier questions are. */
  lasts?: true;
  /** What went with the line: names only, no paths and no way to read them. */
  attachments?: Array<{ name: string; kind: "image" | "video" | "file" }>;
  /** Charts the bot drew for this line (html_render): placed at their `<render id="…"/>` line in `text`, else above it. */
  renders?: RemoteRenderRef[];
  /** Component cards the line shows (`<show>`), placed at `at` in `text` (null: after it); read with `card.read`. */
  cards?: RemoteCardRef[];
}
/** `rev`: changes when the card's data or state does, so the page reads it again. */
export interface RemoteCardRef { index: number; name: string; at: number | null; rev: string }
/**
 * `card.read`'s answer: what a card is drawn from, never its command, folder, detail or error. `state`: `ok` drawn;
 * `running` / `failed` / `approve` (its command waits for permission on the computer) / `empty` (its command has not run)
 * are of a card with a command; `gone` no such component; `large` over the cap; `computer` drawn only there.
 */
export interface RemoteCard {
  name: string;
  state: "ok" | "running" | "failed" | "approve" | "empty" | "gone" | "large" | "computer";
  /** Hashes of its template and data (`card.part`); absent when there is nothing to draw. */
  template?: string; data?: string;
  sizes?: string[];
  /** It names pictures of the computer's, which a device does not get. */
  pictures?: true;
  /**
   * What a pin would be, by the computer's rules: `card` this card's own command; `live` the component's own command (the
   * card is a snapshot); `none` no command, so there is nothing to pin; `off` the computer's Board is not there.
   */
  pin: "card" | "live" | "none" | "off";
}
export interface RemoteCardPin { state: "pinned" | "unpinned" | "not_done" | "unconfirmed" }
/** What `allow.read` / `allow.run` are about: a pin of a bot, or a card in one of its lines. */
export type RemoteAllowTarget = { botId: string; pin: string } | { botId: string; messageId: string; card: number; before?: string };
/** `allow.read`'s answer: what the computer's "Allow and run" sheet shows, whole. `hash`: what `allow.run` answers to. */
export interface RemoteAllow { name: string; folder: string; command: string; detail: string | null; hash: string }
export interface RemoteAllowRun { state: "allowed" | "not_done" | "unconfirmed" }
/** A chart a line names: its id (for `render.get`), title and the height the bot asked for (CSS px), if it did. */
export interface RemoteRenderRef { id: string; title: string; height: number | null }
/** `upload.begin` / `upload.chunk`'s answer: bytes the host has from the start; `done`: whole, checked and kept. */
export interface UploadState { received: number; done: boolean }
/** `render.get`'s answer: the chart's offline HTML document as botlingd stored it. */
export interface RemoteRenderDoc { botId: string; id: string; html: string }
/** How far a running worker is: its app_progress label and the numbers, nothing else of the computer's. */
export interface RemoteProgress { id: string; percent: number; current?: number; total?: number; label?: string }
export interface RemoteChat { botId: string; lines: RemoteLine[]; more: boolean;
  /** A bot with two or more engines: those on for it, and the one new messages go to. Absent: one engine. */
  answer?: { engines: RemoteEngine[]; to: RemoteEngine };
  /**
   * The first line of the run that reaches the chat's end without a gap: what `chat.older` goes back from (an open
   * approval further back than the lines asked for may stand before it). An older agent says none.
   */
  from?: string;
  /** The turn under way (started, not just queued): its id, its reply line, its last few steps. */
  running: { turnId: string; replyId: string; steps: string[]; /** When its reply line began (ISO-8601), if it has one yet. */ since?: string } | null;
  /** Its running workers whose progress is known. Absent: none known (or an older agent). */
  progress?: RemoteProgress[];
  /** It has pinned widgets that can be drawn (the header button). Absent: none. */
  widgets?: RemoteWidgetSummary;
  /** The components pinned on this bot, by name (`waits`: its command waits to be allowed; `id`: that pin's). Absent: none. */
  pinned?: Array<{ name: string; waits?: true; id?: string }> }
/** `chat.older`'s answer: lines before `before`, oldest first. `more`: still older ones wait; else this reaches the start. */
/** One step, as the computer lists it: never what went into the tool or came out of it. */
export interface RemoteStep {
  id: string; kind: "tool" | "text" | "subagent" | "message"; title: string; state: "running" | "done" | "failed";
  /** A `subagent` step whose worker is one of this bot's rows: its steps can be read. */
  worker?: boolean;
}
export interface RemoteWork {
  botId: string; steps: RemoteStep[]; more: boolean; running: boolean;
  /** A worker's, on the newest page: what it was asked, and what it handed back. */
  task?: string; report?: string | null;
}

export interface RemoteOlder { botId: string; before: string; lines: RemoteLine[]; more: boolean }
/** How many widgets a bot has pinned, and the worst of their chips' tones. */
export interface RemoteWidgetSummary { count: number; tone: "bad" | "warning" | null }
/** One pinned widget: no command, folder, detail or error text of the computer's. */
export interface RemoteWidget {
  id: string; name: string;
  chip: { text: string; tone: "neutral" | "good" | "warning" | "bad" } | null;
  state: "ok" | "running" | "failed" | "approve";
  /** When its data was made, as the computer writes it. */
  ranAt?: string;
  /** Its component is not in the library any more; or its template or data is too large to send. */
  gone?: true; large?: true;
  /** ↻ applies (it has a command on the computer). */
  refreshable?: true;
  /** Its component's size hints; the page draws it at the size the computer's opened pin would. */
  sizes?: string[];
  /** Hashes of its template and data (`widgets.part`); absent with `gone` or `large`. */
  template?: string; data?: string;
}
export interface RemoteWidgets { botId: string; items: RemoteWidget[]; cut?: true }
/** A gzipped piece from `offset` (base64); `total`: the gzipped size. */
export interface RemoteWidgetPart { hash: string; offset: number; total: number; data: string }
export interface RemoteWidgetRefresh { state: "started" | "needs_approval" | "not_run" | "nothing" | /** Sent to botlingd with no answer: it may have run. */ "unconfirmed"; ids: string[] }

/** An effort of one engine: the value in use and the levels its model takes; `fixed`: the model id sets it. */
export interface RemoteEffort { value: string | null; levels: string[]; fixed?: true }
export interface RemoteEngineSettings {
  engine: RemoteEngine;
  /** The models this engine offers for this bot; `noModels`: they could not be read. */
  models: Array<{ id: string; name: string }>;
  noModels?: true;
  /** Its list is still being read (with `noModels`): the page reads again. */
  loading?: true;
  /** The model in use (null: the engine's default). */
  model: string | null;
  effort: RemoteEffort;
  /** The workers' own model (null: the same as the bot's); absent with `routed`. */
  workerModel?: string | null;
  /** The computer's worker routing picks the workers' engine or model: shown, changed only on the computer. */
  routed?: { engine: RemoteEngine; name: string | null };
  /** Absent: the Mac's panel shows none for this engine. */
  workerEffort?: RemoteEffort;
}
/** `bot.settings`' answer. `engines`: those on for this bot, the primary first. `list` absent: no pin or Idle for it. */
export interface RemoteBotSettings {
  botId: string;
  engines: RemoteEngineSettings[];
  list?: { pinned: boolean; idle?: boolean };
}
export interface HostInfo { hostId: string; hostName: string; daemon: "live" | "connecting" | "offline"; rev: number }
export interface ActionReceipt { key: string; state: "done" | "pending" | "failed" | "unknown"; messageId?: string; error?: RemoteError }
/** `file.read`'s answer: what the file is, and its bytes from `offset` (base64). `kind` `file`: only to be saved. */
export interface FilePiece { name: string; kind: "pdf" | "image" | "video" | "file"; type: string; size: number; version: string; offset: number; data: string }
