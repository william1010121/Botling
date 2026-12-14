import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync,
  readdirSync, readSync, realpathSync, type Stats,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { withFileLock, writeFileAtomic } from "../../../plugin-sdk/storage";
import { ANSWER_LIMIT, REPLY_LIMIT, REVIEW_STAGES, SECTION_LIMIT, STATES, TEXT_LIMIT, TYPES, topicFor, type TopicRule } from "./model";

const idSchema = z.string().regex(/^T-(?:0[1-9]|[1-9][0-9]{1,8})$/);
// Control characters other than tab and line breaks, refused in the user's text and the coordinator's answer alike.
const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const textSchema = z.string().trim().min(1).max(TEXT_LIMIT).refine(text => !controls.test(text));
export const topicName = z.string().trim().min(1).max(100);
const stamp = z.iso.datetime();
const stateSchema = z.enum(STATES);
const reportName = "report.html";
const reportLimit = 128 * 1024;
/**
 * Each ticket keeps its data in `.bot/tickets/T-xx/ticket.json`, and only one ticket's file is rewritten on a change, so the
 * project has no total limit. A ticket's file is capped here: its 100 largest legal CJK replies and their answers fit.
 */
const ticketName = "ticket.json";
const ticketLimit = 2 * 1024 * 1024;
/**
 * `.bot/tickets.json` holds the project's topic rules. Before each ticket had its own file it held every ticket, and its
 * writer kept it under this size; such a file is moved into ticket files on the next change and kept as a backup.
 */
const indexName = "tickets.json";
const indexLimit = 512 * 1024;
const backupName = (n: number) => n === 1 ? "tickets-backup.json" : `tickets-backup-${n}.json`;
/**
 * Room each unanswered reply keeps free in its ticket's file for its answer: 600 characters at the 6 bytes a JSON-escaped
 * character can take, 20 section ids of 64 characters on their indented lines, and the final state (about 5.2 KiB), so a
 * stored reply can always be marked done.
 */
const answerRoom = 6 * 1024;
/** Room a reply leaves for the ticket's other changes: 40 steps of 400 escaped characters, the state and the assignment. */
const editRoom = 128 * 1024;
const assignment = z.strictObject({
  worker: z.string().trim().min(1).max(100),
  taskId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
});
const deliverySchema = z.enum(["pending", "sending", "sent", "failed", "uncertain"]);
/** A report section the worker gave a stable `id` (the web page marks it in the sandboxed frame by this id). */
export const sectionId = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
const sections = z.array(sectionId).max(SECTION_LIMIT);
const answerSchema = z.string().trim().min(1).max(ANSWER_LIMIT).refine(text => !controls.test(text));
/** One reply the user wrote on a ticket (a question or a judgement), answered in place on that ticket. */
const reviewSchema = z.strictObject({
  requestId: z.uuid(),
  text: textSchema,
  at: stamp,
  delivery: deliverySchema,
  deliveryVersion: z.literal(1).optional(),
  stage: z.enum(REVIEW_STAGES),
  /** The ticket's state when the user replied, and when the coordinator marked the reply done. */
  from: z.enum(STATES),
  to: z.enum(STATES).nullable(),
  answer: answerSchema.nullable(),
  added: sections,
  changed: sections,
  updatedAt: stamp,
});
const stepSchema = z.strictObject({
  step: z.string().regex(/^[1-9]\d{0,3}\/[1-9]\d{0,3}$/).refine(step => {
    const [current, total] = step.split("/").map(Number);
    return current! <= total!;
  }),
  note: z.string().trim().min(1).max(400),
  at: stamp,
});

export const replySchema = z.strictObject({ requestId: z.uuid(), text: textSchema, parentId: idSchema });

export const submissionSchema = z.strictObject({
  requestId: z.uuid(),
  text: textSchema,
  type: z.enum(TYPES),
  parentId: idSchema.nullable(),
  judgement: z.boolean(),
}).refine(input => !input.judgement || input.parentId !== null);

const ticketSchema = z.strictObject({
  id: idSchema,
  ...submissionSchema.shape,
  topic: topicName,
  state: stateSchema,
  steps: z.array(stepSchema).max(40),
  assigned: assignment.nullable(),
  reportPath: z.string().nullable(),
  delivery: deliverySchema,
  deliveryVersion: z.literal(1).optional(),
  /** Absent on tickets written before in-place replies; never added to them until the user replies. */
  reviews: z.array(reviewSchema).max(REPLY_LIMIT).optional(),
  createdAt: stamp,
  updatedAt: stamp,
}).refine(ticket => ticket.reportPath === null || ticket.reportPath === `.bot/tickets/${ticket.id}/${reportName}`);

