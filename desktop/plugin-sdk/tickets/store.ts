import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { withFileLock, writeFileAtomic } from "../storage";
import {
  ANSWER_LIMIT, CITE_LIMIT, LEGACY_ANSWER_LIMIT, LEGACY_REPLY_LIMIT, QUESTION_KEEP, QUESTION_LIMIT, SECTION_ID, SECTION_KEEP,
  SECTION_LIMIT, SECTION_LOG, STATES, TEXT_LIMIT, TITLE_LIMIT, TYPES, sectionLabel, ticketState, topicFor, type TopicRule,
} from "./model";
import { type ParsedSection, reportSections } from "./sections";
import { CARD_COUNT_LIMIT, CARD_LIMIT, CARD_NAME, REPORT_MD_LIMIT, REPORT_TOTAL_LIMIT } from "./report-md";
import { reportCards, reportMdSections } from "./report-md-sections";
import { errno, readFile, sameFile } from "./files";
import { cardFile, cardPath, readLiveCardFile } from "./card-file";
import { parseChat, readChatIn } from "./chat-file";
import { markWritten } from "./full-file";
import { LIVE_SOURCE_MAX, LIVE_VIEW_SOURCES, parseLiveSource } from "../live-source";

export const idSchema = z.string().regex(/^T-(?:0[1-9]|[1-9][0-9]{1,8})$/);
// Control characters other than tab and line breaks, refused in the user's text and the coordinator's answer alike.
const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const textSchema = z.string().trim().min(1).max(TEXT_LIMIT).refine(text => !controls.test(text));
export const topicName = z.string().trim().min(1).max(100);
/** A short title: one line of at most TITLE_LIMIT characters. */
export const titleText = z.string().trim().min(1).max(TITLE_LIMIT).refine(text => !/[\u0000-\u001f\u007f]/.test(text));
/** Who wrote the title: the model (`title.ts`), or the user, whose title the model never replaces. */
const titleSchema = z.strictObject({ text: titleText, by: z.enum(["model", "user"]) });
const stamp = z.iso.datetime();
const reportName = "report.html";
const reportLimit = 128 * 1024;
/** The Markdown report and its card files (report-md.ts). When `report.md` is there it is the report, not report.html. */
const reportMdName = "report.md";
const cardsName = "cards";
const reportPaths = (id: string) => [`.bot/tickets/${id}/${reportName}`, `.bot/tickets/${id}/${reportMdName}`];
/**
 * Each ticket keeps its data in `.bot/tickets/T-xx/ticket.json`, and only one ticket's file is rewritten on a change, so the
 * project has no total limit. A ticket's file is capped here: its 100 largest legal CJK questions and their answers fit.
 */
const ticketName = "ticket.json";
const ticketLimit = 2 * 1024 * 1024;
/** A ticket file of the format before one ticket was one report is kept beside it, once, when it is first rewritten. */
const legacyBackup = (n: number) => n === 1 ? "ticket.v1.json" : `ticket.v1-${n}.json`;
/**
 * `.bot/tickets.json` holds the project's topic rules. Before each ticket had its own file it held every ticket, and its
 * writer kept it under this size; such a file is moved into ticket files on the next change and kept as a backup.
 */
const indexName = "tickets.json";
const indexLimit = 512 * 1024;
const backupName = (n: number) => n === 1 ? "tickets-backup.json" : `tickets-backup-${n}.json`;
/**
 * Room each unanswered question keeps free in its ticket's file for its answer: 120 characters at the 6 bytes a
 * JSON-escaped character can take and 10 citations on their indented lines (under 2 KiB), so a stored question can always
 * be answered.
 */
const answerRoom = 4 * 1024;
/** Room a question leaves for the ticket's other changes: 40 steps of 400 escaped characters and the assignment. */
const editRoom = 128 * 1024;
/** Room for the report's sections: 100 of them with a 120-character title and 20 revisions each. */
const sectionRoom = 256 * 1024;
const assignment = z.strictObject({
  worker: z.string().trim().min(1).max(100),
  taskId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
});
const deliverySchema = z.enum(["pending", "sending", "sent", "failed", "uncertain"]);
/** A report section the worker gave a stable `id` (the web page marks it in the sandboxed frame by this id). */
export const sectionId = z.string().regex(SECTION_ID);
const rev = z.number().int().min(1).max(1_000_000);
const questionNumber = z.number().int().min(1).max(QUESTION_KEEP);
const answerText = (limit: number) => z.string().trim().min(1).max(limit).refine(text => !controls.test(text));
/** A section an answer cites, at the revision it had when the answer was written (a later one shows 「已更新」). */
const citeSchema = z.strictObject({ section: sectionId, rev });
/** Answers converted from before one ticket was one report have no one-liner (`text: null`) or a longer one. */
const answerSchema = z.strictObject({
  text: answerText(LEGACY_ANSWER_LIMIT).nullable(),
  at: stamp,
  cites: z.array(citeSchema).max(20),
});
const stepSchema = z.strictObject({
  step: z.string().regex(/^[1-9]\d{0,3}\/[1-9]\d{0,3}$/).refine(step => {
    const [current, total] = step.split("/").map(Number);
    return current! <= total!;
  }),
  note: z.string().trim().min(1).max(400),
  at: stamp,
  /** The question the step worked on. */
  q: questionNumber.optional(),
});
/** Q2 onward: a question the user asked on the ticket. Q1 is the ticket's own text, request, delivery and answer. */
const questionSchema = z.strictObject({
  requestId: z.uuid(),
  text: textSchema,
  at: stamp,
  delivery: deliverySchema,
  deliveryVersion: z.literal(1).optional(),
  answer: answerSchema.nullable(),
});
/**
 * One section of the report as `report` last saw it. `hash` is null once the section left the report. Each change of
 * its content after the first raises `rev`, and `log` names the question each revision was made for (null: before the
 * ticket tracked sections).
 */
const sectionSchema = z.strictObject({
  id: sectionId,
  title: z.string().max(120),
  hash: z.string().regex(/^[0-9a-f]{16}$/).nullable(),
  rev,
  log: z.array(z.strictObject({ rev, q: questionNumber.nullable() })).min(1).max(SECTION_LOG),
});
/** A live source (`step … --watch`): checked by the same rules the app reads it by. */
const liveSource = z.string().max(LIVE_SOURCE_MAX).refine(text => {
  try { parseLiveSource(text); return true; } catch { return false; }
});
/**
 * Where one of the ticket's running jobs writes its progress, named once by its worker (`step … --watch`) for question
 * `q`; the app reads it while the ticket is shown and `q` is open.
 */
