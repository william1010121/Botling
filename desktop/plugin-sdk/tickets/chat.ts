// Ticket mode (chat): filing a bot's reply under a ticket, reorganising tickets many at once, and undoing that as a whole.
// The store is the research tickets' own (store.ts, the same lock and ticket.json); what only chat needs is in chat.json
// (chat-file.ts). The app's core writes through here (core/tickets); the 研究工單 tab reads the same files.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../storage";
import {
  CHAT_LIMIT, CHAT_NAME, CHAT_STATES, CONCLUSION_LIMIT, MESSAGE_KEEP, chatText, parseChat,
  type ChatState, type TicketChat, type TicketMessage, type TicketPart,
} from "./chat-file";
import { readFile } from "./files";
import { TITLE_LIMIT, shownTitle, topicFor } from "./model";
import {
  change, consistent, directory, idSchema, listTickets, loadTicket, nextNumber, parseTicket, projectRoot, readAll, readChat, sizedTicket, ticketDir,
  ticketId, ticketText, writeTicket, type Ticket,
} from "./store";

export { CHAT_STATES, CONCLUSION_LIMIT, type ChatState, type TicketMessage } from "./chat-file";

/** A ticket as chat shows it. */
export interface TicketCard {
  id: string;
  /** The ticket's own for as long as it is: a renumbering or an undo keeps it, another ticket never takes it. */
  key: string;
  title: string;
  state: ChatState;
  conclusion: string | null;
  parent: string | null;
  messages: TicketMessage[];
  parts: TicketPart[];
  open: string[];
  aliases: string[];
  tasks: string[];
  updatedAt: string;
  /** The attached report, from the project folder. */
  reportPath: string | null;
}

const oneLine = (text: string | null | undefined, limit: number) => {
  const flat = (text ?? "").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  return flat.length > limit ? flat.slice(0, limit - 1) + "…" : flat;
};
const stateOf = (value: unknown): ChatState | null => CHAT_STATES.includes(value as ChatState) ? value as ChatState : null;
const openQuestion = (ticket: Ticket) => ticket.questions.some(question => question.answer === null);
const lastAnswer = (ticket: Ticket) => [ticket.answer, ...ticket.questions.map(row => row.answer)].filter(Boolean).at(-1)?.text ?? null;

/** What chat keeps of a ticket that has no chat.json yet (one made in the 研究工單 tab). */
function derived(ticket: Ticket): TicketChat {
  const answered = ticket.answer !== null && !openQuestion(ticket);
  return {
    version: 1, made: false, state: ticket.solvedAt ? "done" : answered ? "waiting" : "open", conclusion: lastAnswer(ticket),
    ...(ticket.solvedAt ? { solved: true } : {}), messages: [], aliases: [], parts: [], open: [], tasks: [],
  };
}

/**
 * `chat` brought up to date with the ticket: the user's 已解 holds (and so does taking it back), and the ticket's own
 * answer is its conclusion when that answer is newer than what chat concluded.
 */
function adopt(ticket: Ticket, chat: TicketChat): TicketChat {
  if (ticket.solvedAt) chat = { ...chat, state: "done", solved: true };
  // `done` that no 已解 stands behind any more was taken back: by reopening, or by a follow-up question.
  else if (chat.state === "done" && (chat.solved || chat.made && !ticket.questions.length)) chat = { ...chat, state: "waiting", solved: undefined };
  const latest = [ticket.answer, ...ticket.questions.map(row => row.answer)].flatMap(row => row?.text ? [{ text: row.text, at: row.at }] : [])
    .sort((a, b) => a.at.localeCompare(b.at)).at(-1);
  if (!latest || latest.at <= (chat.concludedAt ?? "")) return chat;
  return { ...chat, conclusion: oneLine(latest.text, CONCLUSION_LIMIT), concludedAt: latest.at };
}

function card(ticket: Ticket, chat: TicketChat | null): TicketCard {
  const own = chat ? adopt(ticket, chat) : derived(ticket);
  return {
    id: ticket.id, key: ticket.requestId, title: shownTitle(ticket), parent: ticket.parentId, updatedAt: ticket.updatedAt,
    // The tab's own questions and its 已解 come first: they are newer than what chat last wrote.
    state: openQuestion(ticket) ? "open" : ticket.solvedAt ? "done" : own.state,
    conclusion: own.conclusion, messages: own.messages, parts: own.parts, open: own.open, aliases: own.aliases, tasks: own.tasks, reportPath: ticket.reportPath,
  };
}

/** Every ticket of the project as chat shows it, in number order. A project without tickets has none. */
export function ticketBoard(folder: string): TicketCard[] {
  const root = projectRoot(folder);
  return listTickets(root).map(ticket => card(ticket, readChat(root, ticket.id)));
}

/** A ticket made from chat keeps its ticket.json in step, so the 研究工單 tab shows the same title, state and conclusion. */
function sync(ticket: Ticket, chat: TicketChat, at: string) {
  if (!chat.made || ticket.questions.length) return;
  const text = chat.state === "open" ? null : chat.conclusion;
  if (chat.state === "open") ticket.answer = null;
  else if (!ticket.answer || ticket.answer.text !== text) ticket.answer = { text, at, cites: ticket.answer?.cites ?? [] };
  ticket.solvedAt = chat.state === "done" ? ticket.solvedAt ?? at : null;
  if (ticket.solvedAt) chat.solved = true;
}

