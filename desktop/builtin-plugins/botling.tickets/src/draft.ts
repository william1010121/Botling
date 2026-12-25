// What a text box holds before it is sent, and a ticket as the panel's list keeps it.
import type { Origin, Ticket } from "../../../plugin-sdk/tickets/store";
import { TEXT_LIMIT, TYPES, ticketState } from "../../../plugin-sdk/tickets/model";
import type { PageInfo } from "../../../plugin-sdk/tickets/page";
import type { TicketRow } from "./views";

/** What was last sent from a draft: sending the same text the same way again reuses its request id (no second ticket). */
export type Request = { requestId: string; text: string; type: Ticket["type"]; parentId: string | null; origin: Origin | null; ask: boolean };
/** A text box's draft per ticket (null: a new ticket). `fork`: the question or section a sub-ticket would come from. */
export type Draft = { text: string; type: Ticket["type"]; fork: Origin | null; request?: Request };

/** A stored draft as this panel writes it, or null. */
export function readDraft(value: unknown): Draft | null {
  const raw = value as Partial<Draft> | null;
  if (!raw || typeof raw.text !== "string" || !raw.text || !TYPES.includes(raw.type!)) return null;
  return { text: raw.text.slice(0, TEXT_LIMIT), type: raw.type!, fork: raw.fork ?? null, ...(typeof raw.request?.requestId === "string" ? { request: raw.request } : {}) };
}

export const asRow = (ticket: Ticket & { page?: PageInfo; focus?: boolean }, queued = false): TicketRow => ({ ...ticket, state: ticketState(ticket), queued });