const watchSchema = z.strictObject({ source: liveSource, q: questionNumber, at: stamp });
/**
 * The ticket's watched sources, oldest first, each once (runs side by side: one `--watch` per run). A `--watch` adds to
 * them; `--watch off` clears them. A ticket written before several sources has one object here: it reads as a list of one
 * (and is written as a list on its next change).
 */
const watchesSchema = z.preprocess(value => value === undefined || Array.isArray(value) ? value : [value],
  z.array(watchSchema).min(1).max(LIVE_VIEW_SOURCES).refine(rows => new Set(rows.map(row => row.source)).size === rows.length));

/**
 * The live progress card a worker drew for question `q` (`step … --card FILE`): the view shows it in place of the default
 * live area and pushes the `--watch` readings into it. `at` changes on every `--card`, so the view loads the file again.
 */
const cardSchema = z.strictObject({ path: cardPath, q: questionNumber, at: stamp });
/** Where a sub-ticket was opened from on its parent: one of its questions, or one section of its report. */
const originSchema = z.union([
  z.strictObject({ q: questionNumber }),
  z.strictObject({ section: sectionId }),
]);

export const askSchema = z.strictObject({ requestId: z.uuid(), text: textSchema, id: idSchema });

export const submissionSchema = z.strictObject({
  requestId: z.uuid(),
  text: textSchema,
  type: z.enum(TYPES),
  parentId: idSchema.nullable(),
  origin: originSchema.nullable().optional(),
}).refine(input => !input.origin || input.parentId !== null);

export const ticketSchema = z.strictObject({
  id: idSchema,
  requestId: z.uuid(),
  text: textSchema,
  type: z.enum(TYPES),
  parentId: idSchema.nullable(),
  /** A ticket written as the user's judgement on its parent, before replies were answered on the ticket itself. */
  judgement: z.boolean(),
  origin: originSchema.nullable(),
  topic: topicName,
  title: titleSchema.optional(),
  steps: z.array(stepSchema).max(40),
  watch: watchesSchema.optional(),
  card: cardSchema.optional(),
  assigned: assignment.nullable(),
  reportPath: z.string().nullable(),
  delivery: deliverySchema,
  deliveryVersion: z.literal(1).optional(),
  answer: answerSchema.nullable(),
  questions: z.array(questionSchema).max(QUESTION_KEEP - 1),
  sections: z.array(sectionSchema).max(SECTION_KEEP).refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
  /** When the user marked the ticket 已解; asking again or reopening clears it. */
  solvedAt: stamp.nullable(),
  /**
   * A ticket converted from the format before, with a report attached before sections were tracked: its next `report`
   * records the sections it finds without naming a question (no 「Qn 新增」 on what was there already).
   */
  untracked: z.literal(true).optional(),
  createdAt: stamp,
  updatedAt: stamp,
}).refine(ticket => ticket.reportPath === null || reportPaths(ticket.id).includes(ticket.reportPath))
  .refine(ticket => !ticket.origin || ticket.parentId !== null);

// ---- The format before one ticket was one report (ticket files version 1, and the one-file store) ----

const LEGACY_STAGES = ["sent", "received", "working", "done"] as const;
const legacySections = z.array(sectionId).max(20);
const legacyReview = z.strictObject({
  requestId: z.uuid(),
  text: textSchema,
  at: stamp,
  delivery: deliverySchema,
  deliveryVersion: z.literal(1).optional(),
  stage: z.enum(LEGACY_STAGES),
  from: z.enum(STATES),
  to: z.enum(STATES).nullable(),
  answer: answerText(LEGACY_ANSWER_LIMIT).nullable(),
  added: legacySections,
  changed: legacySections,
  updatedAt: stamp,
});
const legacyTicket = z.strictObject({
  id: idSchema,
  requestId: z.uuid(),
  text: textSchema,
  type: z.enum(TYPES),
  parentId: idSchema.nullable(),
  judgement: z.boolean(),
  topic: topicName,
  state: z.enum(STATES),
  steps: z.array(stepSchema.omit({ q: true })).max(40),
  assigned: assignment.nullable(),
  reportPath: z.string().nullable(),
  delivery: deliverySchema,
  deliveryVersion: z.literal(1).optional(),
  reviews: z.array(legacyReview).max(LEGACY_REPLY_LIMIT).optional(),
  createdAt: stamp,
  updatedAt: stamp,
}).refine(ticket => ticket.reportPath === null || ticket.reportPath === `.bot/tickets/${ticket.id}/${reportName}`);
type LegacyTicket = z.infer<typeof legacyTicket>;

/**
 * Reads a ticket of the old format as one report. Its text is Q1 and each reply Q(n+1). A reply marked done is answered
 * with its answer, and the sections it added or changed become its citations at revision 1. Q1 had no one-line answer:
 * it counts as answered once the ticket left 規劃中 and a reply follows it or it was 待審視 or 已解. 已解 keeps its time
 * as `solvedAt` when every reply was done. Each step goes to the question asked last before it. Sections start
 * untracked: the next `report` records them.
 */
export function fromLegacy(old: LegacyTicket): Ticket {
  const { state, reviews = [], steps, ...kept } = old;
  const answered = state !== "規劃中" && (reviews.length > 0 || state === "待審視" || state === "已解");
  return {
    ...kept,
    origin: null,
    steps: steps.map(step => ({ ...step, q: 1 + reviews.filter(review => review.at <= step.at).length })),
    answer: answered ? { text: null, at: reviews[0]?.at ?? old.updatedAt, cites: [] } : null,
    questions: reviews.map(review => ({
      requestId: review.requestId, text: review.text, at: review.at, delivery: review.delivery,
      ...(review.deliveryVersion ? { deliveryVersion: review.deliveryVersion } : {}),
      answer: review.stage === "done" ? {
        text: review.answer, at: review.updatedAt,
        cites: [...new Set([...review.added, ...review.changed])].slice(0, 20).map(section => ({ section, rev: 1 })),
      } : null,
    })),
    sections: [],
    solvedAt: state === "已解" && reviews.every(review => review.stage === "done") ? old.updatedAt : null,
    ...(old.reportPath !== null ? { untracked: true as const } : {}),
  };
}

