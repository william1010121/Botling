// botlingd's memory sentinel. On 2026-11-21 botlingd went from ~575 MB to ~12 GB in about 100 s and macOS suspended it for
// swap, and nothing in botlingd.log said where the memory went. Every 10 s the sentinel reads process.memoryUsage():
//   - a compact `memory:` line goes to the log the first time, then once a minute, or sooner when rss moved by 256 MB;
//   - when rss crosses the limit (3 GB; BOTLING_MEMORY_LIMIT_MB changes it, 0 or `off` only logs) it acts once: one
//     `LIMIT` line with the sizes of the known queues (core/memory-probes.ts), one heap snapshot when the disk and the heap
//     allow it (kept in <data>/diagnostics, at most two, at most one an hour), and one request to restart gracefully, before the kernel
//     decides for us. It never acts a second time: after the request the process is on its way out.
// A heap snapshot holds what the heap held, so the folder is private (0700) like the data folder, and the file never
// leaves the machine.
import { mkdirSync, readdirSync, rmSync, statSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { writeHeapSnapshot } from "node:v8";
import { formatProbes, readMemoryProbes, type MemoryProbeStat } from "../core/memory-probes";

const MB = 1024 * 1024;
export const MEMORY_LIMIT_DEFAULT_MB = 3072;
/** botlingd's exit code after a memory-limit stop: not 0, so a service manager that restarts only a failed exit starts it again. */
export const MEMORY_LIMIT_EXIT_CODE = 76;
/** A graceful stop that has not finished this long after the request is cut off (the kernel would do worse). */
export const MEMORY_STOP_DEADLINE_MS = 120_000;
export const MEMORY_TICK_MS = 10_000;
const LOG_EVERY_MS = 60_000;
const LOG_ON_CHANGE_BYTES = 256 * MB;
/** A snapshot copies the heap while memory is already short: a heap larger than this is not worth the risk. */
const SNAPSHOT_MAX_HEAP_BYTES = 1024 * MB;
/** Room a snapshot needs on the disk: this plus twice the heap in use. */
const SNAPSHOT_DISK_MARGIN_BYTES = 1024 * MB;
const KEEP_SNAPSHOTS = 2;
/**
 * A snapshot younger than this means none is written now: a cause that comes back after each restart (a restart loop)
 * would otherwise write up to a heap's worth to the disk every few minutes.
 */
const SNAPSHOT_MIN_GAP_MS = 60 * 60_000;
const SNAPSHOT_SUFFIX = ".heapsnapshot";

/** The limit in bytes: BOTLING_MEMORY_LIMIT_MB (0 or `off`: never act, only log); a missing or invalid value is the default. */
export function memoryLimitBytes(env: Record<string, string | undefined>): number {
  const text = env.BOTLING_MEMORY_LIMIT_MB?.trim().toLowerCase();
  if (text === "off") return 0;
  const value = text ? Number(text) : Number.NaN;
  if (!Number.isFinite(value) || value < 0) return MEMORY_LIMIT_DEFAULT_MB * MB;
  return Math.floor(value * MB);
}

export interface MemoryLimitInfo {
  rss: number;
  /** The heap snapshot's file, or null (skipped or failed; the log says why). */
  snapshot: string | null;
}

export interface MemorySentinelOptions {
  /** rss at which it acts; 0 = never (the memory line is still logged). */
  limitBytes: number;
  snapshotDir: string;
  log: (line: string) => void;
  /** Asked once, when rss crossed the limit: restart gracefully. */
  onLimit: (info: MemoryLimitInfo) => void;
  intervalMs?: number;
  memoryUsage?: () => NodeJS.MemoryUsage;
  now?: () => number;
  /** Bytes free on the disk of `dir`, or null when unknown (then no snapshot). */
  freeBytes?: (dir: string) => number | null;
  /** Writes a heap snapshot to `file`. */
  writeSnapshot?: (file: string) => unknown;
  /** The known queues' sizes (default: core/memory-probes.ts). */
  probes?: () => MemoryProbeStat[];
}

const mb = (bytes: number) => `${Math.round(bytes / MB)}MB`;

function freeOnDisk(dir: string): number | null {
  try { const info = statfsSync(dir); return info.bavail * info.bsize; } catch { return null; }
}

export class MemorySentinel {
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastLogAt = Number.NEGATIVE_INFINITY;
  private lastLogRss = 0;
  private fired = false;

  constructor(private readonly options: MemorySentinelOptions) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.options.intervalMs ?? MEMORY_TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look (the timer calls it; tests call it directly). Never throws. */
  tick(): void {
    if (this.fired) return;
    try {
      const usage = (this.options.memoryUsage ?? process.memoryUsage)();
      const now = (this.options.now ?? Date.now)();
      const { limitBytes } = this.options;
      if (limitBytes > 0 && usage.rss >= limitBytes) { this.fired = true; this.overLimit(usage); return; }
      if (now - this.lastLogAt >= LOG_EVERY_MS || Math.abs(usage.rss - this.lastLogRss) >= LOG_ON_CHANGE_BYTES) {
        this.lastLogAt = now;
        this.lastLogRss = usage.rss;
        this.options.log(`memory: ${this.sizes(usage)}`);
      }
    } catch { /* the sentinel never stops the server */ }
  }

  private sizes(usage: NodeJS.MemoryUsage): string {
    return `rss=${mb(usage.rss)} heapUsed=${mb(usage.heapUsed)} heapTotal=${mb(usage.heapTotal)} external=${mb(usage.external)} arrayBuffers=${mb(usage.arrayBuffers)}`;
  }

  private overLimit(usage: NodeJS.MemoryUsage): void {
    const { log } = this.options;
    let queues: string;
    try { queues = formatProbes((this.options.probes ?? readMemoryProbes)()) || "none registered"; } catch { queues = "unreadable"; }
    log(`memory: LIMIT rss=${mb(usage.rss)} limit=${mb(this.options.limitBytes)} ${this.sizes(usage).replace(/^rss=\S+ /, "")}; queues: ${queues}`);
    const snapshot = this.snapshot(usage);
    log("memory: restarting to stay under the limit");
    try { this.options.onLimit({ rss: usage.rss, snapshot }); } catch (error) { log(`memory: restart request failed: ${String((error as Error)?.message ?? error)}`); }
  }

  /** The heap snapshot's file, or null. Its failure never stops the restart. */
  private snapshot(usage: NodeJS.MemoryUsage): string | null {
    const { log, snapshotDir } = this.options;
    if (usage.heapUsed > SNAPSHOT_MAX_HEAP_BYTES) { log(`memory: heap snapshot skipped: heapUsed ${mb(usage.heapUsed)} is too large to copy while memory is short`); return null; }
    try {
      mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
      const now = (this.options.now ?? Date.now)();
      const newest = listSnapshots(snapshotDir)[0];
      if (newest && now - newest.at < SNAPSHOT_MIN_GAP_MS) {
        log(`memory: heap snapshot skipped: ${newest.name} was written less than an hour ago (a restart loop writes at most one an hour)`);
        return null;
      }
      const free = (this.options.freeBytes ?? freeOnDisk)(snapshotDir);
      const need = SNAPSHOT_DISK_MARGIN_BYTES + 2 * usage.heapUsed;
      if (free === null || free < need) {
        log(`memory: heap snapshot skipped: ${free === null ? "the free space on the disk is unknown" : `only ${mb(free)} free on the disk, ${mb(need)} needed`}`);
        return null;
      }
      pruneSnapshots(snapshotDir, KEEP_SNAPSHOTS - 1);
      const file = join(snapshotDir, `botlingd-${new Date(now).toISOString().replace(/[:.]/g, "-")}${SNAPSHOT_SUFFIX}`);
      (this.options.writeSnapshot ?? writeHeapSnapshot)(file);
      log(`memory: heap snapshot written: ${file}`);
      return file;
    } catch (error) {
      log(`memory: heap snapshot failed: ${String((error as Error)?.message ?? error)}`);
      return null;
    }
  }
}

/** The snapshots in `dir`, newest first (a name that does not end in .heapsnapshot is not one). */
function listSnapshots(dir: string): Array<{ name: string; at: number }> {
  return readdirSync(dir).filter((name) => name.endsWith(SNAPSHOT_SUFFIX)).flatMap((name) => {
    try { return [{ name, at: statSync(join(dir, name)).mtimeMs }]; } catch { return []; }
  }).sort((a, b) => b.at - a.at);
}

/** Removes snapshots beyond the newest `keep` (a name that does not end in .heapsnapshot is never touched). */
function pruneSnapshots(dir: string, keep: number): void {
  for (const old of listSnapshots(dir).slice(keep)) rmSync(join(dir, old.name), { force: true });
}
