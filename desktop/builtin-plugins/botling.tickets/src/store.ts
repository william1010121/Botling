import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, type Stats,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { withFileLock, writeFileAtomic } from "../../../plugin-sdk/storage";
import { ANSWER_LIMIT, REPLY_LIMIT, REVIEW_STAGES, SECTION_LIMIT, STATES, TEXT_LIMIT, TYPES, topicFor } from "./model";

const idSchema = z.string().regex(/^T-(?:0[1-9]|[1-9][0-9]{1,8})$/);
// Control characters other than tab and line breaks, refused in the user's text and the coordinator's answer alike.
const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const textSchema = z.string().trim().min(1).max(TEXT_LIMIT).refine(text => !controls.test(text));
export const topicName = z.string().trim().min(1).max(100);
const stamp = z.iso.datetime();
const stateSchema = z.enum(STATES);
const reportName = "report.html";
const reportLimit = 128 * 1024;
const storeLimit = 512 * 1024;
/**
 * Room each unanswered reply keeps free in tickets.json for its answer: 600 characters at 3 UTF-8 bytes, 20 section ids of 64
 * characters on their indented lines, and the final state (about 3.5 KiB), so a stored reply can always be marked done.
 */
const answerRoom = 4 * 1024;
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

const documentSchema = z.strictObject({
  version: z.literal(1), tickets: z.array(ticketSchema),
  topics: z.array(z.strictObject({ name: topicName, keywords: z.array(z.string().trim().min(1).max(100)).max(50) })).max(100).optional(),
}).refine(({ tickets }) => {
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
});

export type Ticket = z.infer<typeof ticketSchema>;
export type Submission = z.infer<typeof submissionSchema>;
export type Reply = z.infer<typeof replySchema>;
export type Review = z.infer<typeof reviewSchema>;
export type ReviewStage = Review["stage"];
type TicketBook = z.infer<typeof documentSchema>;
const empty = (): TicketBook => ({ version: 1, tickets: [] });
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
    const buffer = Buffer.alloc(limit + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = readSync(fd, buffer, used, buffer.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used > limit) throw new Error("Ticket file exceeds the size limit.");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used));
  } finally { closeSync(fd); }
}

// Allow long pauses of a live writer while bounding how long a reused PID can retain a stale lock.
const ticketLockStaleMs = 15 * 60_000;
async function change<T>(folder: string, edit: (book: TicketBook, root: string) => T): Promise<T> {
  const root = projectRoot(folder);
  const bot = join(root, ".bot");
  const parent = directory(bot, true)!;
  const checkParent = () => {
    if (!sameFile(parent, directory(bot, false))) throw new Error("Ticket directory changed.");
  };
  const path = join(bot, "tickets.json");
  return withFileLock(path, () => {
    const book = load(path, checkParent);
    const result = edit(book, root);
    const text = JSON.stringify(book, null, 2) + "\n";
    if (Buffer.byteLength(text) > storeLimit) throw new Error("tickets.json exceeds the size limit.");
    writeFileAtomic(path, text, checkParent);
    return result;
  }, { checkDirectory: checkParent, staleMs: ticketLockStaleMs, timeoutMs: 1000 });
}

function load(path: string, checkParent: () => void): TicketBook {
  const raw = readFile(path, storeLimit, checkParent);
  if (raw === null) return empty();
  try { return documentSchema.parse(JSON.parse(raw)); }
  catch { throw new Error("tickets.json is invalid or uses an unsupported format."); }
}

export function listTickets(folder: string): Ticket[] {
  const bot = join(projectRoot(folder), ".bot");
  const parent = directory(bot, false);
  if (!parent) return [];
  return load(join(bot, "tickets.json"), () => {
    if (!sameFile(parent, directory(bot, false))) throw new Error("Ticket directory changed.");
  }).tickets;
}

function findTicket(book: TicketBook, id: string) {
  const ticket = book.tickets.find(row => row.id === idSchema.parse(id));
  if (!ticket) throw new Error("Unknown ticket.");
  return ticket;
}

export function createTicket(folder: string, input: Submission) {
  const data = submissionSchema.parse(input);
  return change(folder, (book, root) => {
    const prior = book.tickets.find(row => row.requestId === data.requestId);
    if (prior) return prior;
    if (replyOwner(book, data.requestId)) throw new Error("Request id already used by a reply.");
    const parent = data.parentId ? findTicket(book, data.parentId) : null;
    const number = Math.max(0, ...book.tickets.map(row => Number(row.id.slice(2)))) + 1;
    const id = idSchema.parse(`T-${String(number).padStart(2, "0")}`);
    ticketDir(root, id, true);
    const createdAt = now();
    const ticket: Ticket = {
      ...data, id, state: "規劃中", topic: parent?.topic ?? topicFor(data.text, book.topics ?? []), steps: [], assigned: null,
      reportPath: null, delivery: "pending", createdAt, updatedAt: createdAt,
    };
    book.tickets.push(ticket);
    return ticket;
  });
}