const topicsSchema = z.array(z.strictObject({
  name: topicName, keywords: z.array(z.string().trim().min(1).max(100)).max(50),
})).max(100).optional();

/** Ids are unique, every parent is there and no ticket is its own ancestor, and no request id is used twice. */
export function consistent(tickets: readonly Ticket[]) {
  const ids = new Set<string>();
  // The core keys its delivery receipts by request id, so tickets and questions share one namespace.
  const requests = new Set<string>();
  for (const ticket of tickets) {
    if (ids.has(ticket.id)) return false;
    ids.add(ticket.id);
    for (const requestId of [ticket.requestId, ...ticket.questions.map(question => question.requestId)]) {
      if (requests.has(requestId)) return false;
      requests.add(requestId);
    }
  }
  // Ticket mode may renumber or move a ticket under one with a higher number, so a parent is looked for anywhere.
  const parents = new Map(tickets.map(ticket => [ticket.id, ticket.parentId]));
  return tickets.every(({ id }) => {
    const seen = new Set([id]);
    for (let parent = parents.get(id); parent !== null; parent = parents.get(parent!)) {
      if (parent === undefined || seen.has(parent)) return false;
      seen.add(parent);
    }
    return true;
  });
}

/** `.bot/tickets.json` from before each ticket had its own file: every ticket of the project in one file. */
const bookSchema = z.strictObject({ version: z.literal(1), tickets: z.array(legacyTicket), topics: topicsSchema })
  .transform(book => ({ ...book, tickets: book.tickets.map(fromLegacy) }))
  .refine(({ tickets }) => consistent(tickets));
/** `.bot/tickets.json` now: the topic rules only. Its version makes a build from before ticket files refuse the project. */
const indexSchema = z.strictObject({ version: z.literal(2), topics: topicsSchema });
/** Version 2 makes a build from before one ticket was one report refuse the file (it reads only version 1). */
const ticketFileSchema = z.strictObject({ version: z.literal(2), ticket: ticketSchema });
const legacyFileSchema = z.strictObject({ version: z.literal(1), ticket: legacyTicket });

export type Ticket = z.infer<typeof ticketSchema>;
export type Question = z.infer<typeof questionSchema>;
export type Answer = z.infer<typeof answerSchema>;
export type Section = z.infer<typeof sectionSchema>;
export type Origin = z.infer<typeof originSchema>;
export type Submission = z.infer<typeof submissionSchema>;
export type Ask = z.infer<typeof askSchema>;
const now = () => new Date().toISOString();

export function directory(path: string, create: boolean) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if (errno(error) !== "EEXIST") throw error; }
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("Expected a real ticket directory.");
  return stat;
}

export function projectRoot(folder: string) {
  if (!isAbsolute(folder)) throw new Error("Expected an absolute project folder.");
  const root = realpathSync.native(folder);
  if (!directory(root, false)) throw new Error("Project folder does not exist.");
  return root;
}

export function ticketDir(root: string, id: string, create: boolean) {
  const bot = join(root, ".bot");
  if (!directory(bot, create)) return null;
  const tickets = join(bot, "tickets");
  if (!directory(tickets, create)) return null;
  const path = join(tickets, idSchema.parse(id));
  const identity = directory(path, create);
  return identity ? { path, identity } : null;
}


export function sameDirectory(root: string, id: string, identity: Stats, message: string) {
  return () => {
    if (!sameFile(identity, ticketDir(root, id, false)?.identity)) throw new Error(message);
  };
}

/** The ids of the ticket folders, in number order (a folder without a ticket file is skipped by the reader). */
export function ticketIds(root: string) {
  const bot = join(root, ".bot");
  if (!directory(bot, false)) return [];
  const tickets = join(bot, "tickets");
  if (!directory(tickets, false)) return [];
  return readdirSync(tickets).filter(name => idSchema.safeParse(name).success).sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));
}

/** The chat.json of ticket `id` (chat-file.ts), or null. */
export function readChat(root: string, id: string) {
  const dir = ticketDir(root, id, false);
  if (!dir) return null;
  // One that cannot be read (too big, not a file) costs that ticket its chat, not the project its list.
  try { return parseChat(readChatIn(dir.path, sameDirectory(root, id, dir.identity, "Ticket directory changed."))); }
  catch { return null; }
}

/** The ticket `id` is now: itself, or the one that took an old number over (renumbered or merged). */
export function resolveId(root: string, id: string) {
  const ids = ticketIds(root);
  if (ids.includes(id) && readTicket(root, id)) return id;
  return ids.find(other => readChat(root, other)?.aliases.includes(id)) ?? id;
}

/** The next free number: past every ticket and every number that still leads to one. */
export function nextNumber(root: string, tickets: readonly { id: string }[]) {
  const used = tickets.flatMap(row => [row.id, ...(readChat(root, row.id)?.aliases ?? [])]);
  // A number set aside by a reorganisation (removed, or waiting for its undo) is not given out again.
  const past = join(root, ".bot", "tickets", ".history");
  if (directory(past, false)) used.push(...readdirSync(past, { recursive: true, encoding: "utf8" }).flatMap(name => /(?:^|\/)(T-\d+)$/.exec(name)?.[1] ?? []));
  return Math.max(0, ...used.map(id => Number(id.slice(2)))) + 1;
}

export const ticketId = (number: number) => idSchema.parse(`T-${String(number).padStart(2, "0")}`);

/** A ticket file, with the text it had when it is still of the old format (kept as a backup when it is rewritten). */
export function loadTicket(root: string, id: string): { ticket: Ticket; legacy: string | null } | null {
  const dir = ticketDir(root, id, false);
  if (!dir) return null;
  const raw = readFile(join(dir.path, ticketName), ticketLimit, sameDirectory(root, id, dir.identity, "Ticket directory changed."));
  if (raw === null) return null;
  const ticket = parseTicket(id, raw);
  return { ticket, legacy: JSON.parse(raw).version === 1 ? raw : null };
}

