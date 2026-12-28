// The words of a run an explicit restart cut: what its worker is told when it goes on, and what its owner is told when it cannot.
import { NOTE_RESTART, NOTE_RESTART_LAST_TOOL } from "../prompt-arch/notes";
import { INTERRUPTED_REPORT } from "./classify";
import { MAX_WORDS } from "./core-types";
import type { WorkerLedgerRecord } from "./ledger";
import { REPORT_LIMIT } from "./report";

/** What the interrupted report holds besides the app's own line (background commands that ended or never did, a wait's result). */
function besidesInterrupted(text: string | null): string {
  const lead = INTERRUPTED_REPORT.restart;
  return (text ?? "").replace(`\n\nIts last report:\n${lead}`, "").replace(lead, "").trim();
}

/** The words the same run goes on with, in its own conversation: nothing is replayed, and it checks its last call itself. */
export function resumeWords(r: Pick<WorkerLedgerRecord, "instructions" | "report">): string {
  const note = [NOTE_RESTART, NOTE_RESTART_LAST_TOOL, besidesInterrupted(r.report.text)].filter(Boolean).join("\n\n");
  const task = `\nOriginal assignment (scope remains unchanged):\n${r.instructions}`;
  // The largest legal assignment leaves no room for the notes; its conversation has it.
  return note.length + task.length <= MAX_WORDS ? note + task : note.slice(0, MAX_WORDS);
}

/** The report of a run that could not go on. `cut`: the interrupted report it had, whose other words nobody has read. */
export function unresumedReport(reason: string, cut: string | null): string {
  const why = reason.trim().replace(/[.\s]+$/, "");
  const lead = `Interrupted when the app restarted, and the app could not resume it: ${why}. Nothing was replayed. `
    + `What it had already done may be in place: check that before you give the rest to a worker.`;
  return [lead, besidesInterrupted(cut)].filter(Boolean).join("\n\n").slice(0, REPORT_LIMIT);
}
