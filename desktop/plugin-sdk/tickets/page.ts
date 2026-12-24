// What the 研究工單 tab shows of each ticket beside its ticket.json: the same reading as the chat pane's (chat.ts
// `ticketBoard`), so titles, states, conclusions and grouping cannot differ, plus how the ticket got there (its own work,
// the merged tickets, conclusions filed since), its reports' times and the full report asked for.
import { join } from "node:path";
import { ticketBoard, type TicketCard } from "./chat";
import type { ChatState, TicketChat } from "./chat-file";
import { readFull, type FullReport } from "./full-file";
import { partFolders, reportTime, versionsOf } from "./full-report";
import { listTickets, projectRoot, readChat, type Ticket } from "./store";

export interface PagePart {
  id: string;
  title: string;
  conclusion: string | null;
  /** Its own report lies under the ticket's `merged/`. */
  report: boolean;
  replies: number;
  /** The last of its replies, to jump to in chat. */
  reply: { bot: string; reply: string } | null;
}
/** A conclusion filed on the ticket after the last merge. */
export interface PageFiled { bot: string; reply: string; at: string; conclusion: string }

export interface PageInfo {
  /** As the chat pane names it. */
  title: string;
  state: ChatState;
  conclusion: string | null;
  /** Made from chat: its ticket's own text was never asked as a question. */
  made: boolean;
  open: string[];
  /** The own work's name and conclusion from before the first merge. */
  own: { title: string | null; conclusion: string | null };
  parts: PagePart[];
  filed: PageFiled[];
  /** The last reply filed on the ticket. */
  reply: { bot: string; reply: string } | null;
  /** The attached report is older than the conclusion (both times known). */
  outdated: boolean;
  /** The attached report is a full report. */
  full: boolean;
  /** A full report asked for and not written yet. */
  writing: { at: string; delivery: FullReport["delivery"] | null } | null;
  /** Kept earlier reports, newest first. */
  versions: { name: string; at: string; full: boolean }[];
}

const lastReply = (messages: readonly { bot: string; reply: string }[]) => {
  const last = messages.at(-1);
  return last ? { bot: last.bot, reply: last.reply } : null;
};

/**
 * When the ticket's conclusion was last written, or null when nothing says. An answer that cites report sections was
 * written from the report, so it is not news to it.
 */
export function concludedAt(ticket: Ticket, chat: TicketChat | null): string | null {
  const answers = [ticket.answer, ...ticket.questions.map(row => row.answer)].flatMap(row => row ? [row] : []);
  // A ticket made from chat keeps a copy of chat's conclusion as its answer: chat's time is the one.
  if (chat?.made && !ticket.questions.length) return chat.concludedAt ?? null;
  const cited = new Set(answers.filter(answer => answer.cites.length).map(answer => answer.at));
  const times = [chat?.concludedAt, ...answers.filter(answer => answer.text !== null && !answer.cites.length).map(answer => answer.at)]
    .filter((at): at is string => !!at && !cited.has(at));
  return times.sort().at(-1) ?? null;
}

/** The replies filed after the last merge that changed the conclusion, newest first. */
function filedSince(card: TicketCard, chat: TicketChat | null): PageFiled[] {
  if (!chat?.parts.length) return [];
  const merged = new Set(card.parts.flatMap(part => part.replies));
  // A merge from before its time was kept: after the last reply any merged ticket brought.
  const since = chat.parts.map(part => part.at ?? card.messages.filter(row => part.replies.includes(row.reply)).map(row => row.at).sort().at(-1) ?? "")
    .sort().at(-1)!;
  if (!since) return [];
  const own = card.messages.filter(row => !merged.has(row.reply));
  return own.flatMap((message, index) => {
    if (message.at <= since) return [];
    const after = message.conclusion ?? (index + 1 < own.length ? own[index + 1]!.was?.conclusion : card.conclusion);
    return after && after !== message.was?.conclusion ? [{ bot: message.bot, reply: message.reply, at: message.at, conclusion: after }] : [];
  }).reverse().slice(0, 20);
}

/** Every ticket of the project by number, as the tab shows it. */
export function ticketPages(folder: string): Map<string, PageInfo> {
  const root = projectRoot(folder);
  const tickets = new Map(listTickets(root).map(ticket => [ticket.id, ticket]));
  return new Map(ticketBoard(root).map(card => {
    const ticket = tickets.get(card.id)!, chat = readChat(root, card.id), dir = join(root, ".bot", "tickets", card.id);
    const folders = partFolders(root, card.id, card.parts.map(part => part.id));
    const full = readFull(dir), written = reportTime(dir), concluded = concludedAt(ticket, chat);
    const answered = [ticket.answer, ...ticket.questions.map(row => row.answer)].flatMap(row => row?.text ? [row] : [])
      .sort((a, b) => a.at.localeCompare(b.at)).at(-1)?.text ?? null;
    return [card.id, {
      title: card.title, state: card.state, conclusion: card.conclusion, made: chat?.made ?? false, open: card.open,
      own: {
        title: chat?.own?.title ?? null,
        conclusion: chat?.own ? chat.own.conclusion : chat?.made ? (card.parts.length ? null : card.conclusion) : answered,
      },
      parts: card.parts.map((part, index) => ({
        id: part.id, title: part.title, conclusion: part.conclusion, replies: part.replies.length,
        report: !!folders[index] && reportTime(folders[index]!) !== null,
        reply: lastReply(card.messages.filter(row => part.replies.includes(row.reply))),
      })),
      filed: filedSince(card, chat),
      reply: lastReply(card.messages),
      outdated: ticket.reportPath !== null && written !== null && concluded !== null && written < Date.parse(concluded),
      full: ticket.reportPath !== null && !!(full?.writtenAt || full?.previousFull),
      writing: full && !full.writtenAt && !full.dismissed ? { at: full.requestedAt, delivery: full.delivery ?? null } : null,
      versions: versionsOf(dir),
    } satisfies PageInfo];
  }));
}