/** The ticket that `raw`, the text of `id`'s ticket file (either format), holds. */
export function parseTicket(id: string, raw: string): Ticket {
  try {
    const data = JSON.parse(raw);
    if (data?.version === 1) {
      const { ticket } = legacyFileSchema.parse(data);
      if (ticket.id === id) return fromLegacy(ticket);
    } else {
      const { ticket } = ticketFileSchema.parse(data);
      if (ticket.id === id) return ticket;
    }
  } catch { /* refused below */ }
  throw new Error(`.bot/tickets/${id}/${ticketName} is invalid or uses an unsupported format.`);
}

const readTicket = (root: string, id: string) => loadTicket(root, id)?.ticket ?? null;

/** The ticket file in `dir`, a merged ticket's folder; null when it is missing or does not hold ticket `id`. */
export function readTicketAt(dir: string, id: string): Ticket | null {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return null;
  try {
    const raw = readFile(join(dir, ticketName), ticketLimit, () => {
      if (!sameFile(stat, lstatSync(dir, { throwIfNoEntry: false }))) throw new Error("Ticket directory changed.");
    });
    return raw === null ? null : parseTicket(id, raw);
  } catch { return null; }
}

export const ticketText = (ticket: Ticket) => JSON.stringify({ version: 2, ticket }, null, 2) + "\n";

/** Keeps `raw` in the first free backup name of `folder`; a backup already holding other text is never replaced. */
function keepBackup(folder: string, name: (n: number) => string, raw: string, limit: number, checkParent: () => void) {
  for (let n = 1; ; n++) {
    const path = join(folder, name(n));
    const kept = readFile(path, limit, checkParent);
    if (kept === raw) return;
    if (kept === null) return writeFileAtomic(path, raw, checkParent);
  }
}

/** Writes a ticket file; an old-format file it replaces is first kept as `ticket.v1.json` beside it. */
export function sizedTicket(ticket: Ticket) {
  const text = ticketText(ticket);
  if (Buffer.byteLength(text) > ticketLimit) throw new Error(`${ticket.id} 的資料已達 2 MiB 上限，存不下這次變更。`);
  return text;
}

export function writeTicket(root: string, ticket: Ticket, legacy: string | null = null) {
  const text = sizedTicket(ticket);
  const dir = ticketDir(root, ticket.id, true)!;
  const check = sameDirectory(root, ticket.id, dir.identity, "Ticket directory changed.");
  if (legacy !== null) keepBackup(dir.path, legacyBackup, legacy, ticketLimit, check);
  writeFileAtomic(join(dir.path, ticketName), text, check);
}

export function readAll(root: string) {
  const tickets = ticketIds(root).flatMap(id => readTicket(root, id) ?? []);
  if (!consistent(tickets)) throw new Error("The ticket files are invalid: a parent ticket is missing or a request id is used twice.");
  return tickets;
}

/** `tickets` is set while the project still keeps every ticket in `.bot/tickets.json`; `raw` is that file's text. */
type Index = { tickets: Ticket[] | null; topics: TopicRule[] | undefined; raw: string | null };

function readIndex(bot: string, checkParent: () => void): Index {
  const raw = readFile(join(bot, indexName), indexLimit, checkParent);
  if (raw === null) return { tickets: null, topics: undefined, raw };
  try {
    const data = JSON.parse(raw);
    if (data?.version === 1) {
      const book = bookSchema.parse(data);
      return { tickets: book.tickets, topics: book.topics, raw };
    }
    return { tickets: null, topics: indexSchema.parse(data).topics, raw };
  } catch { throw new Error("tickets.json is invalid or uses an unsupported format."); }
}

/**
 * Brings the project to one file per ticket; runs under the lock before every change. A one-file store is moved in this
 * order: each ticket's file (one a cut-short move already wrote is kept, never replaced), a check of the whole set, a backup
 * of the old text, and last the replacement of `.bot/tickets.json` by the topic rules alone, which ends the move. A cut at
 * any step leaves the one-file store in place, and the next change repeats the move from the start.
 */
function settle(root: string, bot: string, checkParent: () => void) {
  const index = readIndex(bot, checkParent);
  if (index.raw !== null && index.tickets === null) return index.topics ?? [];
  if (index.tickets) {
    for (const ticket of index.tickets) {
      if (!loadTicket(root, ticket.id)) writeTicket(root, ticket);
    }
    readAll(root);
    keepBackup(bot, backupName, index.raw!, indexLimit, checkParent);
  }
  const text = JSON.stringify({ version: 2, ...(index.topics === undefined ? {} : { topics: index.topics }) }, null, 2) + "\n";
  writeFileAtomic(join(bot, indexName), text, checkParent);
  return index.topics ?? [];
}

type Store = { root: string; topics: readonly TopicRule[]; all(): Ticket[]; save(ticket: Ticket): void };

// Allow long pauses of a live writer while bounding how long a reused PID can retain a stale lock.
const ticketLockStaleMs = 15 * 60_000;
/** One project-wide lock (the same `tickets.json.lock` as before ticket files) serializes every writer. */
export async function change<T>(folder: string, edit: (store: Store) => T): Promise<T> {
  const root = projectRoot(folder);
  const bot = join(root, ".bot");
  const parent = directory(bot, true)!;
  const checkParent = () => {
    if (!sameFile(parent, directory(bot, false))) throw new Error("Ticket directory changed.");
  };
  return withFileLock(join(bot, indexName), () => {
    const topics = settle(root, bot, checkParent);
    return edit({ root, topics, all: () => readAll(root), save: ticket => writeTicket(root, ticket) });
  }, { checkDirectory: checkParent, staleMs: ticketLockStaleMs, timeoutMs: 1000 });
}

/**
 * Changes one ticket and writes its file only when it changed. An old-format file is rewritten in the new format on its
 * first change, after its text is kept as `ticket.v1.json`; reading alone never rewrites it.
 */
function changeTicket<T>(folder: string, id: string, edit: (ticket: Ticket, root: string) => T): Promise<T> {
  return change(folder, store => {
    const loaded = loadTicket(store.root, resolveId(store.root, idSchema.parse(id)));
    if (!loaded) throw new Error("Unknown ticket.");
    const { ticket, legacy } = loaded;
    const before = ticketText(ticket);
    const result = edit(ticket, store.root);
    if (ticketText(ticket) !== before) writeTicket(store.root, ticket, legacy);
    return result;
  });
}