/** A state other than done takes the 已解 back, also on a ticket `sync` leaves alone. */
function reopen(ticket: Ticket, chat: TicketChat) {
  if (chat.state === "done") return;
  ticket.solvedAt = null;
  delete chat.solved;
}

function madeTicket(id: string, title: string, parent: string | null, topic: string, at: string): Ticket {
  return {
    id, requestId: randomUUID(), text: title, type: "想測的想法", parentId: parent, judgement: false, origin: null, topic,
    title: { text: title, by: "user" }, steps: [], assigned: null, reportPath: null,
    // Never delivered to the coordinator: it was made from the chat that already has it.
    delivery: "sent", answer: null, questions: [], sections: [], solvedAt: null, createdAt: at, updatedAt: at,
  };
}

const emptyChat = (): TicketChat => ({
  version: 1, made: true, state: "open", conclusion: null, messages: [], aliases: [], parts: [], open: [], tasks: [],
});

/** Refuses a ticket whose chat.json is there but cannot be read: writing would lose what it holds. */
function writable(root: string, id: string) {
  const dir = ticketDir(root, id, false);
  if (dir && !readChat(root, id) && lstatSync(join(dir.path, CHAT_NAME), { throwIfNoEntry: false })) {
    throw new Error(`${id}/chat.json cannot be read; it is left as it is.`);
  }
}

/** What `chat.json` would hold; throws when that is more than a reader takes. */
function sizedChat(id: string, chat: TicketChat) {
  chat.messages = chat.messages.slice(-MESSAGE_KEEP);
  const text = chatText(chat);
  if (Buffer.byteLength(text) > CHAT_LIMIT) throw new Error(`${id} holds too much to save (chat.json).`);
  return text;
}

/** Writes `chat.json` of a ticket whose folder is there. */
function writeChat(root: string, id: string, chat: TicketChat) {
  writable(root, id);
  const text = sizedChat(id, chat);
  const dir = ticketDir(root, id, true)!;
  writeFileAtomic(join(dir.path, CHAT_NAME), text, () => {
    if (ticketDir(root, id, false)?.identity.ino !== dir.identity.ino) throw new Error("Ticket directory changed.");
  });
}

// ---- Filing ----------------------------------------------------------------------------------------------------------

/** What a reply's <ticket …/> line says. */
export interface TicketTag { id?: string; title?: string; state?: string; conclusion?: string; parent?: string; open?: string }

export interface Filing {
  bot: string;
  /** The reply's chat line, and the user's line it answers; none for a reply that showed nothing. */
  reply?: string;
  ask?: string;
  tag?: TicketTag;
  /** Where the composer said the message goes: a ticket, "new", or nothing chosen. */
  target?: string | null;
  /** Worker tasks this reply started, and those whose report it is. */
  started?: readonly string[];
  reports?: readonly string[];
  /** Words to name a ticket with when the tag gives no title. */
  words: string;
}

const find = (cards: readonly TicketCard[], id: string | undefined) => {
  const wanted = id?.trim().toUpperCase();
  return wanted ? cards.find(row => row.id === wanted) ?? cards.find(row => row.aliases.includes(wanted)) : undefined;
};

/** Whether `id` may hang under `parent` without the two going round in a circle. */
function mayParent(cards: readonly { id: string; parent: string | null }[], id: string, parent: string) {
  const seen = new Set<string>();
  for (let at: string | null = parent; at && !seen.has(at); at = cards.find(row => row.id === at)?.parent ?? null) {
    if (at === id) return false;
    seen.add(at);
  }
  return true;
}

/**
 * Files a reply: under the tag's ticket (or a new one), else under the ticket whose worker reported, else where the
 * composer said. Returns the ticket's number, or null when there is nothing to file it under.
 */
