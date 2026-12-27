import { existsSync, rmSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { join } from "node:path";
import { monitorEventLoopDelay, PerformanceObserver } from "node:perf_hooks";
import { setSlowPerfLog } from "../core/perf-slow";

/** Timings share the daemon log; only stalls produce records. */
export function observeLoopTiming(log: (line: string) => void, dataDir?: string): () => void {
  if (dataDir) profileStartOnce(dataDir, log);
  const unwatch = watchStartStalls(log);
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
  return () => { unwatch(); unsetSlow(); clearInterval(timer); gc.disconnect(); delay.disable(); };
}

const STALL_LOOK_MS = 100;
const STALL_MS = 400;
const STALL_WATCH_MS = 60_000;

/**
 * The first minute of a start: every gap of 400 ms or more in a 100 ms timer, with the CPU this process used in it. CPU
 * near the gap: the thread was computing; far below it: it waited (disk, a synchronous child process, not scheduled).
 */
export function watchStartStalls(log: (line: string) => void, watchMs = STALL_WATCH_MS): () => void {
  const began = performance.now();
  let last = began;
  let cpu = process.cpuUsage();
  let timer: NodeJS.Timeout;
  const look = (): void => {
    const now = performance.now();
    const gapMs = Math.round(now - last);
    if (gapMs >= STALL_MS) {
      const used = process.cpuUsage(cpu);
      log(`timing: start stall ${JSON.stringify({ atMs: Math.round(now - began), gapMs, cpuMs: Math.round((used.user + used.system) / 1000) })}`);
    }
    last = now;
    cpu = process.cpuUsage();
    if (now - began < watchMs) timer = setTimeout(look, STALL_LOOK_MS).unref();
  };
  timer = setTimeout(look, STALL_LOOK_MS).unref();
  return () => clearTimeout(timer);
}

const PROFILE_MS = 30_000;

/**
 * On request only: with `<data>/diagnostics/profile-next-start` there, this start's first 30 s are recorded as a CPU profile
 * beside it (function names and file paths, no data), and the request is removed. It says what a stall was spent in.
 */
export function profileStartOnce(dataDir: string, log: (line: string) => void, ms = PROFILE_MS): void {
  const folder = join(dataDir, "diagnostics");
  const wanted = join(folder, "profile-next-start");
  if (!existsSync(wanted)) return;
  try {
    rmSync(wanted);
    const session = new Session();
    session.connect();
    session.post("Profiler.enable");
    session.post("Profiler.start");
    log("timing: start profile: recording");
    setTimeout(() => {
      session.post("Profiler.stop", (error, result) => {
        try {
          if (error) throw error;
          const file = join(folder, `start-${new Date().toISOString().replace(/[:.]/g, "-")}.cpuprofile`);
          writeFileSync(file, JSON.stringify(result.profile), { mode: 0o600, flag: "wx" });
          log(`timing: start profile: ${file}`);
        } catch (failure) { log(`timing: start profile: ${(failure as Error).message}`); }
        session.disconnect();
      });
    }, ms).unref();
  } catch (error) { log(`timing: start profile: ${(error as Error).message}`); }
}
