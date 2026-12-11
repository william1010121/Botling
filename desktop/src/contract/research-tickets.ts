import { z } from "zod";

export const RESEARCH_TICKETS_VIEW = "botling.tickets.tab";
export const TicketRequestId = z.uuid();
export type TicketDeliveryStatus = "sending" | "sent" | "failed" | "uncertain";
