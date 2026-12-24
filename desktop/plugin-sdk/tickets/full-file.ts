// `.bot/tickets/T-xx/full.json`: the last full report asked for on a ticket and when it was written. Apart from
// full-report.ts so store.ts (`attachReport`) can mark it written without importing what imports it.
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../storage";
import { readFile } from "./files";

const FULL_NAME = "full.json";
const fullSchema = z.object({
  version: z.literal(1),
  requestedAt: z.string(),
  writtenAt: z.string().optional(),
  /** This request replaces a full report, which stays the ticket's until another is written. */
  previousFull: z.boolean().optional(),
  /** The tickets written up together; the report is on the first. */
  tickets: z.array(z.string()).default([]),
  /** The user took the progress line away (the writer is not stopped). */
  dismissed: z.boolean().optional(),
  /** How the request to the coordinator went, when the tab sent it. */
  delivery: z.enum(["sent", "failed", "uncertain"]).optional(),
});
export type FullReport = z.infer<typeof fullSchema>;

/** The ticket folder's full.json, or null when there is none or it cannot be read. */
export function readFull(dir: string): FullReport | null {
  try {
    const raw = readFile(join(dir, FULL_NAME), 64 * 1024, () => {});
    return raw === null ? null : fullSchema.parse(JSON.parse(raw));
  } catch { return null; }
}

export const writeFull = (dir: string, full: FullReport) => writeFileAtomic(join(dir, FULL_NAME), JSON.stringify(fullSchema.parse(full), null, 2) + "\n");

/** A report was attached: a full report still waiting for it is written; one that failed to go or was dismissed is not. */
export function markWritten(dir: string, at: string) {
  const full = readFull(dir);
  if (full && !full.writtenAt && !full.dismissed && full.delivery !== "failed") writeFull(dir, { ...full, writtenAt: at });
}