/** What a reader sees without the lock: the one-file store until a change moves it, then the ticket files (`null`). */
function readStore(root: string): Ticket[] | null {
  const bot = join(root, ".bot");
  const parent = directory(bot, false);
  if (!parent) return [];
  return readIndex(bot, () => {
    if (!sameFile(parent, directory(bot, false))) throw new Error("Ticket directory changed.");
  }).tickets;
}

export function listTickets(folder: string): Ticket[] {
  const root = projectRoot(folder);
  return readStore(root) ?? readAll(root);
}

function findTicket(tickets: readonly Ticket[], id: string) {
  const ticket = tickets.find(row => row.id === idSchema.parse(id));
  if (!ticket) throw new Error("Unknown ticket.");
  return ticket;
}

const questionCount = (ticket: Ticket) => 1 + ticket.questions.length;
/** The answer slot of question `n` (1 is the ticket's own text). */
const answerOf = (ticket: Ticket, n: number) => n === 1 ? ticket.answer : ticket.questions[n - 2]!.answer;
const openQuestions = (ticket: Ticket) =>
  Array.from({ length: questionCount(ticket) }, (_, i) => i + 1).filter(n => answerOf(ticket, n) === null);
const liveSection = (ticket: Ticket, id: string) => ticket.sections.find(section => section.id === id && section.hash !== null);

function questionOwner(tickets: readonly Ticket[], requestId: string) {
  return tickets.find(row => row.questions.some(question => question.requestId === requestId));
}

/** A new ticket. A sub-ticket names its parent and, when opened from there, the parent's question or report section. */
export function createTicket(folder: string, input: Submission) {
  const data = submissionSchema.parse(input);
  return change(folder, store => {
    const tickets = store.all();
    const prior = tickets.find(row => row.requestId === data.requestId);
    if (prior) return prior;
    if (questionOwner(tickets, data.requestId)) throw new Error("Request id already used by a question.");
    const parent = data.parentId ? findTicket(tickets, data.parentId) : null;
    const origin = data.origin ?? null;
    if (parent && origin && "q" in origin && origin.q > questionCount(parent)) throw new Error(`${parent.id} has no question ${origin.q}.`);
    if (parent && origin && "section" in origin && !liveSection(parent, origin.section)) {
      throw new Error(`${parent.id} 的報告沒有 ${sectionLabel(origin.section)} 這一段。`);
    }
    const id = ticketId(nextNumber(store.root, tickets));
    const createdAt = now();
    const ticket: Ticket = {
      id, requestId: data.requestId, text: data.text, type: data.type, parentId: data.parentId, judgement: false, origin,
      topic: parent?.topic ?? topicFor(data.text, store.topics), steps: [], assigned: null, reportPath: null,
      delivery: "pending", answer: null, questions: [], sections: [], solvedAt: null, createdAt, updatedAt: createdAt,
    };
    store.save(ticket);
    return ticket;
  });
}

/**
 * Asks the next question on a ticket (no new ticket). A replayed request id returns the same ticket unchanged. A 已解
 * ticket is opened again by it.
 */
export function askQuestion(folder: string, input: Ask) {
  const data = askSchema.parse(input);
  return change(folder, store => {
    const tickets = store.all();
    const owner = questionOwner(tickets, data.requestId);
    if (owner) {
      if (owner.id !== data.id) throw new Error("Request id already used by another ticket's question.");
      return owner;
    }
    if (tickets.some(row => row.requestId === data.requestId)) throw new Error("Request id already used by a ticket.");
    const found = findTicket(tickets, data.id);
    // Rewrite the ticket as it is in its own file (an old-format file is kept as its backup first).
    const { ticket, legacy } = loadTicket(store.root, found.id) ?? { ticket: found, legacy: null };
    if (questionCount(ticket) >= QUESTION_LIMIT) throw new Error(`${ticket.id} 已有 ${QUESTION_LIMIT} 題，請改開子工單。`);
    const at = now();
    ticket.questions = [...ticket.questions, { requestId: data.requestId, text: data.text, at, delivery: "pending", answer: null }];
    ticket.solvedAt = null;
    ticket.updatedAt = at;
    // Every question of this ticket not yet answered, this one included, keeps the room for its answer.
    if (Buffer.byteLength(ticketText(ticket)) + openQuestions(ticket).length * answerRoom + editRoom + sectionRoom > ticketLimit) {
      throw new Error(`${ticket.id} 的資料已近 2 MiB 上限，存不下這一題。請把問題寫短一點，或改開子工單接著問。`);
    }
    writeTicket(store.root, ticket, legacy);
    return ticket;
  });
}

/** The ticket (its first question), or one of its later questions when `requestId` names one: each has its own delivery. */
function deliveryTarget(ticket: Ticket, requestId?: string): { delivery: Ticket["delivery"]; deliveryVersion?: 1 } {
  if (requestId === undefined || requestId === ticket.requestId) return ticket;
  const question = ticket.questions.find(row => row.requestId === requestId);
  if (!question) throw new Error("Unknown question.");
  return question;
}

export function claimDelivery(folder: string, id: string, retry: boolean, requestId?: string) {
  return changeTicket(folder, id, ticket => {
    const target = deliveryTarget(ticket, requestId);
    // A pre-receipt build may already have dispatched these. There is no safe automatic replay.
    if (target.delivery === "sending" && !target.deliveryVersion) target.delivery = "uncertain";
    if (target.delivery === "sending") return { ticket, claimed: true };
    if (target.delivery !== "pending" && !(retry && target.delivery === "failed")) return { ticket, claimed: false };
    target.delivery = "sending";
    target.deliveryVersion = 1;
    return { ticket, claimed: true };
  });
}

export function finishDelivery(folder: string, id: string, delivery: "sent" | "failed" | "uncertain", requestId?: string) {
  return changeTicket(folder, id, ticket => {
    const target = deliveryTarget(ticket, requestId);
    if (target.delivery === "sending") target.delivery = delivery;
    return ticket;
  });
}

/**
 * The question a step or a report is for: `q` when given, else the oldest question not yet answered, else the last one.
 */