export function fileReply(folder: string, filing: Filing): Promise<string | null> {
  return change(folder, store => {
    recover(store.root);
    const tickets = store.all();
    const cards = tickets.map(ticket => card(ticket, readChat(store.root, ticket.id)));
    const tag = filing.tag ?? {};
    const worked = cards.find(row => filing.reports?.some(task => row.tasks.includes(task)));
    const wantsNew = tag.id === "new" || (!tag.id && !worked && filing.target === "new");
    let found = wantsNew
      // The same reply filed again (a retry) stays on the ticket it made.
      ? cards.find(row => filing.reply && row.messages.some(message => message.reply === filing.reply))
      : find(cards, tag.id) ?? worked ?? find(cards, filing.target ?? undefined);
    const title = oneLine(tag.title, TITLE_LIMIT);
    if (!found && !wantsNew && !title) return null;
    const at = new Date().toISOString();
    let ticket: Ticket, chat: TicketChat;
    if (found) {
      ticket = tickets.find(row => row.id === found!.id)!;
      writable(store.root, ticket.id);
      chat = adopt(ticket, readChat(store.root, ticket.id) ?? derived(ticket));
      if (title) ticket.title = { text: title, by: "user" };
    } else {
      const id = ticketId(nextNumber(store.root, tickets));
      const name = title || oneLine(filing.words, TITLE_LIMIT) || id;
      ticket = madeTicket(id, name, null, topicFor(name, store.topics), at);
      chat = emptyChat();
      cards.push(found = card(ticket, chat));
    }
    const before = chat.messages.find(message => message.reply === filing.reply)?.was
      ?? { state: chat.state, conclusion: chat.conclusion, made: !tickets.some(row => row.id === ticket.id) };
    const parent = find(cards, tag.parent);
    if (parent && mayParent(cards, ticket.id, parent.id)) ticket.parentId = parent.id;
    const stated = stateOf(tag.state);
    chat.state = stated ?? chat.state;
    const conclusion = oneLine(tag.conclusion, CONCLUSION_LIMIT);
    // The same words filed again keep their time: a report written since is not older than them.
    if (conclusion && (conclusion !== chat.conclusion || !chat.concludedAt)) { chat.conclusion = conclusion; chat.concludedAt = at; }
    if (tag.open !== undefined) chat.open = tag.open.split("|").map(line => oneLine(line, CONCLUSION_LIMIT)).filter(Boolean).slice(0, 30);
    // Something left open takes a solved ticket up again.
    if (!stated && tag.open !== undefined && chat.open.length && chat.state === "done") chat.state = "open";
    reopen(ticket, chat);
    chat.tasks = [...new Set([...chat.tasks, ...filing.started ?? []])].slice(-100);
    // A reply is on one ticket, and a worker asked again reports to the ticket it was asked from.
    for (const other of cards) {
      if (other.id === ticket.id) continue;
      const moved = other.tasks.some(task => filing.started?.includes(task));
      if (!moved && !other.messages.some(message => message.reply === filing.reply)) continue;
      const theirs = readChat(store.root, other.id);
      if (!theirs) continue;
      theirs.messages = theirs.messages.filter(message => message.reply !== filing.reply);
      theirs.tasks = theirs.tasks.filter(task => !filing.started?.includes(task));
      writeChat(store.root, other.id, theirs);
    }
    if (filing.reply) {
      chat.messages = [...chat.messages.filter(message => message.reply !== filing.reply),
        { bot: filing.bot, reply: filing.reply, ...(filing.ask ? { ask: filing.ask } : {}), at, was: before, ...(conclusion ? { conclusion } : {}) }];
    }
    sync(ticket, chat, at);
    ticket.updatedAt = at;
    store.save(ticket);
    writeChat(store.root, ticket.id, chat);
    return ticket.id;
  });
}

// ---- Reorganising ----------------------------------------------------------------------------------------------------

export type TicketOp =
  | { op: "create"; ref?: string; title: string; parent?: string; state?: string; conclusion?: string }
  | { op: "set"; id: string; title?: string; state?: string; conclusion?: string; parent?: string | null; open?: string[] }
  | { op: "renumber"; map: Record<string, string> }
  | { op: "merge"; from: string[]; into: string; title?: string; state?: string; conclusion?: string }
  | { op: "move"; messages: string[]; to: string }
  | { op: "remove"; id: string }
  /** Takes one reply off whatever ticket it is on (the pane's 復原). */
  | { op: "unfile"; reply: string };

/** What chat knows of a reply that is on no ticket yet. */
export type ReplyLookup = (reply: string) => Omit<TicketMessage, "reply"> | null;

interface Files { ticket: string; chat: string | null }
/** One ticket a reorganisation touched: its number before and after, and its two files as they were and became. */
interface Entry { from: string | null; to: string | null; place?: string; before: Files | null; after: Files | null }
/** What an undo puts back, worked out before its first folder moves so that a cut-short one can be finished. */
interface Undo {
  restore: (Files & { id: string; later?: Partial<Pick<Ticket, "title" | "solvedAt">> })[];
  /** Tickets made since the reorganisation that go back under their parent's old number. */
  reparent: { id: string; parent: string | null }[];
}
/**
 * `stage` is there while files are being moved. Applying: "out" until every original has left its folder, then "in";
 * "back" once a cut-short run has them all out again. Undoing: "undo-out" until what it made has left, then "undo-in".
 */
interface Journal { at: string; summary: string; entries: Entry[]; undone?: true; stage?: "out" | "in" | "back" | "undo-out" | "undo-in"; undo?: Undo }

interface Draft {
  id: string;
  from: string | null;
  ticket: Ticket;
  chat: TicketChat;
  before: Files | null;
  legacy: string | null;
  removed?: boolean;
  into?: Draft;
  touched?: boolean;
}

const HISTORY = ".history";
const JOURNAL_LIMIT = 16 * 1024 * 1024;

function history(root: string) {
  const path = join(root, ".bot", "tickets", HISTORY);
  // A project with no ticket yet has no tickets folder either.
  directory(dirname(path), true);
  directory(path, true);
  return path;
}

const journalNumbers = (path: string) => readdirSync(path).flatMap(name => /^(\d+)\.json$/.exec(name)?.[1] ?? []).map(Number).sort((a, b) => a - b);

