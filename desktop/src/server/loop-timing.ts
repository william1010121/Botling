import { monitorEventLoopDelay, PerformanceObserver } from "node:perf_hooks";
import { setSlowPerfLog } from "../core/perf-slow";

/** Timings share the daemon log; only stalls produce records. */
export function observeLoopTiming(log: (line: string) => void): () => void {
  const unsetSlow = setSlowPerfLog(log);
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  const gc = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.duration < 50) continue;
      const detail = "detail" in entry ? entry.detail : null;
      const kind = detail && typeof detail === "object" && "kind" in detail && typeof detail.kind === "number" ? detail.kind : null;
      log(`perf gc ${JSON.stringify({
        kind, durationMs: Math.round(entry.duration),
        heapUsed: process.memoryUsage().heapUsed, atMs: performance.timeOrigin + entry.startTime,
      })}`);
    }
  });
  gc.observe({ entryTypes: ["gc"] });
  let sinceMs = performance.timeOrigin + performance.now();
  const timer = setInterval(() => {
    const atMs = performance.timeOrigin + performance.now();
    if (delay.max >= 50_000_000) log(`perf eventLoopLag ${JSON.stringify({
      sinceMs, atMs, maxMs: Math.round(delay.max / 1e6), heapUsed: process.memoryUsage().heapUsed,
    })}`);
    sinceMs = atMs;
    delay.reset();
  }, 1_000).unref();
  return () => { unsetSlow(); clearInterval(timer); gc.disconnect(); delay.disable(); };
}
