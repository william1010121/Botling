/** One model call (an attempt: a retry is a call of its own), its tokens as Botling counts them. */
export interface AgyCall {
  /** ms since 1970; null when the row carries no time. */
  at: number | null;
  model: string;
  /** Input tokens not read from the cache. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Thinking tokens, part of `output`. */
  reasoning: number;
  /** A retry of the call before it (the same generation tried again). */
  retry: boolean;
  /** Stable for the call across reads (agy's own id when it has one). */
  key: string;
}

export interface AgyUsage {
  sessionId: string;
  calls: AgyCall[];
  total: { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number };
  retries: number;
  /** The models the calls used, in the order first seen. */
  models: string[];
  /** The model's full context window from agy's ACP `usage_update` (`workspace.agyUsage` only); null: none reported yet. */
  window?: number | null;
}

/** An agy worker an agy head started (`workspace.agyWorkers`). */
export interface AgyWorker {
  /** Its registry id (`ag-…`). */
  id: string;
  /** Its worker id: the folder its agy home is (`workers/<nativeId>`), what `agyWorkerUsage` takes. */
  nativeId: string;
  /** Its agy conversation (the registry's, else the one its folder holds); null: none started yet. */
  sessionId: string | null;
  name: string;
  state: "running" | "idle" | "reportPending" | "completed" | "failed" | "stopped" | "interrupted" | "lost";
  model: string | null;
  createdAt: number;
  endedAt: number | null;
}
