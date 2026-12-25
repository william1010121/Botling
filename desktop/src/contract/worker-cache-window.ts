// The worker cache window (settings.json `workerCacheWindow`, user decision 2026-12-20): per model, how long an idle
// app-managed worker may wait for a follow-up before its engine's prompt cache is likely cold. Past it the coordinator's
// app_send_message is refused (a fresh worker with a full brief costs less than re-reading the whole cold context), and
// a Claude worker's kept-alive process ends then instead of after CLAUDE_WORKER_KEEP_ALIVE_MS.
//
// Keys are "<engine>/<model id>" with the model id as the worker runs it (the id Botling passes to `claude`, `codex` or
// `agy`, e.g. "agy/gemini-helium-high", "claude/opus"). A key whose model id ends in an effort suffix also matches its
// family without it ("agy/gemini-helium" covers gemini-helium-high and gemini-helium-xhigh). Values are whole seconds,
// or "none" for no limit (it overrides a measured default). A model with no entry and no default has no limit.
import { z } from "zod";

export type CacheEngine = "claude" | "codex" | "agy";

/** Whole seconds: at least 10 s, at most 24 h. */
export const WORKER_CACHE_WINDOW_MIN_SECONDS = 10;
export const WORKER_CACHE_WINDOW_MAX_SECONDS = 86_400;
/** At most this many saved entries (a hand-edited file with more keeps the first ones). */
export const WORKER_CACHE_WINDOW_MAX_ENTRIES = 200;

const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
/** "<engine>/<model id>": the model id as contract/model-discovery's ModelId, without a slash; never a reserved object key. */
export const WorkerCacheKey = z.string().max(220)
  .regex(/^(claude|codex|agy)\/[A-Za-z0-9_.:\[\]-]{1,200}$/)
  .refine(key => !RESERVED.has(key.slice(key.indexOf("/") + 1)), "reserved model id");
export type WorkerCacheKey = z.infer<typeof WorkerCacheKey>;
export const WorkerCacheSeconds = z.number().int().min(WORKER_CACHE_WINDOW_MIN_SECONDS).max(WORKER_CACHE_WINDOW_MAX_SECONDS);
/** One model's saved choice: whole seconds, or "none" (no limit). */
export const WorkerCacheValue = z.union([WorkerCacheSeconds, z.literal("none")]);
export type WorkerCacheValue = z.infer<typeof WorkerCacheValue>;
/** The user's saved choices (settings.json `workerCacheWindow`); a model left out has its default. */
export const WorkerCacheWindow = z.record(WorkerCacheKey, WorkerCacheValue)
  .refine(value => Object.keys(value).length <= WORKER_CACHE_WINDOW_MAX_ENTRIES, "too many entries");
export type WorkerCacheWindow = z.infer<typeof WorkerCacheWindow>;

/**
 * Measured defaults (Math's cache_ttl_2026-12-20 audit of Antigravity's own logs: hit rate by idle gap, same model).
 * Only the Gemini families whose cliff was measured; each sits a margin under the cliff. Claude (its 1-hour cache and
 * the 50-minute process keep-alive) and Codex (no data) have none, so they have no limit unless the user sets one.
 * Gemini 4 Neon is left out: its long-lived builds (internal 1532/1534, ~60 min) and the old neon-high path (~5 min)
 * share the ids Botling sees (gemini-4-neon-low/-high), so no one window is right for both.
 */
export const WORKER_CACHE_WINDOW_DEFAULTS: Readonly<Record<string, number>> = Object.freeze({
  // Gemini 4 Helium: cliff at ~120 s (96% hit under 2 min, 54% at 2–3 min, 0% from 10 min).
  "agy/gemini-helium": 90,
  // Gemini 4 Hydrogen: ~2.5–3 min (88% at 2–3 min, 65% at 3–5 min).
  "agy/gemini-4-hydrogen": 120,
  // Gemini 3.8 Flash: ~3 min (94% at 2–3 min, 42% at 3–5 min).
  "agy/gemini-3.8-flash": 120,
  // Gemini 4 Argon: ~4–5 min (89% at 3–5 min, 28% at 5–7 min).
  "agy/gemini-4-argon": 180,
});

