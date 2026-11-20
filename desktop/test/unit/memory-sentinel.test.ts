// botlingd's memory sentinel: a compact memory line in the log, and when rss crosses the limit one report of the known
// queues, one heap snapshot (when there is room for it) and one restart request, never repeated on the next ticks.
// (2026-11-21: botlingd went from ~575 MB to ~12 GB in 100 s and macOS suspended it; nothing in the log said where.)
import { existsSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatProbes, readMemoryProbes, registerMemoryProbe } from "../../src/core/memory-probes";
import { MemorySentinel, memoryLimitBytes, type MemorySentinelOptions } from "../../src/server/memory-sentinel";
import { tempDir } from "../helpers";

const MB = 1024 * 1024;
const usage = (rss: number, extra: Partial<NodeJS.MemoryUsage> = {}): NodeJS.MemoryUsage =>
  ({ rss: rss * MB, heapTotal: 100 * MB, heapUsed: 80 * MB, external: 20 * MB, arrayBuffers: 10 * MB, ...extra });

function rig(over: Partial<MemorySentinelOptions> = {}) {
  const lines: string[] = [];
  const state = { rss: 500, extra: {} as Partial<NodeJS.MemoryUsage>, at: 1_000_000, free: 100 * 1024 * MB as number | null };
  const snapshots: string[] = [];
  const limits: Array<{ rss: number; snapshot: string | null }> = [];
  const dir = tempDir("sentinel");
  const sentinel = new MemorySentinel({
    limitBytes: 3000 * MB,
    snapshotDir: join(dir, "diagnostics"),
    log: (line) => lines.push(line),
    memoryUsage: () => usage(state.rss, state.extra),
    now: () => state.at,
    freeBytes: () => state.free,
    writeSnapshot: (file) => { snapshots.push(file); writeFileSync(file, "{}"); return file; },
    onLimit: (info) => limits.push({ rss: info.rss, snapshot: info.snapshot }),
    ...over,
  });
  const tick = (rss: number, advanceMs = 10_000, extra: Partial<NodeJS.MemoryUsage> = {}) => { state.rss = rss; state.extra = extra; state.at += advanceMs; sentinel.tick(); };
  return { sentinel, lines, snapshots, limits, state, tick, dir };
}

describe("the memory registry of known queues", () => {
  it("sums what each registered reader reports by name, and forgets one that unregistered", () => {
    const off1 = registerMemoryProbe("test.queue", () => 100);
    const off2 = registerMemoryProbe("test.queue", () => 50);
    const stats = readMemoryProbes().find((probe) => probe.name === "test.queue");
    expect(stats).toEqual({ name: "test.queue", count: 2, total: 150, max: 100 });
    off1();
    expect(readMemoryProbes().find((probe) => probe.name === "test.queue")).toEqual({ name: "test.queue", count: 1, total: 50, max: 50 });
    off2();
    expect(readMemoryProbes().find((probe) => probe.name === "test.queue")).toBeUndefined();
  });

  it("skips a reader that throws or answers something that is not a number", () => {
    const offs = [registerMemoryProbe("test.bad", () => { throw new Error("gone"); }), registerMemoryProbe("test.nan", () => Number.NaN), registerMemoryProbe("test.ok", () => 7)];
    const names = readMemoryProbes().map((probe) => probe.name);
    expect(names).toContain("test.ok");
    expect(names).not.toContain("test.bad");
    expect(names).not.toContain("test.nan");
    expect(formatProbes([{ name: "a", count: 2, total: 5, max: 4 }])).toBe("a=5 (x2, max 4)");
    for (const off of offs) off();
  });
});

describe("memoryLimitBytes", () => {
  it("defaults to 3 GB, takes BOTLING_MEMORY_LIMIT_MB, and 0 or off means log only", () => {
    expect(memoryLimitBytes({})).toBe(3072 * MB);
    expect(memoryLimitBytes({ BOTLING_MEMORY_LIMIT_MB: "1024" })).toBe(1024 * MB);
    expect(memoryLimitBytes({ BOTLING_MEMORY_LIMIT_MB: "0" })).toBe(0);
    expect(memoryLimitBytes({ BOTLING_MEMORY_LIMIT_MB: "off" })).toBe(0);
    expect(memoryLimitBytes({ BOTLING_MEMORY_LIMIT_MB: "lots" })).toBe(3072 * MB);
    expect(memoryLimitBytes({ BOTLING_MEMORY_LIMIT_MB: "-5" })).toBe(3072 * MB);
  });
});

