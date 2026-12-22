// The worker cache window check for app_send_message (settings.json `workerCacheWindow`, contract/worker-cache-window.ts).
import type { Engine } from "../heads";
import type { WorkerLedgerRecord } from "./ledger";
import { coldCacheRefusal } from "../../contract/worker-cache-window";

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** Where the model a worker ran on comes from: its handoff's receipt, a resolver for an adapter's short name, the engine's worker default now. */
export interface RanModelSources { receipt(): unknown; resolve(model: string | null): string | null; fallback(): string | null | undefined }

/** The model worker `r` ran on, as its engine names it: its handoff's receipt, else its pick or handoff model, else the engine's worker default now. */
export function ranModel(r: Readonly<WorkerLedgerRecord>, from: RanModelSources): string | null {
  const pick = r.engineData.pick as { model?: unknown } | undefined;
  return text(from.receipt()) ?? text(pick?.model) ?? from.resolve(text(r.engineData.model)) ?? from.fallback() ?? null;
}

/**
 * A worker that ended its last run longer ago than its model's cache window is not resumed: its prompt cache is likely
 * cold, so the coordinator is told to hand off a fresh worker with a full brief instead (nothing is sent, no worker is
 * started in its place). A worker at work, one with no window (`windowMs` absent or null), or one with no known model is not refused.
 */
export function refuseColdCache(r: Readonly<WorkerLedgerRecord>, now: number, windowMs: ((engine: Engine, model: string) => number | null) | undefined, from: RanModelSources): void {
  if (!windowMs || r.status === "running" || r.endedAt === null || r.adapter === "component-editor") return;
  const model = ranModel(r, from);
  const limit = model ? windowMs(r.engine, model) : null;
  if (model && limit !== null && limit > 0 && now - r.endedAt > limit) throw new Error(coldCacheRefusal(now - r.endedAt, limit, r.engine, model));
}