const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;

/** The keys `model` on `engine` is looked up under, the most specific first: its own id, then its family without an effort suffix. */
export function workerCacheKeys(engine: CacheEngine, model: string): string[] {
  const id = model.trim();
  if (!id) return [];
  const family = id.replace(EFFORT_SUFFIX, "");
  return family !== id && family ? [`${engine}/${id}`, `${engine}/${family}`] : [`${engine}/${id}`];
}

/** A saved map read tolerantly: a bad key or value is dropped, the rest kept (a hand-edited or newer file still loads). */
export function readWorkerCacheWindow(value: unknown): WorkerCacheWindow {
  const out: WorkerCacheWindow = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  let n = 0;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (n >= WORKER_CACHE_WINDOW_MAX_ENTRIES) break;
    if (!WorkerCacheKey.safeParse(key).success || !WorkerCacheValue.safeParse(entry).success) continue;
    Object.defineProperty(out, key, { value: entry, enumerable: true, writable: true, configurable: true });
    n++;
  }
  return out;
}

/**
 * How long, in milliseconds, an idle worker on `engine` / `model` keeps a warm prompt cache: the user's choice for its id,
 * else for its family, else the measured default for its id or family. Null: no limit (no model, "none", or nothing known).
 */
export function workerCacheWindowMs(config: Readonly<Record<string, unknown>> | null | undefined, engine: CacheEngine, model: string | null | undefined): number | null {
  if (!model) return null;
  const keys = workerCacheKeys(engine, model);
  for (const key of keys) {
    if (!config || !Object.hasOwn(config, key)) continue;
    const saved = WorkerCacheValue.safeParse(config[key]);
    if (!saved.success) continue;
    return saved.data === "none" ? null : saved.data * 1_000;
  }
  for (const key of keys) if (Object.hasOwn(WORKER_CACHE_WINDOW_DEFAULTS, key)) return WORKER_CACHE_WINDOW_DEFAULTS[key]! * 1_000;
  return null;
}

/** Whether the user saved "none" for the model: their choice of no limit, which `workerCacheWindowMs` answers like "nothing set". */
export function workerCacheUnlimited(config: Readonly<Record<string, unknown>> | null | undefined, engine: CacheEngine, model: string | null | undefined): boolean {
  for (const key of workerCacheKeys(engine, model ?? "")) {
    const saved = config && Object.hasOwn(config, key) ? WorkerCacheValue.safeParse(config[key]) : null;
    if (saved?.success) return saved.data === "none";
  }
  return false;
}

/** The measured default for a model (seconds), or null when it has none (no limit by default). */
export function workerCacheDefaultSeconds(engine: CacheEngine, model: string): number | null {
  for (const key of workerCacheKeys(engine, model)) if (Object.hasOwn(WORKER_CACHE_WINDOW_DEFAULTS, key)) return WORKER_CACHE_WINDOW_DEFAULTS[key]!;
  return null;
}

/** The refusal app_send_message gives for an idle worker past its window: names the gap, the model and what to do instead. */
export function coldCacheRefusal(elapsedMs: number, windowMs: number, engine: CacheEngine, model: string): string {
  const secs = (ms: number) => `${Math.round(ms / 1_000)}s`;
  return `This worker has been idle ${secs(elapsedMs)}, past the ${secs(windowMs)} cache window for ${engine}/${model}: its prompt cache is likely cold, `
    + "so resuming would re-read its whole context at full price. Nothing was sent. Hand off a fresh worker with a complete brief via app_handoff instead "
    + "(include what this worker reported). The window is set per model in Settings → Models & workers.";
}
