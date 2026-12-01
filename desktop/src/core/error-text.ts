const MAX_IGNORED_REASONS = 128;
const OVERFLOW_REASON = "__overflow__";
const counts = new Map<string, number>([[OVERFLOW_REASON, 0]]);

/** Format a caught value, even if message access or string conversion throws. */
export function errorText(error: unknown): string {
  try {
    const candidate = error as Error | null | undefined;
    return String(candidate?.message ?? error);
  } catch {
    return "Unknown error";
  }
}

/** Count an ignored error by reason only. `__overflow__` is reserved. */
export function ignore(reason: string, _error: unknown): void {
  const key = counts.has(reason) || counts.size <= MAX_IGNORED_REASONS ? reason : OVERFLOW_REASON;
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/** Return a snapshot, so callers cannot mutate the live counters. */
export function ignoredCounts(): ReadonlyMap<string, number> {
  return new Map(counts);
}