const readJournal = (path: string, n: number) => {
  const raw = readFile(join(path, `${n}.json`), JOURNAL_LIMIT, () => {});
  return raw === null ? null : JSON.parse(raw) as Journal;
};
const writeJournal = (root: string, n: number, journal: Journal) => writeFileAtomic(join(history(root), `${n}.json`), JSON.stringify(journal) + "\n");

const move = (from: string, to: string) => { if (existsSync(from) && !existsSync(to)) renameSync(from, to); };

/** Puts back everything a reorganisation that did not finish had moved or written. */
function rollBack(root: string, number: number, journal: Journal) {
  const tickets = join(root, ".bot", "tickets"), held = join(history(root), String(number));
  let stage = journal.stage;
  if (stage === "in") {
    for (const entry of journal.entries) {
      if (entry.place && !entry.place.startsWith(HISTORY)) move(join(tickets, entry.place), join(held, entry.from!));
    }
    for (const entry of journal.entries) {
      if (!entry.to || entry.to === entry.from) continue;
      if (entry.from) move(join(tickets, entry.to), join(held, entry.from));
      else {
        mkdirSync(join(held, "new"), { recursive: true });
        move(join(tickets, entry.to), join(held, "new", entry.to));
      }
    }
    // Said before anything goes home: run again from "in", the moves above would take the originals for what was made.
    stage = "back";
    writeJournal(root, number, { ...journal, stage });
  }
  for (const entry of journal.entries) {
    if (!entry.from) continue;
    const home = join(tickets, entry.from);
    if (entry.to !== entry.from) move(join(held, entry.from), home);
    if (stage === "out") continue;
    writeFileAtomic(join(home, "ticket.json"), entry.before!.ticket);
    if (entry.before!.chat !== null) writeFileAtomic(join(home, CHAT_NAME), entry.before!.chat);
    else if (existsSync(join(home, CHAT_NAME))) unlinkSync(join(home, CHAT_NAME));
  }
  writeJournal(root, number, { ...journal, stage: undefined, undone: true });
}

/** Carries an undo through from where its journal says it is; every step can be run again. */
function finishUndo(root: string, number: number, journal: Journal) {
  const tickets = join(root, ".bot", "tickets"), held = join(history(root), String(number), "undo");
  // What goes back waits in before/ under its old number, what was made in after/ under its new one: the two can be alike.
  const before = join(held, "before"), after = join(held, "after");
  if (journal.stage === "undo-out") {
    mkdirSync(before, { recursive: true });
    mkdirSync(after, { recursive: true });
    // Folders nested in another ticket move out first.
    for (const entry of journal.entries) if (entry.place) move(join(tickets, entry.place), join(before, entry.from!));
    for (const entry of journal.entries) {
      if (entry.to && entry.to !== entry.from) move(join(tickets, entry.to), entry.from ? join(before, entry.from) : join(after, entry.to));
    }
    journal = { ...journal, stage: "undo-in" };
    writeJournal(root, number, journal);
  }
  for (const entry of journal.entries) {
    if (entry.from && entry.from !== entry.to) move(join(before, entry.from), join(tickets, entry.from));
  }
  for (const { id, ticket, chat, later } of journal.undo!.restore) {
    const home = join(tickets, id);
    writeFileAtomic(join(home, "ticket.json"), ticket);
    if (chat !== null) writeFileAtomic(join(home, CHAT_NAME), chat);
    else if (existsSync(join(home, CHAT_NAME))) unlinkSync(join(home, CHAT_NAME));
    if (later) {
      const loaded = loadTicket(root, id)!;
      writeTicket(root, Object.assign(loaded.ticket, later), loaded.legacy);
    }
  }
  for (const { id, parent } of journal.undo!.reparent) {
    const ticket = loadTicket(root, id)?.ticket;
    if (!ticket) continue;
    ticket.parentId = parent;
    writeTicket(root, ticket);
  }
  writeJournal(root, number, { ...journal, stage: undefined, undo: undefined, undone: true });
}

/**
 * A reorganisation or undo cut off by a crash or a failed write is dealt with before anything else changes: the first
 * is taken back, the second finished. Returns the number of the reorganisation whose undo was finished here.
 */
function recover(root: string): number | null {
  const path = join(root, ".bot", "tickets", HISTORY);
  if (!existsSync(path)) return null;
  // An undo is of an older one when the newer are undone already, so the search goes on past those.
  for (const number of journalNumbers(path).reverse()) {
    const journal = readJournal(path, number);
    if (!journal?.stage) {
      if (journal?.undone) continue;
      return null;
    }
    if (journal.stage === "undo-out" || journal.stage === "undo-in") { finishUndo(root, number, journal); return number; }
    rollBack(root, number, journal);
    return null;
  }
  return null;
}