function workingQuestion(ticket: Ticket, q?: number) {
  if (q !== undefined) {
    if (q > questionCount(ticket)) throw new Error(`${ticket.id} has no question ${q}.`);
    return q;
  }
  return openQuestions(ticket)[0] ?? questionCount(ticket);
}

/**
 * `watch`: live sources for the app to read (contract/live-source.ts), added to the ticket's (a source it has already is
 * moved to this question), or null to clear them; `{ clear: true, add }` clears them and then adds `add` (`--watch off
 * --watch B`). `card`: an HTML file in the project (absolute, or relative to it) the view shows as the live progress, or
 * null to clear it.
 */
export type WatchChange = string | readonly string[] | null | Readonly<{ clear: true; add: readonly string[] }>;
export type StepOptions = { q?: number; assigned?: NonNullable<Ticket["assigned"]>; watch?: WatchChange; card?: string | null };

/** The ticket's sources after `change` for question `q` at `at`; a source of an answered question is let go. Throws past the limit. */
function watchesAfter(ticket: Ticket, change: Exclude<WatchChange, null>, q: number, at: string): Ticket["watch"] {
  const { clear, add } = typeof change === "string" ? { clear: false, add: [change] }
    : "clear" in change ? change : { clear: false, add: change };
  const open = (row: { q: number }) => (row.q === 1 ? ticket.answer : ticket.questions[row.q - 2]?.answer) === null;
  const before = (ticket.watch ?? []).filter(open);
  const next = clear ? [] : [...before];
  for (const source of new Set(add)) {
    const i = next.findIndex(row => row.source === source);
    // Named again for the same question: left as it was (a repeated step changes nothing); for another, moved to it.
    if (i >= 0) { if (next[i]!.q !== q) next[i] = { source, q, at }; }
    else next.push(before.find(row => row.source === source && row.q === q) ?? { source, q, at });
  }
  if (next.length > LIVE_VIEW_SOURCES) {
    throw new Error(`A ticket watches at most ${LIVE_VIEW_SOURCES} sources; clear them with --watch off first (--watch off --watch A --watch B sets them anew).`);
  }
  return next.length ? watchesSchema.parse(next) : undefined;
}

/**
 * A progress step for a question; with `assigned`, also the worker and task the coordinator gave the ticket; with
 * `watch`, where the jobs of this question write their progress (added to the ticket's; null clears them all).
 */
export function addStep(folder: string, id: string, step: string, note: string, options: StepOptions = {}) {
  const q = options.q === undefined ? undefined : questionNumber.parse(options.q);
  const worker = options.assigned === undefined ? undefined : assignment.parse(options.assigned);
  const watch = options.watch;
  const adding = watch === null || watch === undefined ? [] : typeof watch === "string" ? [watch] : "clear" in watch ? watch.add : watch;
  for (const source of adding) parseLiveSource(source);
  const entry = stepSchema.parse({ step, note, at: now() });
  return changeTicket(folder, id, (ticket, root) => {
    const number = workingQuestion(ticket, q);
    const last = ticket.steps.at(-1);
    if (entry.step !== last?.step || entry.note !== last.note || number !== last.q) {
      ticket.steps = [...ticket.steps.slice(-39), { ...entry, q: number }];
      ticket.updatedAt = entry.at;
    }
    if (worker && (worker.worker !== ticket.assigned?.worker || worker.taskId !== ticket.assigned.taskId)) {
      ticket.assigned = worker;
      ticket.updatedAt = entry.at;
    }
    if (watch !== undefined) {
      const next = watch === null ? undefined : watchesAfter(ticket, watch, number, entry.at);
      if (JSON.stringify(next) !== JSON.stringify(ticket.watch)) {
        if (next) ticket.watch = next;
        else delete ticket.watch;
        ticket.updatedAt = entry.at;
      }
    }
    if (options.card === null && ticket.card) {
      delete ticket.card;
      ticket.updatedAt = entry.at;
    } else if (typeof options.card === "string") {
      // Checked and read once now, so the worker hears at once what is wrong with it.
      const path = cardFile(root, options.card);
      readLiveCardFile(root, path);
      ticket.card = cardSchema.parse({ path, q: number, at: entry.at });
      ticket.updatedAt = entry.at;
    }
    return ticket;
  });
}

export type AnswerInput = { q?: number; text: string; cites?: readonly string[] };

/**
 * The coordinator's one-line answer to question `q` (or to the only open question), citing report sections at their
 * current revision. With more than one question open and no `q`, it refuses rather than pick one. An answered question
 * can be answered again (a correction).
 */
export function answerQuestion(folder: string, id: string, input: AnswerInput) {
  const q = input.q === undefined ? undefined : questionNumber.parse(input.q);
  if (!input.text?.trim()) throw new Error("answer needs one or two sentences that answer the question.");
  const text = answerText(ANSWER_LIMIT).parse(input.text);
  const cites = [...new Set(z.array(sectionId).parse(input.cites ?? []))];
  if (cites.length > CITE_LIMIT) throw new Error(`At most ${CITE_LIMIT} sections per answer.`);
  return changeTicket(folder, id, ticket => {
    const open = openQuestions(ticket);
    if (q === undefined && open.length > 1) {
      throw new Error(`${ticket.id} has ${open.length} open questions (Q${open.join(", Q")}); pass --q with the number from the wake.`);
    }
    const number = q ?? open[0];
    if (number === undefined) throw new Error(`${ticket.id} has no open question; pass --q to correct an answer.`);
    if (number > questionCount(ticket)) throw new Error(`${ticket.id} has no question ${number}.`);
    const cited = cites.map(section => {
      const found = liveSection(ticket, section);
      if (!found) throw new Error(`${ticket.id} 的報告沒有 ${section} 這一段：先存好 report.md（或 report.html）並跑 report ${ticket.id}。`);
      return { section, rev: found.rev };
    });
    const at = now();
    const answer = { text, at, cites: cited };
    if (number === 1) ticket.answer = answer;
    else ticket.questions[number - 2]!.answer = answer;
    ticket.updatedAt = at;
    return ticket;
  });
}

