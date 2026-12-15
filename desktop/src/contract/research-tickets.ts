import { z } from "zod";

export const RESEARCH_TICKETS_VIEW = "botling.tickets.tab";
/** Where a project keeps its research tickets (each ticket's report.md and cards/), relative to the project folder. */
export const RESEARCH_TICKETS_FOLDER = ".bot/tickets";
/**
 * app_handoff's `group` that makes a worker the project's report writer: it runs on DEFAULT_REPORT_WRITER (whatever
 * engine the coordinator named; a model only when it is one of REPORT_WRITER_MODELS), and a handoff to it while the last writer was used within REPORT_WRITER_KEEP_MS, on the same
 * engine, model and effort, continues that writer (core/worker-core); a different choice starts a new one.
 */
export const REPORT_WRITER_GROUP = "report-writer";
export const REPORT_WRITER_KEEP_MS = 60 * 60_000;
/**
 * Models a coordinator may name on a report writer's handoff (Antigravity's Gemini 4 Neon variants, the effort in the id):
 * the user asks in chat for a better redo and the coordinator names `gemini-4-neon-high`. Any other model or engine it
 * names runs on DEFAULT_REPORT_WRITER's model.
 */
export const REPORT_WRITER_MODELS = ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh"] as const;
/**
 * What the report writer runs on (user decision 2026-12-15: no setting for it, always Antigravity; 2026-12-16: Gemini 4
 * Neon Low by default, a named REPORT_WRITER_MODELS variant for one handoff).
 */
export const DEFAULT_REPORT_WRITER = { engine: "agy", model: "gemini-4-neon-low", effort: null, models: REPORT_WRITER_MODELS } as const;
export const TicketRequestId = z.uuid();
export interface TicketWorkerCapacity {
  limit: number | null;
  running: number;
  queuedTaskIds: string[];
}

export type TicketDeliveryStatus = "sending" | "sent" | "failed" | "uncertain";