/** Applies `ops` to the whole project at once: all of them or, when one cannot be done, none. */
export function reorganise(folder: string, ops: readonly TicketOp[], lookup: ReplyLookup = () => null): Promise<{ undo: number; tickets: TicketCard[] }> {
  if (!ops.length) return Promise.reject(new Error("No operations."));
  return change(folder, store => {
    const root = store.root, at = new Date().toISOString(), tickets = join(root, ".bot", "tickets");
    recover(root);
    const drafts: Draft[] = store.all().map(current => {
      const loaded = loadTicket(root, current.id)!;
      const chat = readChat(root, current.id);
      return {
        id: current.id, from: current.id, ticket: loaded.ticket, legacy: loaded.legacy,
        chat: chat ? adopt(loaded.ticket, chat) : derived(loaded.ticket),
        before: { ticket: loaded.legacy ?? ticketText(loaded.ticket), chat: chat ? chatText(chat) : null },
      };
    });
    const refs = new Map<string, Draft>();
    const live = () => drafts.filter(draft => !draft.removed);
    const get = (name: unknown): Draft => {
      const wanted = String(name ?? "").trim(), upper = wanted.toUpperCase();
      const found = refs.get(wanted) ?? live().find(row => row.id === upper) ?? live().find(row => row.chat.aliases.includes(upper));
      if (!found || found.removed) throw new Error(`There is no ticket ${wanted}.`);
      return found;
    };
    let next = nextNumber(root, drafts);
    const create = (title: string, ref?: string) => {
      const name = oneLine(title, TITLE_LIMIT);
      if (!name) throw new Error("A new ticket needs a title.");
      const id = ticketId(next++);
      const draft: Draft = { id, from: null, ticket: madeTicket(id, name, null, topicFor(name, store.topics), at), chat: emptyChat(), before: null, legacy: null, touched: true };
      drafts.push(draft);
      if (ref) refs.set(ref, draft);
      return draft;
    };
    const set = (draft: Draft, fields: { title?: string; state?: string; conclusion?: string; parent?: string | null; open?: string[] }) => {
      const title = oneLine(fields.title, TITLE_LIMIT);
      if (title) {
        draft.ticket.title = { text: title, by: "user" };
        if (draft.chat.made && !draft.ticket.questions.length) draft.ticket.text = title;
      }
      if (fields.state !== undefined) {
        const state = stateOf(fields.state);
        if (!state) throw new Error(`state is one of ${CHAT_STATES.join(", ")}.`);
        draft.chat.state = state;
        reopen(draft.ticket, draft.chat);
      }
      if (fields.conclusion !== undefined) {
        const next = oneLine(fields.conclusion, CONCLUSION_LIMIT) || null;
        if (next !== draft.chat.conclusion || !draft.chat.concludedAt) draft.chat.concludedAt = at;
        draft.chat.conclusion = next;
      }
      if (fields.open !== undefined) draft.chat.open = fields.open.map(line => oneLine(line, CONCLUSION_LIMIT)).filter(Boolean).slice(0, 30);
      if (fields.parent !== undefined) {
        if (!fields.parent) draft.ticket.parentId = null;
        else {
          const parent = get(fields.parent);
          if (!mayParent(live().map(row => ({ id: row.id, parent: row.ticket.parentId })), draft.id, parent.id)) {
            throw new Error(`${draft.id} cannot go under ${parent.id}: that would be a circle.`);
          }
          draft.ticket.parentId = parent.id;
        }
      }
      draft.touched = true;
    };
    const reparent = (from: string, to: string | null) => {
      for (const row of live()) {
        if (row.ticket.parentId !== from) continue;
        row.ticket.parentId = to === row.id ? null : to;
        row.touched = true;
      }
    };

    for (const op of ops) {
      if (op.op === "create") {
        const draft = create(op.title, op.ref);
        set(draft, { state: op.state, conclusion: op.conclusion, parent: op.parent });
      } else if (op.op === "set") set(get(op.id), op);
      else if (op.op === "renumber") {
        const moves = Object.entries(op.map ?? {}).map(([from, to]) => ({ draft: get(from), to: idSchema.parse(String(to).trim().toUpperCase()) }));
        const moving = new Set(moves.map(move => move.draft));
        for (const { to } of moves) {
          if (live().some(row => !moving.has(row) && (row.id === to || row.chat.aliases.includes(to)))) throw new Error(`${to} is taken.`);
        }
        if (new Set(moves.map(move => move.to)).size !== moves.length) throw new Error("Two tickets cannot take one number.");
        const renamed = new Map(moves.map(move => [move.draft.id, move.to]));
        for (const row of live()) {
          const parent = row.ticket.parentId;
          if (parent && renamed.has(parent)) { row.ticket.parentId = renamed.get(parent)!; row.touched = true; }
        }
        for (const { draft, to } of moves) {
          const old = draft.id;
          if (old === to) continue;
          draft.id = draft.ticket.id = to;
          // An old number another ticket takes now leads there, not here.
          draft.chat.aliases = [...new Set([...draft.chat.aliases, old])].filter(alias => alias !== to);
          if (draft.ticket.reportPath) draft.ticket.reportPath = draft.ticket.reportPath.replace(`/tickets/${old}/`, `/tickets/${to}/`);
          if (draft.ticket.card) draft.ticket.card.path = draft.ticket.card.path.replace(`tickets/${old}/`, `tickets/${to}/`);
          draft.touched = true;
        }
        for (const row of live()) row.chat.aliases = row.chat.aliases.filter(alias => !live().some(other => other.id === alias));
      } else if (op.op === "merge") {
        if (!op.from?.length) throw new Error("merge needs the tickets to take in (from).");
        const sources = [...new Set(op.from.map(get))];
        const target = op.into === "new" ? create(op.title ?? "") : get(op.into);
        // Before the merge names it anew.
        if (op.into !== "new" && !target.chat.parts.length) target.chat.own ??= { title: shownTitle(target.ticket), conclusion: target.chat.conclusion };
        set(target, { title: op.title, state: op.state, conclusion: op.conclusion });
        for (const source of sources) {
          if (source === target) continue;
          // Bound here: `x.chat.messages` in the built host bundle reads to the app-feature scan as `api.chat.messages`.
          const mine = source.chat, into = target.chat;
          const own = new Set(mine.parts.flatMap(part => part.replies));
          target.chat.parts.push(...mine.parts, {
            id: source.id, title: shownTitle(source.ticket), conclusion: mine.conclusion, state: mine.state, at,
            replies: mine.messages.map(message => message.reply).filter(reply => !own.has(reply)),
          });
          into.messages = [...into.messages, ...mine.messages].sort((a, b) => a.at.localeCompare(b.at));
          target.chat.aliases = [...new Set([...target.chat.aliases, ...mine.aliases, source.id])];
          // A question asked in the tab and not answered stays in sight.
          const asked = [
            ...!mine.made && source.ticket.answer === null ? [source.ticket.text] : [],
            ...source.ticket.questions.filter(row => row.answer === null).map(row => row.text),
          ];
          target.chat.open = [...new Set([...target.chat.open, ...mine.open, ...asked.map(text => oneLine(text, CONCLUSION_LIMIT))])];
          target.chat.tasks = [...new Set([...target.chat.tasks, ...mine.tasks])];
          // A target anywhere below the source takes the source's place first, so it can never end up under itself.
          const rows = live().map(row => ({ id: row.id, parent: row.ticket.parentId }));
          if (target.ticket.parentId && !mayParent(rows, source.id, target.ticket.parentId)) target.ticket.parentId = source.ticket.parentId;
          source.removed = true;
          source.into = target;
          reparent(source.id, target.id);
        }
      } else if (op.op === "move") {
        const target = get(op.to);
        for (const reply of op.messages ?? []) {
          let message: TicketMessage | undefined;
          for (const row of live()) {
            const data = row.chat, held = data.messages, at = held.findIndex(item => item.reply === reply);
            if (at < 0) continue;
            [message] = held.splice(at, 1);
            row.chat.parts = row.chat.parts.map(part => ({ ...part, replies: part.replies.filter(item => item !== reply) }));
            row.touched = true;
          }
          const unfiled = message ? null : lookup(reply);
          if (!message && !unfiled) throw new Error(`There is no reply ${reply}.`);
          const { messages } = target.chat;
          messages.push(message ?? { reply, ...unfiled! });
          target.touched = true;
        }
        const { messages } = target.chat;
        messages.sort((a, b) => a.at.localeCompare(b.at));
      } else if (op.op === "unfile") {
        for (const row of live()) {
          const kept = row.chat;
          if (!kept.messages.some(message => message.reply === op.reply)) continue;
          kept.messages = kept.messages.filter(message => message.reply !== op.reply);
          row.touched = true;
        }
      } else if (op.op === "remove") {
        const draft = get(op.id);
        draft.removed = true;
        reparent(draft.id, draft.ticket.parentId);
      } else throw new Error(`Unknown operation ${String((op as { op?: unknown }).op)}.`);
    }

    if (!consistent(live().map(draft => draft.ticket))) throw new Error("That would leave a ticket under a missing one, or in a circle.");
    const number = (journalNumbers(history(root)).at(-1) ?? 0) + 1;
    const changed = drafts.filter(draft => (draft.from !== null || !draft.removed) && (draft.touched || draft.removed));
    const moving = (draft: Draft) => draft.from !== null && (draft.removed || draft.id !== draft.from);
    // Everything that could refuse a write is checked before the first folder moves.
    for (const draft of changed) {
      if (draft.from) writable(root, draft.from);
      if (draft.removed) continue;
      sync(draft.ticket, draft.chat, at);
      draft.ticket.updatedAt = at;
      sizedTicket(draft.ticket);
      sizedChat(draft.id, draft.chat);
      if (draft.id !== draft.from && existsSync(join(tickets, draft.id)) && !changed.some(other => other.from === draft.id && moving(other))) {
        throw new Error(`${draft.id} is taken: there is a folder of that name.`);
      }
    }
    const entries: Entry[] = changed.map(draft => {
      let survivor = draft.into;
      while (survivor?.into) survivor = survivor.into;
      let place: string | undefined;
      if (draft.removed && survivor && !survivor.removed) {
        // A number used again may already have a folder there.
        let name = draft.from!;
        for (let n = 2; survivor.from && existsSync(join(tickets, survivor.from, "merged", name)); n++) name = `${draft.from}-${n}`;
        place = `${survivor.id}/merged/${name}`;
      } else if (draft.removed) place = `${HISTORY}/${number}/${draft.from}`;
      return {
        from: draft.from, to: draft.removed ? null : draft.id, ...(place ? { place } : {}), before: draft.before,
        after: draft.removed ? null : { ticket: ticketText(draft.ticket), chat: chatText(draft.chat) },
      };
    });
    // Recorded before anything moves, so a cut-short run can be taken back.
    const journal: Journal = { at, summary: ops.map(op => op.op).join(", "), entries, stage: "out" };
    const held = join(history(root), String(number));
    writeJournal(root, number, journal);
    try {
      mkdirSync(held, { recursive: true });
      for (const draft of changed) if (moving(draft)) renameSync(join(tickets, draft.from!), join(held, draft.from!));
      journal.stage = "in";
      writeJournal(root, number, journal);
      for (const draft of changed) {
        if (draft.removed) continue;
        if (draft.from && draft.id !== draft.from) renameSync(join(held, draft.from), join(tickets, draft.id));
        writeTicket(root, draft.ticket, draft.legacy);
        writeChat(root, draft.id, draft.chat);
      }
      for (const entry of entries) {
        if (!entry.place || entry.place.startsWith(HISTORY)) continue;
        mkdirSync(dirname(join(tickets, entry.place)), { recursive: true });
        renameSync(join(held, entry.from!), join(tickets, entry.place));
      }
      // `journal` keeps its stage: should this write fail, what is above must still be taken back.
      writeJournal(root, number, { ...journal, stage: undefined });
    } catch (error) {
      rollBack(root, number, journal);
      throw error;
    }
    return { undo: number, tickets: readAll(root).map(ticket => card(ticket, readChat(root, ticket.id))) };
  });
}