/** The user marks the ticket 已解; refused while a question is still open. */
export function solveTicket(folder: string, id: string) {
  return changeTicket(folder, id, ticket => {
    const open = openQuestions(ticket);
    if (open.length) throw new Error(`${ticket.id} 的 Q${open[0]} 還在研究，答完才能標為已解。`);
    if (!ticket.solvedAt) ticket.solvedAt = ticket.updatedAt = now();
    return ticket;
  });
}

/** The user opens a 已解 ticket again (back to 待審視). */
export function reopenTicket(folder: string, id: string) {
  return changeTicket(folder, id, ticket => {
    if (ticket.solvedAt) {
      ticket.solvedAt = null;
      ticket.updatedAt = now();
    }
    return ticket;
  });
}

export function setTopic(folder: string, id: string, topic: string) {
  const name = topicName.parse(topic);
  return changeTicket(folder, id, ticket => {
    ticket.topic = name;
    ticket.updatedAt = now();
    return ticket;
  });
}

/** The user's own title of a ticket; it replaces any title and is never replaced by the model. */
export async function setTitle(folder: string, id: string, title: string) {
  const text = titleText.parse(title);
  return changeTicket(folder, id, ticket => {
    ticket.title = { text, by: "user" };
    return ticket;
  });
}

/** The model's title of a ticket, kept only when the ticket has none yet (checked here, under the lock, after the model call). */
export async function saveModelTitle(folder: string, id: string, title: string) {
  const text = titleText.parse(title);
  return changeTicket(folder, id, ticket => {
    if (!ticket.title) ticket.title = { text, by: "model" };
    return ticket;
  });
}

/** A folder a report is read from: a ticket's, or one of a ticket merged into it. `check`: it is still the folder opened. */
export type ReportDir = { path: string; check: () => void };

/** The folder `below` (names, one level each) of ticket `id`'s folder; null when one of them is not there. */
export function reportDir(root: string, id: string, below: readonly string[] = []): ReportDir | null {
  const top = ticketDir(root, id, false);
  if (!top) return null;
  let path = top.path, check = sameDirectory(root, id, top.identity, "Report directory changed.");
  for (const part of below) {
    // Every level (`merged/<name>`, `versions/<name>`) must be a real folder, and stay the one opened.
    const at = join(path, part), identity = directory(at, false), outer = check;
    if (!identity) return null;
    path = at;
    check = () => {
      outer();
      if (!sameFile(identity, lstatSync(at, { throwIfNoEntry: false }))) throw new Error("Report directory changed.");
    };
  }
  return { path, check };
}

function readReportFile(root: string, id: string, name = reportName, limit = reportLimit) {
  const dir = reportDir(root, id);
  return dir && readFile(join(dir.path, name), limit, dir.check);
}

const REPORT_PATH = /^(.+)\/\.bot\/tickets\/(T-\d{2,10})((?:\/merged\/T-\d{2,10}(?:-\d+)?)*)\/(report\.(?:md|html))$/;

/**
 * The report file `path` names, a ticket's own or one merged into it: a regular file reached through real folders only.
 * Null for any other path, a missing file or a link anywhere on the way.
 */
export function findReport(path: string): { dir: ReportDir; name: string } | null {
  const match = REPORT_PATH.exec(path);
  if (!match) return null;
  try {
    const dir = reportDir(projectRoot(match[1]!), match[2]!, match[3]!.split("/").filter(Boolean));
    if (!dir || !lstatSync(join(dir.path, match[4]!), { throwIfNoEntry: false })?.isFile()) return null;
    return { dir, name: match[4]! };
  } catch { return null; }
}

/** The text of the report `findReport` found: report.html as it is, report.md with the cards it places (one it cannot read: missing). */
export function readFoundReport(found: { dir: ReportDir; name: string }):
  { format: "html"; text: string } | { format: "md"; text: string; cards: Map<string, string | null> } | null {
  if (found.name === reportName) {
    const text = readFile(join(found.dir.path, reportName), reportLimit, found.dir.check);
    return text === null ? null : { format: "html", text };
  }
  const md = mdReport(found.dir, false);
  return md && { format: "md", ...md };
}

/** The live progress card of ticket `id` (`step … --card`) with its HTML, or null; throws when its file cannot be read. */
export function readCard(folder: string, id: string): { path: string; q: number; at: string; html: string } | null {
  const root = projectRoot(folder), card = ticketOf(root, id).card;
  return card ? { ...card, html: readLiveCardFile(root, card.path) } : null;
}

/** A card file of the Markdown report (`cards/<name>.html`), or null when it or the cards folder is missing. */
function readCardIn(dir: ReportDir, name: string) {
  if (!CARD_NAME.test(name)) throw new Error("Expected a card name of letters, digits, _ or -.");
  dir.check();
  const path = join(dir.path, cardsName);
  const cards = lstatSync(path, { throwIfNoEntry: false });
  if (!cards) return null;
  if (!cards.isDirectory()) throw new Error("Expected a real cards directory.");
  return readFile(join(path, name + ".html"), CARD_LIMIT, () => {
    dir.check();
    if (!sameFile(cards, lstatSync(path, { throwIfNoEntry: false }))) throw new Error("Cards directory changed.");
  });
}

function mdReport(dir: ReportDir, strict: boolean) {
  const text = readFile(join(dir.path, reportMdName), REPORT_MD_LIMIT, dir.check);
  if (text === null) return null;
  const names = reportCards(text);
  if (names.length > CARD_COUNT_LIMIT) throw new Error(`report.md places ${names.length} cards; at most ${CARD_COUNT_LIMIT}.`);
  const cards = new Map<string, string | null>();
  let total = Buffer.byteLength(text);
  for (const name of names) {
    let card: string | null;
    try {
      card = readCardIn(dir, name);
      if (card !== null && total + Buffer.byteLength(card) > REPORT_TOTAL_LIMIT) {
        throw new Error(`report.md and its cards exceed ${REPORT_TOTAL_LIMIT / 1024} KiB.`);
      }
    } catch (error) {
      if (strict) throw error;
      card = null;
    }
    total += card === null ? 0 : Buffer.byteLength(card);
    cards.set(name, card);
  }
  return { text, cards };
}

/**
 * The Markdown report with every card it places (null: missing), refused past the limits of report-md.ts. `strict`
 * (attaching) refuses a card it cannot read; else (the tab, --preview) it is drawn as missing, as is one past the total.
 */
