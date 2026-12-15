import { z } from "zod";

export const RESEARCH_TICKETS_VIEW = "botling.tickets.tab";
/** Where a project keeps its research tickets (each ticket's report.md and cards/), relative to the project folder. */
export const RESEARCH_TICKETS_FOLDER = ".bot/tickets";
/**
 * app_handoff's `group` that makes a worker the project's report writer: it runs on the Report writer setting, and a
 * handoff to it while the last writer was used within REPORT_WRITER_KEEP_MS, on the same engine, model and effort,
 * continues that writer (core/worker-core); a changed setting starts a new one.
 */
export const REPORT_WRITER_GROUP = "report-writer";
export const REPORT_WRITER_KEEP_MS = 60 * 60_000;
/** The Report writer setting's default: Antigravity on its default model and effort. */
export const DEFAULT_REPORT_WRITER = { engine: "agy", model: null, effort: null } as const;
export const TicketRequestId = z.uuid();
export interface TicketWorkerCapacity {
  limit: number | null;
  running: number;
  queuedTaskIds: string[];
}

export type TicketDeliveryStatus = "sending" | "sent" | "failed" | "uncertain";