/**
 * The pane's 復原 and 另開一張: takes the filing of `reply` back, or gives it a ticket of its own. The ticket gets back
 * what it said before (only while this is still its newest reply); one the reply made goes. One reorganisation, so
 * app_tickets `undo` takes it back.
 */
export function unfileReply(folder: string, reply: string, ownTicket: boolean): Promise<unknown> {
  const card = ticketBoard(folder).find(row => row.messages.some(message => message.reply === reply));
  const message = card?.messages.find(row => row.reply === reply);
  if (!card || !message?.was) return Promise.reject(new Error("That filing cannot be taken back any more."));
  const { was } = message;
  if (was.made && !ownTicket && card.messages.length === 1 && !card.parts.length && !card.reportPath) return reorganise(folder, [{ op: "remove", id: card.id }]);
  const ops: TicketOp[] = ownTicket
    ? [{ op: "create", ref: "own", title: card.conclusion ?? card.title, state: card.state, ...(card.conclusion ? { conclusion: card.conclusion } : {}) }, { op: "move", messages: [reply], to: "own" }]
    : [{ op: "unfile", reply }];
  if (!was.made && card.messages.at(-1)?.reply === reply) ops.push({ op: "set", id: card.id, state: was.state, conclusion: was.conclusion ?? "" });
  return reorganise(folder, ops);
}

