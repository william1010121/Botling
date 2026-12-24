// What the floating small report (TicketReport.tsx) walks through: a ticket's merged parts in order, then its own conclusion.
import type { TicketsView } from "../contract/tickets";

export interface TicketStep {
  /** A part's id, or the ticket's own id for the last step. */
  id: string;
  title: string;
  conclusion: string | null;
  /** The report's file URL; null without one. */
  report: string | null;
  /** This bot's message the step's "original messages" jumps to; null when it has none. */
  message: string | null;
}

export function ticketSteps(tickets: TicketsView | undefined, ticket: string): TicketStep[] {
  const item = tickets?.items.find(candidate => candidate.id === ticket);
  if (!item) return [];
  return [
    ...item.parts.map(part => ({ id: part.id, title: part.title, conclusion: part.conclusion, report: part.report ?? null, message: part.replies[0] ?? null })),
    { id: item.id, title: item.title, conclusion: item.conclusion, report: item.report ?? null, message: item.replies.at(-1) ?? null },
  ];
}
