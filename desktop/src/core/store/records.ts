// What Botling 1.x (the Swift app) keeps on disk, as TypeScript, so 2.0 reads and writes the same
// files (`Sources/ClaudeCodeBotCore/BotStore.swift`, `Models.swift`, `Trace.swift`).
//
// Swift's JSONEncoder, as the app uses it, writes:
// - `Date` as a number: seconds since 2001-01-01 00:00:00 UTC (`deferredToDate`), not ISO text;
// - `UUID` as upper-case text ("6A0B0000-0000-4000-8000-000000000002");
// - `URL` as its absolute string ("file:///Users/me/project/");
// - nil optionals not at all (the key is left out).
// Swift's decoder ignores keys it does not know, and fails the *whole* file if one element has a
// wrong type. So 2.0 keeps every key it does not understand as it was, writes 1.x-typed values
// for the keys 1.x knows, and adds its own keys (`turnID`, `state`, `error`) beside them.
import { randomUUID } from "node:crypto";
import type { Question, QuestionPick } from "../questions";
import type { WorkerCardRecord } from "../worker-cards";

/** 2001-01-01T00:00:00Z in ms: Swift's reference date. */
export const SWIFT_EPOCH_MS = Date.UTC(2001, 0, 1);
export const toSwiftDate = (ms: number = Date.now()): number => (ms - SWIFT_EPOCH_MS) / 1000;
export const fromSwiftDate = (seconds: number): number => SWIFT_EPOCH_MS + seconds * 1000;
export const swiftDateISO = (seconds: number): string => new Date(fromSwiftDate(seconds)).toISOString();

/** A new id as the Swift app writes them. */
export const newId = (): string => randomUUID().toUpperCase();
const UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
export const isUUID = (value: unknown): value is string => typeof value === "string" && UUID_RE.test(value);

export type Role = "user" | "bot" | "divider" | "error" | "relay" | "notice";
const ROLES = new Set<Role>(["user", "bot", "divider", "error", "relay", "notice"]);

/** `Choice` in Models.swift. */
export interface ChoiceRecord {
  id?: string;
  label: string;
  detail?: string;
  recommended: boolean;
  action?: "allowOnce" | "alwaysAllow" | "deny";
}

/** `Step` in Trace.swift. */
export interface StepRecord {
  id: string;
  kind: "tool" | "text" | "subagent" | "message";
  tool?: string;
  title: string;
  detail?: string;
  output?: string;
  failed: boolean;
  done: boolean;
  images?: string[];
  at?: number;
  /** A `message` step put into a worker's run under way: who said it ("owner", "coordinator", or "user" where the user speaks to it directly). */
  from?: string;
  /** A `message` step the worker has not read yet (waiting for its run to end). Never stored on disk. */
  queued?: boolean;
}

/** `MessageReaction`: an emoji on a line, and who put it there ("user", "head:claude"). */
export interface ReactionRecord { emoji: string; actor: string }

/** Status of Layer 2 Haiku-injected inline charts on a bot reply. */
export type ChartOverlayStatus = "loading" | "ready" | "empty" | "failed";

/** One validated inline chart anchored to a UTF-16 offset in the reply text. */
export interface ChartOverlayItemRecord {
  id: string;
  anchor: string;
  at: number;
  data: string;
}

/** Persisted Layer 2 chart overlay on a `ChatRecord`; never mutates `text` or `displays`. */
export interface ChartOverlayRecord {
  status: ChartOverlayStatus;
  model: string;
  updatedAt: number;
  sourceHash: string;
  error?: string;
  charts: ChartOverlayItemRecord[];
}