/** The report of each ticket merged into `id` (their folders lie under its `merged/`), as paths, in `parts`' order. */
export function partReports(folder: string, id: string, parts: readonly string[]): (string | null)[] {
  if (!parts.length) return [];
  const found = new Map<string, string[]>();
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try { names = readdirSync(join(dir, "merged")).sort(); }
    catch { return; }
    for (const name of names) {
      const own = /^(T-\d{2,10})(?:-\d+)?$/.exec(name)?.[1];
      const at = join(dir, "merged", name);
      if (!own || !lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) continue;
      const report = [join(at, "report.md"), join(at, "report.html")].find(path => lstatSync(path, { throwIfNoEntry: false })?.isFile());
      if (report) found.set(own, [...found.get(own) ?? [], report]);
      if (depth < 8) walk(at, depth + 1);
    }
  };
  walk(join(folder, ".bot", "tickets", id), 0);
  return parts.map(part => found.get(part)?.shift() ?? null);
}

/** What a later change in the 研究工單 tab or by a worker would have touched; chat's own filing is not in it. */
const work = (ticket: Ticket) => JSON.stringify([ticket.reportPath, ticket.questions.map(row => [row.requestId, row.answer?.text]), ticket.steps.length, ticket.sections.map(row => row.hash)]);

/**
 * Undoes the last reorganisation not undone yet, as a whole. Replies filed since stay on their tickets, and so do a later
 * title, 已解 and worker tasks. Refused when a ticket it made or changed got a report, a step or a question since.
 * An undo that was cut off is finished instead, and no further one is started. `expected`: the one the caller means
 * (`reorganise`'s `undo`); refused when the last one is another.
 */
