// Ticket mode (chat): filing a bot's reply under a ticket, reorganising tickets many at once, and undoing that as a whole.
// The store is the research tickets' own (store.ts, the same lock and ticket.json); what only chat needs is in chat.json
// (chat-file.ts). The app's core writes through here (core/tickets); the 研究工單 tab reads the same files.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../storage";
import {
  CHAT_LIMIT, CHAT_NAME, CHAT_STATES, CONCLUSION_LIMIT, MESSAGE_KEEP, chatText, parseChat,
  type ChatState, type TicketChat, type TicketMessage, type TicketPart,
} from "./chat-file";
import { readFile } from "./files";
import { TITLE_LIMIT, shownTitle, topicFor } from "./model";
import {
  change, directory, idSchema, listTickets, loadTicket, nextNumber, projectRoot, readAll, readChat, ticketDir, ticketId, ticketText,
  writeTicket, type Ticket,
} from "./store";

export { CHAT_STATES, CONCLUSION_LIMIT, type ChatState, type TicketMessage } from "./chat-file";

/** A ticket as chat shows it. */
export interface TicketCard {
  id: string;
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
    messages: [], aliases: [], parts: [], open: [], tasks: [],
  };
}

function card(ticket: Ticket, chat: TicketChat | null): TicketCard {
  const own = chat ?? derived(ticket);
  return {
    id: ticket.id, title: shownTitle(ticket), parent: ticket.parentId, updatedAt: ticket.updatedAt,
    // The tab's own questions and its 已解 come first: they are newer than what chat last wrote.
    state: openQuestion(ticket) ? "open" : ticket.solvedAt ? "done" : own.state,
    conclusion: own.conclusion, messages: own.messages, parts: own.parts, open: own.open, aliases: own.aliases, tasks: own.tasks,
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

/** Writes `chat.json` of a ticket whose folder is there. */
function writeChat(root: string, id: string, chat: TicketChat) {
  chat.messages = chat.messages.slice(-MESSAGE_KEEP);
  const text = chatText(chat);
  if (Buffer.byteLength(text) > CHAT_LIMIT) throw new Error(`${id} holds too much to save (chat.json).`);
  const dir = ticketDir(root, id, true)!;
  writeFileAtomic(join(dir.path, CHAT_NAME), text, () => {
    if (ticketDir(root, id, false)?.identity.ino !== dir.identity.ino) throw new Error("Ticket directory changed.");
  });
}

// ---- Filing ----------------------------------------------------------------------------------------------------------

/** What a reply's <ticket …/> line says. */
export interface TicketTag { id?: string; title?: string; state?: string; conclusion?: string; parent?: string }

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
      chat = readChat(store.root, ticket.id) ?? derived(ticket);
      if (title) ticket.title = { text: title, by: "user" };
    } else {
      const id = ticketId(nextNumber(store.root, tickets));
      const name = title || oneLine(filing.words, TITLE_LIMIT) || id;
      ticket = madeTicket(id, name, null, topicFor(name, store.topics), at);
      chat = emptyChat();
      cards.push(found = card(ticket, chat));
    }
    const parent = find(cards, tag.parent);
    if (parent && mayParent(cards, ticket.id, parent.id)) ticket.parentId = parent.id;
    chat.state = stateOf(tag.state) ?? chat.state;
    const conclusion = oneLine(tag.conclusion, CONCLUSION_LIMIT);
    if (conclusion) chat.conclusion = conclusion;
    chat.tasks = [...new Set([...chat.tasks, ...filing.started ?? []])].slice(-100);
    if (filing.reply) {
      // A reply is on one ticket.
      for (const other of cards) {
        if (other.id === ticket.id || !other.messages.some(message => message.reply === filing.reply)) continue;
        const theirs = readChat(store.root, other.id);
        if (!theirs) continue;
        theirs.messages = theirs.messages.filter(message => message.reply !== filing.reply);
        writeChat(store.root, other.id, theirs);
      }
      chat.messages = [...chat.messages.filter(message => message.reply !== filing.reply),
        { bot: filing.bot, reply: filing.reply, ...(filing.ask ? { ask: filing.ask } : {}), at }];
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
  | { op: "remove"; id: string };

/** What chat knows of a reply that is on no ticket yet. */
export type ReplyLookup = (reply: string) => Omit<TicketMessage, "reply"> | null;

interface Files { ticket: string; chat: string | null }
/** One ticket a reorganisation touched: its number before and after, and its two files as they were and became. */
interface Entry { from: string | null; to: string | null; place?: string; before: Files | null; after: Files | null }
interface Journal { at: string; summary: string; entries: Entry[]; undone?: true }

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

/** Applies `ops` to the whole project at once: all of them or, when one cannot be done, none. */
export function reorganise(folder: string, ops: readonly TicketOp[], lookup: ReplyLookup = () => null): Promise<{ undo: number; tickets: TicketCard[] }> {
  if (!ops.length) return Promise.reject(new Error("No operations."));
  return change(folder, store => {
    const root = store.root, at = new Date().toISOString();
    const drafts: Draft[] = store.all().map(current => {
      const loaded = loadTicket(root, current.id)!;
      const chat = readChat(root, current.id);
      return {
        id: current.id, from: current.id, ticket: loaded.ticket, legacy: loaded.legacy, chat: chat ?? derived(loaded.ticket),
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
        if (state !== "done") draft.ticket.solvedAt = null;
      }
      if (fields.conclusion !== undefined) draft.chat.conclusion = oneLine(fields.conclusion, CONCLUSION_LIMIT) || null;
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
        set(target, { title: op.title, state: op.state, conclusion: op.conclusion });
        for (const source of sources) {
          if (source === target) continue;
          const mine = source.chat;
          const own = new Set(mine.parts.flatMap(part => part.replies));
          target.chat.parts.push(...mine.parts, {
            id: source.id, title: shownTitle(source.ticket), conclusion: mine.conclusion, state: mine.state,
            replies: mine.messages.map(message => message.reply).filter(reply => !own.has(reply)),
          });
          target.chat.messages = [...target.chat.messages, ...mine.messages].sort((a, b) => a.at.localeCompare(b.at));
          target.chat.aliases = [...new Set([...target.chat.aliases, ...mine.aliases, source.id])];
          target.chat.open = [...target.chat.open, ...mine.open];
          target.chat.tasks = [...new Set([...target.chat.tasks, ...mine.tasks])];
          // The target leaves the source's line first, so it can never end up under itself.
          if (target.ticket.parentId === source.id) target.ticket.parentId = source.ticket.parentId;
          source.removed = true;
          source.into = target;
          reparent(source.id, target.id);
        }
      } else if (op.op === "move") {
        const target = get(op.to);
        for (const reply of op.messages ?? []) {
          let message: TicketMessage | undefined;
          for (const row of live()) {
            const at = row.chat.messages.findIndex(item => item.reply === reply);
            if (at < 0) continue;
            [message] = row.chat.messages.splice(at, 1);
            row.chat.parts = row.chat.parts.map(part => ({ ...part, replies: part.replies.filter(item => item !== reply) }));
            row.touched = true;
          }
          const unfiled = message ? null : lookup(reply);
          if (!message && !unfiled) throw new Error(`There is no reply ${reply}.`);
          target.chat.messages.push(message ?? { reply, ...unfiled! });
          target.touched = true;
        }
        target.chat.messages.sort((a, b) => a.at.localeCompare(b.at));
      } else if (op.op === "remove") {
        const draft = get(op.id);
        draft.removed = true;
        reparent(draft.id, draft.ticket.parentId);
      } else throw new Error(`Unknown operation ${String((op as { op?: unknown }).op)}.`);
    }

    const number = (journalNumbers(history(root)).at(-1) ?? 0) + 1;
    const changed = drafts.filter(draft => (draft.from !== null || !draft.removed) && (draft.touched || draft.removed));
    for (const draft of changed) {
      if (draft.removed) continue;
      sync(draft.ticket, draft.chat, at);
      draft.ticket.updatedAt = at;
    }
    const entries: Entry[] = changed.map(draft => {
      let survivor = draft.into;
      while (survivor?.into) survivor = survivor.into;
      const place = !draft.removed ? undefined : survivor && !survivor.removed ? `${survivor.id}/merged/${draft.from}` : `${HISTORY}/${number}/${draft.from}`;
      return {
        from: draft.from, to: draft.removed ? null : draft.id, ...(place ? { place } : {}), before: draft.before,
        after: draft.removed ? null : { ticket: ticketText(draft.ticket), chat: chatText(draft.chat) },
      };
    });
    // Recorded before anything moves, so a cut-short run leaves what it was doing.
    const journal: Journal = { at, summary: ops.map(op => op.op).join(", "), entries };
    const tickets = join(root, ".bot", "tickets"), held = join(history(root), String(number));
    writeFileAtomic(join(history(root), `${number}.json`), JSON.stringify(journal) + "\n");
    mkdirSync(held, { recursive: true });
    for (const draft of changed) if (draft.from && (draft.removed || draft.id !== draft.from)) renameSync(join(tickets, draft.from), join(held, draft.from));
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
    return { undo: number, tickets: readAll(root).map(ticket => card(ticket, readChat(root, ticket.id))) };
  });
}

/** What a later change in the 研究工單 tab or by a worker would have touched; chat's own filing is not in it. */
const work = (ticket: Ticket) => JSON.stringify([ticket.reportPath, ticket.questions.map(row => [row.requestId, row.answer?.text]), ticket.steps.length, ticket.sections.map(row => row.hash)]);

/**
 * Undoes the last reorganisation not undone yet, as a whole. Replies filed since stay on their tickets. Refused when a
 * ticket it made or changed got a report, a step or a question since.
 */
export function undoReorganise(folder: string): Promise<{ undone: number; tickets: TicketCard[] }> {
  return change(folder, store => {
    const root = store.root, path = history(root), tickets = join(root, ".bot", "tickets");
    let number = 0, journal: Journal | null = null;
    for (const n of journalNumbers(path).reverse()) {
      const raw = readFile(join(path, `${n}.json`), JOURNAL_LIMIT, () => {});
      const read = raw === null ? null : JSON.parse(raw) as Journal;
      if (read && !read.undone) { number = n; journal = read; break; }
    }
    if (!journal) throw new Error("There is no reorganisation to undo.");
    const extra = new Map<Entry, TicketMessage[]>();
    for (const entry of journal.entries) {
      if (entry.place && !existsSync(join(tickets, entry.place))) throw new Error(`Cannot undo: ${entry.place} is gone.`);
      if (!entry.to) continue;
      const current = loadTicket(root, entry.to)?.ticket;
      const was = JSON.parse(entry.after!.ticket).ticket as Ticket;
      if (!current || work(current) !== work(was)) throw new Error(`Cannot undo: ${entry.to} changed since (a report, a step or a question).`);
      const known = new Set(parseChat(entry.after!.chat)?.messages.map(row => row.reply));
      extra.set(entry, readChat(root, entry.to)?.messages.filter(row => !known.has(row.reply)) ?? []);
    }
    // Replies filed since on a ticket this undo takes away go to the last one it brings back.
    const orphans = journal.entries.filter(entry => !entry.from).flatMap(entry => extra.get(entry) ?? []);
    const heir = journal.entries.filter(entry => entry.from && !entry.to).at(-1) ?? journal.entries.find(entry => entry.from);
    const held = join(path, String(number), "undo");
    mkdirSync(held, { recursive: true });
    // Folders nested in another ticket move out first.
    for (const entry of journal.entries) if (entry.place) renameSync(join(tickets, entry.place), join(held, entry.from!));
    for (const entry of journal.entries) {
      if (entry.to && (entry.to !== entry.from)) renameSync(join(tickets, entry.to), join(held, entry.from ?? entry.to));
    }
    const back = new Map(journal.entries.flatMap(entry => entry.to && entry.to !== entry.from ? [[entry.to, entry.from] as const] : []));
    for (const entry of journal.entries) {
      if (!entry.from) continue;
      const home = join(tickets, entry.from);
      if (entry.from !== entry.to) renameSync(join(held, entry.from), home);
      writeFileAtomic(join(home, "ticket.json"), entry.before!.ticket);
      let chat = parseChat(entry.before!.chat);
      const added = [...extra.get(entry) ?? [], ...entry === heir ? orphans : []];
      if (added.length) {
        chat ??= derived(loadTicket(root, entry.from)!.ticket);
        chat.messages = [...chat.messages.filter(row => !added.some(item => item.reply === row.reply)), ...added];
        writeChat(root, entry.from, chat);
      } else if (entry.before!.chat !== null) writeFileAtomic(join(home, CHAT_NAME), entry.before!.chat);
      else if (existsSync(join(home, CHAT_NAME))) unlinkSync(join(home, CHAT_NAME));
    }
    // A ticket made since under one that moved or went follows it back.
    const restored = new Set(journal.entries.flatMap(entry => entry.from ?? []));
    for (const name of readdirSync(tickets)) {
      if (!idSchema.safeParse(name).success || restored.has(name)) continue;
      const ticket = loadTicket(root, name)?.ticket;
      if (!ticket?.parentId || !back.has(ticket.parentId)) continue;
      ticket.parentId = back.get(ticket.parentId)!;
      writeTicket(root, ticket);
    }
    journal.undone = true;
    writeFileAtomic(join(path, `${number}.json`), JSON.stringify(journal) + "\n");
    return { undone: number, tickets: readAll(root).map(ticket => card(ticket, readChat(root, ticket.id))) };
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