describe("MemorySentinel", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("under the limit: logs a compact line the first time, then only every minute or after a notable move", () => {
    const t = rig();
    t.tick(500);
    expect(t.lines).toEqual(["memory: rss=500MB heapUsed=80MB heapTotal=100MB external=20MB arrayBuffers=10MB"]);
    t.tick(505); t.tick(510); t.tick(500);   // 30 s: quiet
    expect(t.lines).toHaveLength(1);
    t.tick(520, 30_000);                      // 60 s since the line: one more
    expect(t.lines).toHaveLength(2);
    t.tick(900);                               // +380 MB at once: logged at the next tick, not after a minute
    expect(t.lines).toHaveLength(3);
    expect(t.lines[2]).toContain("rss=900MB");
    expect(t.limits).toEqual([]);
    expect(t.snapshots).toEqual([]);
  });

  it("over the limit: one LIMIT line with the queue sizes, one snapshot, one restart request; nothing again on later ticks", () => {
    const off = registerMemoryProbe("test.sessionBuffer", () => 4096);
    try {
      const t = rig();
      t.tick(500);
      t.tick(3100);
      const limitLines = t.lines.filter((line) => line.includes("LIMIT"));
      expect(limitLines).toHaveLength(1);
      expect(limitLines[0]).toContain("rss=3100MB");
      expect(limitLines[0]).toContain("limit=3000MB");
      expect(limitLines[0]).toContain("test.sessionBuffer=4096 (x1, max 4096)");
      expect(t.snapshots).toHaveLength(1);
      expect(t.snapshots[0]).toMatch(/diagnostics[\\/]botlingd-.*\.heapsnapshot$/);
      expect(t.limits).toEqual([{ rss: 3100 * MB, snapshot: t.snapshots[0] }]);
      const before = t.lines.length;
      t.tick(3300); t.tick(6000); t.tick(12_000);
      expect(t.snapshots).toHaveLength(1);
      expect(t.limits).toHaveLength(1);
      expect(t.lines.filter((line) => line.includes("LIMIT"))).toHaveLength(1);
      expect(t.lines.length).toBe(before);   // not even the periodic line: it is restarting
    } finally { off(); }
  });

  it("a limit of 0 only logs: no snapshot, no restart", () => {
    const t = rig({ limitBytes: 0 });
    t.tick(20_000);
    expect(t.lines.some((line) => line.includes("LIMIT"))).toBe(false);
    expect(t.snapshots).toEqual([]);
    expect(t.limits).toEqual([]);
  });

  it("skips the snapshot, and says why, when the disk is nearly full or the free space is unknown; still restarts", () => {
    const low = rig();
    low.state.free = 500 * MB;
    low.tick(3100);
    expect(low.snapshots).toEqual([]);
    expect(low.lines.some((line) => /heap snapshot skipped: .*disk/.test(line))).toBe(true);
    expect(low.limits).toHaveLength(1);
    expect(low.limits[0]!.snapshot).toBeNull();
    const unknown = rig();
    unknown.state.free = null;
    unknown.tick(3100);
    expect(unknown.snapshots).toEqual([]);
    expect(unknown.limits).toHaveLength(1);
  });

  it("skips the snapshot of a heap too large to copy while memory is short, and still restarts", () => {
    const t = rig();
    t.tick(3100, 10_000, { heapUsed: 2500 * MB });
    expect(t.snapshots).toEqual([]);
    expect(t.lines.some((line) => /heap snapshot skipped: .*heap/.test(line))).toBe(true);
    expect(t.limits).toHaveLength(1);
  });

  it("a snapshot that fails is logged and does not stop the restart", () => {
    const t = rig({ writeSnapshot: () => { throw new Error("no room"); } });
    t.tick(3100);
    expect(t.lines.some((line) => line.includes("heap snapshot failed: no room"))).toBe(true);
    expect(t.limits).toEqual([{ rss: 3100 * MB, snapshot: null }]);
  });

  it("keeps at most two snapshots: older ones go before a new one is written", () => {
    const t = rig();
    const folder = join(t.dir, "diagnostics");
    t.tick(3100);               // creates the folder
    utimesSync(t.snapshots[0]!, 2000, 2000);   // older than an hour by the next rig's clock (9 000 s)
    const old = ["botlingd-a.heapsnapshot", "botlingd-b.heapsnapshot", "botlingd-c.heapsnapshot"];
    old.forEach((name, i) => { writeFileSync(join(folder, name), "x"); utimesSync(join(folder, name), 1000 + i, 1000 + i); });
    writeFileSync(join(folder, "notes.txt"), "keep");
    const next = rig({ snapshotDir: folder, now: () => 9_000_000 });
    next.tick(3100);
    const left = readdirSync(folder).filter((name) => name.endsWith(".heapsnapshot"));
    expect(left).toHaveLength(2);
    // The newest of the earlier ones (the first rig's own snapshot) stays; the three old ones are gone.
    expect(left).toContain(basename(t.snapshots[0]!));
    for (const name of old) expect(left).not.toContain(name);
    expect(existsSync(join(folder, "notes.txt"))).toBe(true);
  });

  it("writes no second snapshot within an hour of the last one (a restart loop), and still restarts", () => {
    const t = rig();
    const folder = join(t.dir, "diagnostics");
    t.tick(3100);
    expect(t.snapshots).toHaveLength(1);
    utimesSync(t.snapshots[0]!, 1_000, 1_000);
    // The next process, 50 minutes later by its clock: no snapshot, the restart still asked for.
    const soon = rig({ snapshotDir: folder, now: () => 1_000_000 + 50 * 60_000 });
    soon.tick(3100);
    expect(soon.snapshots).toEqual([]);
    expect(soon.lines.some((line) => /heap snapshot skipped: .*less than an hour ago/.test(line))).toBe(true);
    expect(soon.limits).toEqual([{ rss: 3100 * MB, snapshot: null }]);
    // 61 minutes after it: one again.
    const later = rig({ snapshotDir: folder, now: () => 1_000_000 + 61 * 60_000 });
    later.tick(3100);
    expect(later.snapshots).toHaveLength(1);
  });

  it("a probe that throws does not stop the report or the restart", () => {
    const off = registerMemoryProbe("test.boom", () => { throw new Error("x"); });
    try {
      const t = rig({ probes: () => { throw new Error("all probes broke"); } });
      t.tick(3100);
      expect(t.lines.filter((line) => line.includes("LIMIT"))).toHaveLength(1);
      expect(t.limits).toHaveLength(1);
    } finally { off(); }
  });

  it("start() ticks every 10 s on its own timer and stop() ends it", () => {
    vi.useFakeTimers();
    const ticks: number[] = [];
    const t = rig({ memoryUsage: () => { ticks.push(1); return usage(500); } });
    t.sentinel.start();
    vi.advanceTimersByTime(35_000);
    expect(ticks.length).toBe(3);
    t.sentinel.stop();
    vi.advanceTimersByTime(60_000);
    expect(ticks.length).toBe(3);
  });
});