export function undoReorganise(folder: string, expected?: number): Promise<{ undone: number; tickets: TicketCard[] }> {
  return change(folder, store => {
    const root = store.root, path = history(root), tickets = join(root, ".bot", "tickets");
    const result = (undone: number) => ({ undone, tickets: readAll(root).map(ticket => card(ticket, readChat(root, ticket.id))) });
    const finished = recover(root);
    const another = "Cannot undo: the tickets were reorganised since.";
    if (finished !== null) {
      if (expected !== undefined && finished !== expected) throw new Error(another);
      return result(finished);
    }
    let number = 0, journal: Journal | null = null;
    for (const n of journalNumbers(path).reverse()) {
      const read = readJournal(path, n);
      if (read && !read.undone) { number = n; journal = read; break; }
    }
    if (!journal) throw new Error("There is no reorganisation to undo.");
    if (expected !== undefined && number !== expected) throw new Error(another);
    const extra = new Map<Entry, TicketMessage[]>(), tasks = new Map<Entry, string[]>();
    const later = new Map<Entry, Undo["restore"][number]["later"]>();
    for (const entry of journal.entries) {
      if (entry.place && !existsSync(join(tickets, entry.place))) throw new Error(`Cannot undo: ${entry.place} is gone.`);
      if (!entry.to) continue;
      const current = loadTicket(root, entry.to)?.ticket;
      const was = JSON.parse(entry.after!.ticket).ticket as Ticket;
      if (!current || work(current) !== work(was)) throw new Error(`Cannot undo: ${entry.to} changed since (a report, a step or a question).`);
      writable(root, entry.to);
      const after = parseChat(entry.after!.chat), now = readChat(root, entry.to);
      const known = new Set(after?.messages.map(row => row.reply));
      extra.set(entry, now?.messages.filter(row => !known.has(row.reply)) ?? []);
      tasks.set(entry, now?.tasks.filter(task => !after?.tasks.includes(task)) ?? []);
      const changes = {
        ...(current.title && JSON.stringify(current.title) !== JSON.stringify(was.title) ? { title: current.title } : {}),
        ...(current.solvedAt !== was.solvedAt ? { solvedAt: current.solvedAt } : {}),
      };
      if (Object.keys(changes).length) later.set(entry, changes);
    }
    // Replies filed since on a ticket this undo takes away go to the last one it brings back.
    const made = journal.entries.filter(entry => !entry.from);
    const orphans = made.flatMap(entry => extra.get(entry) ?? []), orphaned = made.flatMap(entry => tasks.get(entry) ?? []);
    const heir = journal.entries.filter(entry => entry.from && !entry.to).at(-1) ?? journal.entries.find(entry => entry.from);
    const restore = journal.entries.flatMap(entry => {
      if (!entry.from) return [];
      const added = [...extra.get(entry) ?? [], ...entry === heir ? orphans : []];
      const working = [...tasks.get(entry) ?? [], ...entry === heir ? orphaned : []];
      let text = entry.before!.chat;
      if (added.length || working.length) {
        const chat = parseChat(text) ?? derived(parseTicket(entry.from, entry.before!.ticket));
        chat.messages = [...chat.messages.filter(row => !added.some(item => item.reply === row.reply)), ...added];
        chat.tasks = [...new Set([...chat.tasks, ...working])];
        text = sizedChat(entry.from, chat);
      }
      const changes = later.get(entry);
      return [{ id: entry.from, ticket: entry.before!.ticket, chat: text, ...(changes ? { later: changes } : {}) }];
    });
    // A ticket made since under one that moved or went follows it back.
    const back = new Map(journal.entries.flatMap(entry => entry.to && entry.to !== entry.from ? [[entry.to, entry.from] as const] : []));
    const own = new Set(journal.entries.flatMap(entry => [entry.from, entry.to]));
    const reparent = readdirSync(tickets).flatMap(name => {
      if (!idSchema.safeParse(name).success || own.has(name)) return [];
      const parent = loadTicket(root, name)?.ticket.parentId;
      return parent && back.has(parent) ? [{ id: name, parent: back.get(parent)! }] : [];
    });
    // Recorded before anything moves, so a cut-short undo can be finished.
    const started: Journal = { ...journal, stage: "undo-out", undo: { restore, reparent } };
    writeJournal(root, number, started);
    finishUndo(root, number, started);
    return result(number);
  });
}

/** Writes what was said on a ticket to its `data/chat.md`, where a report writer starts. Returns the file's path. */
export function writeChatData(folder: string, id: string, text: string): Promise<string> {
  return change(folder, store => {
    const dir = ticketDir(store.root, id, false);
    if (!dir) throw new Error(`There is no ticket ${id}.`);
    const data = join(dir.path, "data");
    directory(data, true);
    writeFileAtomic(join(data, "chat.md"), text);
    return join(data, "chat.md");
  });
}

/** The `key`s of the tickets merged into ticket `id`, those merged into them too. */
export function mergedKeys(folder: string, id: string): string[] {
  const keys: string[] = [];
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try { names = readdirSync(join(dir, "merged")); }
    catch { return; }
    for (const name of names) {
      const at = join(dir, "merged", name);
      if (!lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) continue;
      try {
        const saved = JSON.parse(readFile(join(at, "ticket.json"), JOURNAL_LIMIT, () => {}) ?? "null") as { ticket?: { requestId?: unknown }; requestId?: unknown } | null;
        const key = saved?.ticket?.requestId ?? saved?.requestId;
        if (typeof key === "string") keys.push(key);
      } catch { /* a part that cannot be read has no key */ }
      if (depth < 8) walk(at, depth + 1);
    }
  };
  walk(join(folder, ".bot", "tickets", id), 0);
  return keys;
}