/** `ChatMessage` in Models.swift, plus 2.0's own keys. Unknown keys are kept as they were. */
export interface ChatRecord {
  htmlRenders?: import("../../contract/html-render").HtmlRenderRef[];
  id: string;
  role: Role;
  text: string;
  /** Swift date (seconds since 2001). */
  date: number;
  choices?: ChoiceRecord[];
  chosen?: number;
  answer?: string;
  /** Several questions answered together (`<choices question="…">`, questions.ts): one decision; `choices` is the first one's options. */
  questions?: Question[];
  /** What the user gave each of `questions`, in order (with `answer`, the message the bot got). */
  picks?: QuestionPick[];
  /** Explicit user dismissal: notification only, never an answer or authorization. ISO audit time. */
  ignoredAt?: string;
  /** Startup invalidated a copied app question; not a user answer. Retained as provenance after Ignore. */
  questionInvalidatedAt?: string;
  /** A called-in bot's card answered while it could not take the answer yet: the answer, waiting to reach it (`to`, its
   * name; `Bot.holdCardAnswer`). The card is not open meanwhile, nor answered. */
  pendingAnswer?: { chosen?: number; answer?: string; to: string };
  /** The last answer on this card did not reach the bot that asked (its name): the card is open again, saying so. */
  notDelivered?: string;
  attachments?: { url: string; kind: string }[];
  replyTo?: string;
  replyPreview?: string;
  /** A tool approval: the tool it asks for (1.x: "answered by the running claude, not as a message"). */
  permissionTool?: string;
  steps?: StepRecord[];
  interrupted?: boolean;
  engine?: string;
  session?: string;
  reactions?: ReactionRecord[];
  /** A user line for one head only (`AnswerTarget`: "claude", "codex"); absent: both. */
  to?: string;
  /** A user line a plugin sent (`bots.send`, not as the user): the plugin's title. */
  via?: string;
  /** In a bot with two heads: the heads this line has reached. */
  seenBy?: string[];
  /** A question shared between the heads: its stable id (the source question's id). */
  decisionID?: string;
  /** 1.x's: the project or bot a line came from, and the question this line is a copy of (<open-question>). */
  sourceID?: string;
  sourceMessageID?: string;
  /** Components it shows (`ComponentInstance`: name, data, at, command, savedAt, id, refresh). */
  displays?: { name: string; data: string; at?: number; command?: string; savedAt?: number; id?: string; refresh?: number; [key: string]: unknown }[];
  /** Worker cards of its `<card>` tags (worker-cards.ts), each bound to the worker it started. */
  workerCards?: WorkerCardRecord[];
  /** Layer 2 Haiku-injected inline charts (on-demand overlay); never mutates `text` or `displays`. */
  chartOverlay?: ChartOverlayRecord;
  // ---- 2.0 only (1.x ignores these) ----
  /** Reply mode at dispatch or the new state on a mode divider. */
  graphicMode?: boolean;
  turnID?: string;
  state?: "streaming" | "done" | "stopped" | "failed";
  error?: string;
  /** An agent move's notice or relay (`<move id>:<who>`): posted once per move (core/agent-relay.ts). */
  moveNotice?: string;
  [key: string]: unknown;
}

/** Whether a decoded JSON value is a chat line 1.x would also accept (the keys both apps rely on). */
/** A reply's graphic mark follows the mode sent with its turn's latest message; true when the mark changed. */
export function markGraphicReply(record: ChatRecord, on: boolean | undefined): boolean {
  if (on === true) {
    if (record.graphicMode === true) return false;
    record.graphicMode = true;
    return true;
  }
  if (record.graphicMode === undefined) return false;
  delete record.graphicMode;
  return true;
}

export function isChatRecord(value: unknown): value is ChatRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return isUUID(record.id) && ROLES.has(record.role as Role) && typeof record.text === "string"
    && typeof record.date === "number" && Number.isFinite(record.date);
}

/** An open question: it has buttons and neither a pick nor an answer yet (`isOpenQuestion`). */
export const isOpenQuestion = (record: ChatRecord): boolean =>
  !!record.choices?.length && record.chosen == null && record.answer == null && record.ignoredAt == null && record.questionInvalidatedAt == null
  && record.pendingAnswer == null;

/** `Workspace.Project`: a row of projects.json. `folder` is a file URL. */
export interface ProjectRecord {
  id: string;
  name: string;
  folder: string;
  avatar: string;
  job?: string;
  plugin?: string;
  /** A sub bot: the id of the project bot it belongs to (hidden from the left column). */
  parent?: string;
  /** ms since 1970 it was made (sub bots). */
  createdAt?: number;
  /** A sub bot: the subagent id whose handoff.md it took over. */
  handoff?: string;
  /** "onRequest": made by a plugin to do its work itself, starting subagents or workers only when the user asks (`BotProfile.delegation`). */
  delegation?: string;
  /** A file of instructions a plugin gave the bot, longer than a job (`BotProfile.instructionsFile`). */
  instructionsFile?: string;
  /** A sub bot made by /discuss: a throw-away room (`BotProfile.ephemeral`). */
  ephemeral?: boolean;
  /** A sub bot retired when sub bots were removed: the day (retired-sub-bots.ts). The row is kept but loads as no bot. */
  retired?: string;
  /** Where its copy went, under its project folder: set once the copy is complete. */
  retiredExport?: string;
  [key: string]: unknown;
}

export function isProjectRecord(value: unknown): value is ProjectRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return isUUID(record.id) && typeof record.name === "string" && typeof record.folder === "string" && typeof record.avatar === "string";
}

/** `Workspace.mainBotID`: stands for the main bot where a project's id would go. */
export const MAIN_BOT_ID = "6A0B0000-0000-4000-8000-000000000002";
/** `Workspace.maintainerID`: Maintainer, the plugin library's bot (not ported to 2.0 yet). */
export const MAINTAINER_ID = "DEC0DE00-0000-4000-8000-00000000DEC0";

/** `BotStore.historyLimit`: the most chat lines kept in chat.json. */
export const HISTORY_LIMIT = 500;
