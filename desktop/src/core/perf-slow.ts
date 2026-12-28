// One log line for a single main-thread job that took more than 50 ms (export, store saves, snapshot assembly, tap
// flush), in the `perf … {json}` shape of server/loop-timing.ts, which sets the log. Numbers, file names and ids only:
// never chat content. Costs two clock reads when nothing is slow.
// "export" is not one job: its `durationMs` includes the turns it gave to other work, so for stalls read `longestMs`
// (the longest stretch that held the loop). A line without it is from `close`, which writes in one piece.
import { ignore } from "./error-text";

export const SLOW_PERF_MS = 50;

export type SlowPerfWhat =
  | "export" | "agents.json" | "subagents.json" | "worker-ledger.json" | "snapshot" | "snap" | "tap-flush";

let sink: ((line: string) => void) | null = null;

/** Where the lines go (unset: none are written). Returns the undo. */
export function setSlowPerfLog(log: (line: string) => void): () => void {
  sink = log;
  return () => { if (sink === log) sink = null; };
}

/** `began`: `performance.now()` before the job. */
export function slowPerf(what: SlowPerfWhat, began: number, detail?: Record<string, string | number>): void {
  const durationMs = performance.now() - began;
  if (durationMs <= SLOW_PERF_MS || !sink) return;
  try {
    sink(`perf slow ${JSON.stringify({ what, durationMs: Math.round(durationMs), ...detail, atMs: performance.timeOrigin + began })}`);
  } catch (error) { ignore("perf-slow: a measurement never fails the job it measured", error); }
}
