// A registry of the sizes of the queues and buffers that could grow without a bound, for botlingd's memory sentinel
// (server/memory-sentinel.ts): the sentinel reads them only when the process crosses its memory limit, so a reader
// must be cheap (a `.length`, a `bufferedAmount`) and must never allocate. A component registers one while the thing
// it measures exists and calls the returned function when it is gone. Names say what is counted and in which unit
// (`ws.bufferedBytes`); readers of the same name are added together.

const probes = new Map<symbol, { name: string; read: () => number }>();

/** Registers a reader of one queue size; the returned function takes it away again. */
export function registerMemoryProbe(name: string, read: () => number): () => void {
  const key = Symbol(name);
  probes.set(key, { name, read });
  return () => { probes.delete(key); };
}

export interface MemoryProbeStat { name: string; count: number; total: number; max: number }

/** The sizes now, summed by name. A reader that throws or does not answer a finite number is left out. */
export function readMemoryProbes(): MemoryProbeStat[] {
  const byName = new Map<string, MemoryProbeStat>();
  for (const { name, read } of probes.values()) {
    let value: number;
    try { value = read(); } catch { continue; }
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const stat = byName.get(name) ?? { name, count: 0, total: 0, max: 0 };
    stat.count++;
    stat.total += value;
    stat.max = Math.max(stat.max, value);
    byName.set(name, stat);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** `name=total (xN, max M)` for each, one line. */
export function formatProbes(stats: MemoryProbeStat[]): string {
  return stats.map((stat) => `${stat.name}=${Math.round(stat.total)} (x${stat.count}, max ${Math.round(stat.max)})`).join("; ");
}
