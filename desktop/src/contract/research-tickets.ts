import { z } from "zod";

export const RESEARCH_TICKETS_VIEW = "botling.tickets.tab";
/** Where a project keeps its research tickets (each ticket's report.md and cards/), relative to the project folder. */
export const RESEARCH_TICKETS_FOLDER = ".bot/tickets";
/**
 * app_handoff's `group` that makes a worker the project's report writer: it runs on the Report writer setting's engine
 * (whatever the coordinator named) and on the model and effort the coordinator named for that handoff when the core knows
 * them, else the setting's. A handoff to it while the last writer was used within REPORT_WRITER_KEEP_MS and its worker cache window, on the same
 * engine, model and effort, continues that writer (core/worker-core); a different choice starts a new one.
 */
export const REPORT_WRITER_GROUP = "report-writer";
export const REPORT_WRITER_KEEP_MS = 60 * 60_000;
/**
 * The Report writer setting's default (user decision 2026-12-16): Antigravity on Gemini 4 Neon Low. The user can pick any
 * engine, model and effort in Settings; a coordinator may name another model or effort of that engine for one handoff.
 */
export const DEFAULT_REPORT_WRITER = { engine: "agy", model: "gemini-4-neon-low", effort: null } as const;
export const TicketRequestId = z.uuid();
export interface TicketWorkerCapacity {
  limit: number | null;
  running: number;
  queuedTaskIds: string[];
}

export type TicketDeliveryStatus = "sending" | "sent" | "failed" | "uncertain";