const topicsSchema = z.array(z.strictObject({
  name: topicName, keywords: z.array(z.string().trim().min(1).max(100)).max(50),
})).max(100).optional();

/** Tickets in id order: ids are unique, a parent comes before its children, and no request id is used twice. */
function consistent(tickets: readonly Ticket[]) {
  const ids = new Set<string>();
  // The core keys its delivery receipts by request id, so tickets and replies share one namespace.
  const requests = new Set<string>();
  for (const ticket of tickets) {
    if (ids.has(ticket.id) || (ticket.parentId !== null && !ids.has(ticket.parentId))) return false;
    ids.add(ticket.id);
    for (const requestId of [ticket.requestId, ...(ticket.reviews ?? []).map(review => review.requestId)]) {
      if (requests.has(requestId)) return false;
      requests.add(requestId);
    }
  }
  return true;
}

/** `.bot/tickets.json` from before each ticket had its own file: every ticket of the project in one file. */
const bookSchema = z.strictObject({ version: z.literal(1), tickets: z.array(ticketSchema), topics: topicsSchema })
  .refine(({ tickets }) => consistent(tickets));
/** `.bot/tickets.json` now: the topic rules only. Its version makes a build from before ticket files refuse the project. */
const indexSchema = z.strictObject({ version: z.literal(2), topics: topicsSchema });
const ticketFileSchema = z.strictObject({ version: z.literal(1), ticket: ticketSchema });

export type Ticket = z.infer<typeof ticketSchema>;
export type Submission = z.infer<typeof submissionSchema>;
export type Reply = z.infer<typeof replySchema>;
export type Review = z.infer<typeof reviewSchema>;
export type ReviewStage = Review["stage"];
const now = () => new Date().toISOString();
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;
const sameFile = (a: Stats, b: Stats | undefined) => a.dev === b?.dev && a.ino === b.ino;

function directory(path: string, create: boolean) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if (errno(error) !== "EEXIST") throw error; }
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("Expected a real ticket directory.");
  return stat;
}

function projectRoot(folder: string) {
  if (!isAbsolute(folder)) throw new Error("Expected an absolute project folder.");
  const root = realpathSync.native(folder);
  if (!directory(root, false)) throw new Error("Project folder does not exist.");
  return root;
}

function ticketDir(root: string, id: string, create: boolean) {
  const bot = join(root, ".bot");
  if (!directory(bot, create)) return null;
  const tickets = join(bot, "tickets");
  if (!directory(tickets, create)) return null;
  const path = join(tickets, idSchema.parse(id));
  const identity = directory(path, create);
  return identity ? { path, identity } : null;
}

function readFile(path: string, limit: number, checkParent: () => void) {
  checkParent();
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (errno(error) === "ENOENT") return null; throw error; }
  try {
    const opened = fstatSync(fd);
    checkParent();
    if (!opened.isFile() || !sameFile(opened, lstatSync(path, { throwIfNoEntry: false }))) {
      throw new Error("Ticket file changed during open, or is not a regular file.");
    }
    if (opened.size > limit) throw new Error("Ticket file exceeds the size limit.");
    // One byte past the size seen at open shows a file that grew while it was read.
    const buffer = Buffer.alloc(opened.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = readSync(fd, buffer, used, buffer.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used > opened.size) throw new Error("Ticket file changed during read.");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used));
  } finally { closeSync(fd); }
}

function sameDirectory(root: string, id: string, identity: Stats, message: string) {
  return () => {
    if (!sameFile(identity, ticketDir(root, id, false)?.identity)) throw new Error(message);
  };
}

/** The ids of the ticket folders, in number order (a folder without a ticket file is skipped by the reader). */
function ticketIds(root: string) {
  const bot = join(root, ".bot");
  if (!directory(bot, false)) return [];
  const tickets = join(bot, "tickets");
  if (!directory(tickets, false)) return [];
  return readdirSync(tickets).filter(name => idSchema.safeParse(name).success).sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));
}

function readTicket(root: string, id: string): Ticket | null {
  const dir = ticketDir(root, id, false);
  if (!dir) return null;
  const raw = readFile(join(dir.path, ticketName), ticketLimit, sameDirectory(root, id, dir.identity, "Ticket directory changed."));
  if (raw === null) return null;
  try {
    const { ticket } = ticketFileSchema.parse(JSON.parse(raw));
    if (ticket.id === id) return ticket;
  } catch { /* refused below */ }
  throw new Error(`.bot/tickets/${id}/${ticketName} is invalid or uses an unsupported format.`);
}

const ticketText = (ticket: Ticket) => JSON.stringify({ version: 1, ticket }, null, 2) + "\n";

