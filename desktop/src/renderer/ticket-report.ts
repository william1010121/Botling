// What the floating small report (TicketReport.tsx) walks through: a ticket's merged parts in order, then its own conclusion.
import type { MessageView, ResultOf } from "../contract";
import type { TicketsView } from "../contract/tickets";

export interface TicketStep {
  /** A part's id, or the ticket's own id for the last step. */
  id: string;
  title: string;
  conclusion: string | null;
  /** The report's file URL; null without one. */
  report: string | null;
  /** This bot's replies the step was filed from. */
  replies: readonly string[];
}

export function ticketSteps(tickets: TicketsView | undefined, ticket: string): TicketStep[] {
  const item = tickets?.items.find(candidate => candidate.id === ticket);
  if (!item) return [];
  // The ticket's own replies are those no part holds (the view lists a part's under both).
  const theirs = new Set(item.parts.flatMap(part => part.replies));
  const own = item.replies.filter(reply => !theirs.has(reply));
  return [
    ...item.parts.map(part => ({ id: part.id, title: part.title, conclusion: part.conclusion, report: part.report ?? null, replies: part.replies })),
    { id: item.id, title: item.title, conclusion: item.conclusion, report: item.report ?? null, replies: own.length ? own : item.replies },
  ];
}

/** A step's messages: its replies, each after the message of yours it answered, oldest first. */
export interface StepMessages {
  messages: MessageView[];
  /** Replies that could not be found. */
  missing: number;
  /** Why older lines could not be read. */
  failed?: string;
}

/**
 * The replies of a step, from the lines the chat holds and, for older ones, a page of history read back to each (the chat
 * itself keeps what it holds). Your message before a reply is taken along when it is among those lines.
 */
export async function stepMessages(replies: readonly string[], loaded: readonly MessageView[], more: boolean,
  history: (before: string, until: string) => Promise<ResultOf<"chat.history">>): Promise<StepMessages> {
  let lines = [...loaded];
  let failed: string | undefined;
  const has = (id: string) => lines.some(line => line.id === id);
  for (const id of replies) {
    if (has(id) || !more || !lines[0]) continue;
    try {
      const page = await history(lines[0].id, id);
      lines = [...page.messages.filter(message => !has(message.id)), ...lines];
      more = page.hasMore;
    } catch (failure) {
      failed = failure instanceof Error ? failure.message : String(failure);
      break;
    }
  }
  const wanted = new Set<number>();
  let missing = 0;
  for (const id of new Set(replies)) {
    const at = lines.findIndex(line => line.id === id);
    if (at < 0) { missing += 1; continue; }
    wanted.add(at);
    const replyTo = lines[at]!.replyTo;
    const asked = lines.findLastIndex((line, index) => index < at && line.role === "user" && (!replyTo || line.id === replyTo));
    if (asked >= 0) wanted.add(asked);
  }
  return { messages: [...wanted].sort((a, b) => a - b).map(index => lines[index]!), missing, ...(failed ? { failed } : {}) };
}

/** Whether a conclusion only says how the first reply begins, so showing both would say it twice. */
export function repeatsOpening(conclusion: string, reply: string): boolean {
  const plain = (text: string) => text.replace(/[*_`#>|\s]/g, "").replace(/(…|\.{3}|[。.])+$/, "");
  return plain(reply).startsWith(plain(conclusion));
}