function replyOwner(book: TicketBook, requestId: string) {
  return book.tickets.find(row => row.reviews?.some(review => review.requestId === requestId));
}

/** The ticket, or one of its replies when `requestId` names a reply: both carry their own delivery. */
function deliveryTarget(book: TicketBook, id: string, requestId?: string) {
  const ticket = findTicket(book, id);
  if (requestId === undefined) return { ticket, target: ticket as { delivery: Ticket["delivery"]; deliveryVersion?: 1 } };
  const review = ticket.reviews?.find(row => row.requestId === requestId);
  if (!review) throw new Error("Unknown reply.");
  return { ticket, target: review };
}

export function claimDelivery(folder: string, id: string, retry: boolean, requestId?: string) {
  return change(folder, book => {
    const { ticket, target } = deliveryTarget(book, id, requestId);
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
  return change(folder, book => {
    const { ticket, target } = deliveryTarget(book, id, requestId);
    if (target.delivery === "sending") target.delivery = delivery;
    return ticket;
  });
}

/** Adds the user's reply to its ticket (no child ticket). A replayed request id returns the same ticket unchanged. */
export function createReply(folder: string, input: Reply) {
  const data = replySchema.parse(input);
  return change(folder, book => {
    const owner = replyOwner(book, data.requestId);
    if (owner) {
      if (owner.id !== data.parentId) throw new Error("Request id already used by another ticket's reply.");
      return owner;
    }
    if (book.tickets.some(row => row.requestId === data.requestId)) throw new Error("Request id already used by a ticket.");
    const ticket = findTicket(book, data.parentId);
    const reviews = ticket.reviews ?? [];
    if (reviews.length >= REPLY_LIMIT) throw new Error(`${ticket.id} 已有 ${REPLY_LIMIT} 則回覆，請改開子工單。`);
    const at = now();
    ticket.reviews = [...reviews, {
      requestId: data.requestId, text: data.text, at, delivery: "pending", stage: "sent", from: ticket.state, to: null,
      answer: null, added: [], changed: [], updatedAt: at,
    }];
    ticket.updatedAt = at;
    // Every reply not yet done, this one included, keeps the room for its answer.
    const unanswered = book.tickets.flatMap(row => row.reviews ?? []).filter(review => review.stage !== "done").length;
    if (Buffer.byteLength(JSON.stringify(book, null, 2) + "\n") + unanswered * answerRoom > storeLimit) {
      throw new Error("這個專案的研究工單資料已近 512 KiB 上限，存不下這則回覆。請精簡回覆，或改開子工單追問。");
    }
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
  return change(folder, book => {
    const ticket = findTicket(book, id);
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
  return change(folder, book => {
    const ticket = findTicket(book, id);
    ticket.topic = name;
    ticket.updatedAt = now();
    return ticket;
  });
}

export function addStep(folder: string, id: string, step: string, note: string) {
  const entry = stepSchema.parse({ step, note, at: now() });
  return change(folder, book => {
    const ticket = findTicket(book, id);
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
  return readFile(join(dir.path, reportName), reportLimit, () => {
    if (!sameFile(dir.identity, ticketDir(root, id, false)?.identity)) throw new Error("Report directory changed.");
  });
}

export function readReport(folder: string, id: string) {
  const root = projectRoot(folder);
  const ticket = findTicket({ version: 1, tickets: listTickets(root) }, id);
  return ticket.reportPath === null ? null : readReportFile(root, id);
}

export function attachReport(folder: string, id: string) {
  return change(folder, (book, root) => {
    const ticket = findTicket(book, id);
    if (!readReportFile(root, ticket.id)?.trim()) throw new Error("Save a nonempty report.html in the ticket directory first.");
    ticket.reportPath = `.bot/tickets/${ticket.id}/${reportName}`;
    ticket.updatedAt = now();
    return ticket;
  });
}

export function updateState(folder: string, id: string, state: string, assigned?: NonNullable<Ticket["assigned"]>) {
  const validState = stateSchema.parse(state);
  const worker = assigned === undefined ? undefined : assignment.parse(assigned);
  return change(folder, book => {
    const ticket = findTicket(book, id);
    ticket.state = validState;
    if (worker) ticket.assigned = worker;
    ticket.updatedAt = now();
    return ticket;
  });
}