function writeTicket(root: string, ticket: Ticket) {
  const text = ticketText(ticket);
  if (Buffer.byteLength(text) > ticketLimit) throw new Error(`${ticket.id} 的資料已達 2 MiB 上限，存不下這次變更。`);
  const dir = ticketDir(root, ticket.id, true)!;
  writeFileAtomic(join(dir.path, ticketName), text, sameDirectory(root, ticket.id, dir.identity, "Ticket directory changed."));
}

function readAll(root: string) {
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

/** Keeps the one-file store's text beside it; a backup already holding other text is never replaced. */
function keepBackup(bot: string, raw: string, checkParent: () => void) {
  for (let n = 1; ; n++) {
    const path = join(bot, backupName(n));
    const kept = readFile(path, indexLimit, checkParent);
    if (kept === raw) return;
    if (kept === null) return writeFileAtomic(path, raw, checkParent);
  }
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
      if (!readTicket(root, ticket.id)) writeTicket(root, ticket);
    }
    readAll(root);
    keepBackup(bot, index.raw!, checkParent);
  }
  const text = JSON.stringify({ version: 2, ...(index.topics === undefined ? {} : { topics: index.topics }) }, null, 2) + "\n";
  writeFileAtomic(join(bot, indexName), text, checkParent);
  return index.topics ?? [];
}

type Store = { root: string; topics: readonly TopicRule[]; all(): Ticket[]; save(ticket: Ticket): void };

