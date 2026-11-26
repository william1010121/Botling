import type { WorkerSteerReceipt } from "../../worker-core/adapter";

export interface ClaudeWorkerSteer {
  signal: AbortSignal;
  current(): boolean;
  attempt(): void;
  queued(): boolean;
}

export interface PendingWorkerSteer {
  current(): boolean;
  attempt(): void;
  queued(queryCurrent: () => boolean): void;
  finish(onlyUnoffered?: boolean): void;
}

/** Tracks what the host may confirm about an offer. The Kit runner owns the prompt and its queue. */
export function trackClaudeWorkerSteer(commandId: string, request: ClaudeWorkerSteer, steers: Set<PendingWorkerSteer>) {
  let resolve!: (receipt: WorkerSteerReceipt) => void;
  const promise = new Promise<WorkerSteerReceipt>(settle => { resolve = settle; });
  let attempted = false;
  const authorityCurrent = () => !request.signal.aborted && request.current();
  const cancel = () => pending.finish();
  const take = () => {
    if (!steers.delete(pending)) return false;
    request.signal.removeEventListener("abort", cancel);
    return true;
  };
  const pending: PendingWorkerSteer = {
    current: () => steers.has(pending) && authorityCurrent(),
    attempt: () => { attempted = true; request.attempt(); },
    queued: queryCurrent => {
      if (!attempted || !authorityCurrent() || !queryCurrent()) return cancel();
      // The prompt can already be queued. Losing authority withholds the receipt without recalling or replaying it.
      if (!take()) return;
      const current = () => authorityCurrent() && queryCurrent();
      let projected = false;
      try {
        projected = request.queued();
      } finally {
        resolve(projected ? { commandId, status: "queued", current } : { commandId, status: "attempted" });
      }
    },
    finish: onlyUnoffered => {
      if ((!attempted || !onlyUnoffered) && take()) resolve({ commandId, status: attempted ? "attempted" : "unoffered" });
    },
  };
  steers.add(pending);
  if (request.signal.aborted) cancel();
  else request.signal.addEventListener("abort", cancel, { once: true });
  return { pending, promise };
}
