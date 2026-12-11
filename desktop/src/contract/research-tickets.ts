import { z } from "zod";

export const RESEARCH_TICKETS_VIEW = "botling.tickets.tab";
export const TicketRequestId = z.uuid();
export interface TicketWorkerCapacity {
  limit: number | null;
  running: number;
  queuedTaskIds: string[];
}

export type TicketDeliveryStatus = "sending" | "sent" | "failed" | "uncertain";