// Allow long pauses of a live writer while bounding how long a reused PID can retain a stale lock.
const ticketLockStaleMs = 15 * 60_000;
/** One project-wide lock (the same `tickets.json.lock` as before ticket files) serializes every writer. */
async function change<T>(folder: string, edit: (store: Store) => T): Promise<T> {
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

/** Changes one ticket and writes its file only when it changed. */
function changeTicket<T>(folder: string, id: string, edit: (ticket: Ticket, root: string) => T): Promise<T> {
  return change(folder, store => {
    const ticket = readTicket(store.root, idSchema.parse(id));
    if (!ticket) throw new Error("Unknown ticket.");
    const before = ticketText(ticket);
    const result = edit(ticket, store.root);
    if (ticketText(ticket) !== before) store.save(ticket);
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

export function createTicket(folder: string, input: Submission) {
  const data = submissionSchema.parse(input);
  return change(folder, store => {
    const tickets = store.all();
    const prior = tickets.find(row => row.requestId === data.requestId);
    if (prior) return prior;
    if (replyOwner(tickets, data.requestId)) throw new Error("Request id already used by a reply.");
    const parent = data.parentId ? findTicket(tickets, data.parentId) : null;
    const number = Math.max(0, ...tickets.map(row => Number(row.id.slice(2)))) + 1;
    const id = idSchema.parse(`T-${String(number).padStart(2, "0")}`);
    const createdAt = now();
    const ticket: Ticket = {
      ...data, id, state: "規劃中", topic: parent?.topic ?? topicFor(data.text, store.topics), steps: [], assigned: null,
      reportPath: null, delivery: "pending", createdAt, updatedAt: createdAt,
    };
    store.save(ticket);
    return ticket;
  });
}

function replyOwner(tickets: readonly Ticket[], requestId: string) {
  return tickets.find(row => row.reviews?.some(review => review.requestId === requestId));
}

/** The ticket, or one of its replies when `requestId` names a reply: both carry their own delivery. */
function deliveryTarget(ticket: Ticket, requestId?: string): { delivery: Ticket["delivery"]; deliveryVersion?: 1 } {
  if (requestId === undefined) return ticket;
  const review = ticket.reviews?.find(row => row.requestId === requestId);
  if (!review) throw new Error("Unknown reply.");
  return review;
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

/** Adds the user's reply to its ticket (no child ticket). A replayed request id returns the same ticket unchanged. */
export function createReply(folder: string, input: Reply) {
  const data = replySchema.parse(input);
  return change(folder, store => {
    const tickets = store.all();
    const owner = replyOwner(tickets, data.requestId);
    if (owner) {
      if (owner.id !== data.parentId) throw new Error("Request id already used by another ticket's reply.");
      return owner;
    }
    if (tickets.some(row => row.requestId === data.requestId)) throw new Error("Request id already used by a ticket.");
    const ticket = findTicket(tickets, data.parentId);
    const reviews = ticket.reviews ?? [];
    if (reviews.length >= REPLY_LIMIT) throw new Error(`${ticket.id} 已有 ${REPLY_LIMIT} 則回覆，請改開子工單。`);
    const at = now();
    ticket.reviews = [...reviews, {
      requestId: data.requestId, text: data.text, at, delivery: "pending", stage: "sent", from: ticket.state, to: null,
      answer: null, added: [], changed: [], updatedAt: at,
    }];
    ticket.updatedAt = at;
    // Every reply of this ticket not yet done, this one included, keeps the room for its answer.
    const unanswered = ticket.reviews.filter(review => review.stage !== "done").length;
    if (Buffer.byteLength(ticketText(ticket)) + unanswered * answerRoom + editRoom > ticketLimit) {
      throw new Error(`${ticket.id} 的資料已近 2 MiB 上限，存不下這則回覆。請把回覆寫短一點，或改開子工單接著問。`);
    }
    store.save(ticket);
    return ticket;
  });
}

export type ReviewUpdate = { reply?: number; answer?: string; added?: readonly string[]; changed?: readonly string[] };

/**
 * The coordinator's progress on a reply: `received`, `working`, then `done` with the short answer and the report
 * sections it added or changed. Targets reply number `reply` (1-based), or else the one reply not yet done; with more
 * than one open it refuses rather than pick one.
 */
export function updateReview(folder: string, id: string, stage: string, update: ReviewUpdate = {}) {
  const next = z.enum(REVIEW_STAGES).parse(stage);
  const done = next === "done";
  if (!done && (update.answer !== undefined || update.added?.length || update.changed?.length)) {
    throw new Error("--answer, --added and --changed go with done.");
  }
  if (done && !update.answer?.trim()) throw new Error("done needs --answer: two or three sentences that answer the reply.");
  const answer = done ? answerSchema.parse(update.answer) : null;
  const added = [...new Set(sections.parse(update.added ?? []))];
  const changed = [...new Set(sections.parse(update.changed ?? []))].filter(section => !added.includes(section));
  if (added.length + changed.length > SECTION_LIMIT) throw new Error(`At most ${SECTION_LIMIT} sections per reply.`);
  const number = update.reply === undefined ? undefined : z.number().int().min(1).max(REPLY_LIMIT).parse(update.reply);
  return changeTicket(folder, id, ticket => {
    const reviews = ticket.reviews ?? [];
    const open = reviews.filter(row => row.stage !== "done");
    // Two open replies: guessing would write one reply's answer on the other. The wake names its own number.
    if (number === undefined && open.length > 1) {
      throw new Error(`${ticket.id} has ${open.length} open replies; pass --reply with the number from the wake (回覆 ${ticket.id} #N).`);
    }
    const review = number === undefined ? open[0] : reviews[number - 1];
    if (!review) throw new Error(number === undefined ? `${ticket.id} has no open reply.` : `${ticket.id} has no reply ${number}.`);
    if (REVIEW_STAGES.indexOf(next) < REVIEW_STAGES.indexOf(review.stage)) {
      throw new Error(`Reply ${reviews.indexOf(review) + 1} on ${ticket.id} is already ${review.stage}.`);
    }
    const at = now();
    review.stage = next;
    if (done) Object.assign(review, { answer, added, changed, to: ticket.state });
    review.updatedAt = ticket.updatedAt = at;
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

export function addStep(folder: string, id: string, step: string, note: string) {
  const entry = stepSchema.parse({ step, note, at: now() });
  return changeTicket(folder, id, ticket => {
    const last = ticket.steps.at(-1);
    if (entry.step !== last?.step || entry.note !== last.note) {
      ticket.steps = [...ticket.steps.slice(-39), entry];
      ticket.updatedAt = entry.at;
    }
    return ticket;
  });
}

function readReportFile(root: string, id: string) {
  const dir = ticketDir(root, id, false);
  if (!dir) return null;
  return readFile(join(dir.path, reportName), reportLimit, sameDirectory(root, id, dir.identity, "Report directory changed."));
}

export function readReport(folder: string, id: string) {
  const root = projectRoot(folder);
  const tickets = readStore(root);
  const ticket = tickets ? findTicket(tickets, id) : readTicket(root, idSchema.parse(id));
  if (!ticket) throw new Error("Unknown ticket.");
  return ticket.reportPath === null ? null : readReportFile(root, id);
}

export function attachReport(folder: string, id: string) {
  return changeTicket(folder, id, (ticket, root) => {
    if (!readReportFile(root, ticket.id)?.trim()) throw new Error("Save a nonempty report.html in the ticket directory first.");
    ticket.reportPath = `.bot/tickets/${ticket.id}/${reportName}`;
    ticket.updatedAt = now();
    return ticket;
  });
}

export function updateState(folder: string, id: string, state: string, assigned?: NonNullable<Ticket["assigned"]>) {
  const validState = stateSchema.parse(state);
  const worker = assigned === undefined ? undefined : assignment.parse(assigned);
  return changeTicket(folder, id, ticket => {
    ticket.state = validState;
    if (worker) ticket.assigned = worker;
    ticket.updatedAt = now();
    return ticket;
  });
}