export function readMdReport(root: string, id: string, strict = true) {
  const dir = reportDir(root, id);
  return dir && mdReport(dir, strict);
}

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const cardHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/**
 * A Markdown report as the tab reads it: report.md in base64 (so its size in a reply is bounded whatever it holds) and
 * each card it places with a hash of its file (null: missing); the tab asks for a card's text (`readReportCard`) only
 * when its hash is new.
 */
export type ReportMd = { format: "md"; md: string; cards: { name: string; hash: string | null }[] };

export function ticketOf(root: string, id: string) {
  const tickets = readStore(root);
  const ticket = tickets ? findTicket(tickets, id) : readTicket(root, resolveId(root, idSchema.parse(id)));
  if (!ticket) throw new Error("Unknown ticket.");
  return ticket;
}

/** The report in `dir` as the tab reads it: report.md with its cards when it is there, else report.html as text. */
export function reportIn(dir: ReportDir): string | ReportMd | null {
  const found = readFoundReport({ dir, name: reportMdName }) ?? readFoundReport({ dir, name: reportName });
  if (!found) return null;
  if (found.format === "html") return found.text;
  return { format: "md", md: base64(found.text), cards: [...found.cards].map(([name, card]) => ({ name, hash: card === null ? null : cardHash(card) })) };
}

/** One card of the report in `dir`, in base64 (null: missing). */
export function reportCardIn(dir: ReportDir, name: string) {
  const card = readCardIn(dir, name);
  return card === null ? null : base64(card);
}

/** The attached report; null before `report`. */
export function readReport(folder: string, id: string): string | ReportMd | null {
  const root = projectRoot(folder);
  const ticket = ticketOf(root, id);
  const dir = ticket.reportPath === null ? null : reportDir(root, ticket.id);
  return dir && reportIn(dir);
}

/** One card file of an attached Markdown report, in base64 (null: missing). */
export function readReportCard(folder: string, id: string, name: string) {
  if (!CARD_NAME.test(name)) throw new Error("Expected a card name of letters, digits, _ or -.");
  const root = projectRoot(folder);
  const ticket = ticketOf(root, id);
  const dir = ticket.reportPath === null ? null : reportDir(root, ticket.id);
  return dir && reportCardIn(dir, name);
}

export type ReportChange = { id: string; q: number; added: string[]; changed: string[]; removed: string[]; sections: number };

/**
 * Attaches the report (`report.md` with its cards when it is there, else `report.html`) and records what changed in it
 * for question `q` (default: the oldest open question, else the
 * last). Each section is compared by the hash of its content: a new id is added at revision 1, a changed or removed
 * one gets the next revision. A section changed again for the same open question keeps its revision (its answer is
 * not written yet), unless an answer already cites that revision. The first record of a report attached before sections
 * were tracked (a converted ticket, `untracked`) names no question.
 */
export function attachReport(folder: string, id: string, options: { q?: number } = {}) {
  const q = options.q === undefined ? undefined : questionNumber.parse(options.q);
  return changeTicket(folder, id, (ticket, root): ReportChange => {
    // report.md, when it is there, is the report; its sections count each placed card's file too.
    const md = readMdReport(root, ticket.id);
    let parsed: ParsedSection[], file = reportMdName;
    if (md) {
      if (!md.text.trim()) throw new Error("Save a nonempty report.md in the ticket directory first.");
      const missing = [...md.cards].filter(([, card]) => card === null).map(([name]) => `cards/${name}.html`);
      if (missing.length) throw new Error(`report.md places missing card files: ${missing.join(", ")}.`);
      parsed = reportMdSections(md.text, name => md.cards.get(name) ?? null);
    } else {
      file = reportName;
      const html = readReportFile(root, ticket.id);
      if (!html?.trim()) throw new Error("Save a nonempty report.md (or report.html) in the ticket directory first.");
      parsed = reportSections(html);
    }
    if (parsed.length > SECTION_LIMIT) throw new Error(`${file} has ${parsed.length} sections; at most ${SECTION_LIMIT}.`);
    const number = workingQuestion(ticket, q);
    const owner = ticket.untracked ? null : number;
    delete ticket.untracked;
    const pending = answerOf(ticket, number) === null;
    const result: ReportChange = { id: ticket.id, q: number, added: [], changed: [], removed: [], sections: parsed.length };
    const answers = [ticket.answer, ...ticket.questions.map(question => question.answer)];
    const cited = (section: Section) => answers.some(answer => answer?.cites.some(cite => cite.section === section.id && cite.rev === section.rev));
    const bump = (section: Section) => {
      const last = section.log.at(-1)!;
      // Saved again while the same question is still being answered: one revision, unless an answer cites this one.
      if (last.q === owner && owner !== null && pending && section.hash !== null && !cited(section)) return;
      section.rev += 1;
      section.log = [...section.log, { rev: section.rev, q: owner }].slice(-SECTION_LOG);
    };
    const seen = new Set<string>();
    for (const { id: sectionKey, title, hash } of parsed) {
      seen.add(sectionKey);
      const known = ticket.sections.find(section => section.id === sectionKey);
      if (!known) {
        ticket.sections.push({ id: sectionKey, title, hash, rev: 1, log: [{ rev: 1, q: owner }] });
        result.added.push(sectionKey);
      } else if (known.hash !== hash) {
        bump(known);
        known.hash = hash;
        known.title = title;
        result.changed.push(sectionKey);
      } else known.title = title;
    }
    for (const section of ticket.sections) {
      if (section.hash === null || seen.has(section.id)) continue;
      bump(section);
      section.hash = null;
      result.removed.push(section.id);
    }
    // Keep at most SECTION_KEEP: the sections removed longest ago go first.
    while (ticket.sections.length > SECTION_KEEP) {
      const gone = ticket.sections.findIndex(section => section.hash === null);
      if (gone < 0) break;
      ticket.sections.splice(gone, 1);
    }
    ticket.reportPath = `.bot/tickets/${ticket.id}/${file}`;
    ticket.updatedAt = now();
    markWritten(ticketDir(root, ticket.id, false)!.path, ticket.updatedAt);
    return result;
  });
}

/** The ticket as the CLI lists it: with its derived state. */
export const withState = (ticket: Ticket) => ({ ...ticket, state: ticketState(ticket) });
