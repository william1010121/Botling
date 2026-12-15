import { z } from "zod";

export const RESEARCH_TICKETS_VIEW = "botling.tickets.tab";
/** Where a project keeps its research tickets (each ticket's report.md and cards/), relative to the project folder. */
export const RESEARCH_TICKETS_FOLDER = ".bot/tickets";
export const TicketRequestId = z.uuid();
export interface TicketWorkerCapacity {
  limit: number | null;
  running: number;
  queuedTaskIds: string[];
}

export type TicketDeliveryStatus = "sending" | "sent" | "failed" | "uncertain";
