// botlingd wires the memory sentinel (server/memory-sentinel.ts): over the limit it logs once, writes no snapshot when
// the disk is short, and asks the caller to stop once (main.ts turns that into a graceful stop with exit code 76).
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Botlingd } from "../../src/server/botlingd";
import { MEMORY_LIMIT_EXIT_CODE } from "../../src/server/memory-sentinel";
import { BotlingdProcess, botlingdEnv, testRoot } from "../botlingd-harness";
import { desktop, until } from "../helpers";

describe("botlingd's memory limit", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function started(memory: unknown, onMemoryLimit: () => void, env: Record<string, string> = {}) {
    const root = testRoot("memory-limit");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const lines: string[] = [];
    const daemon = await Botlingd.start({ env: botlingdEnv(dataDir, env), outDir: join(desktop, "out"), log: (line) => lines.push(line), memory: memory as never, onMemoryLimit });
    cleanups.push(() => daemon.stop());
    return { daemon, lines };
  }

  /** Waits for `count` more looks of the daemon's sentinel (the interval fires them), counted by wrapping its `tick`. */
  async function laterTicks(daemon: Botlingd, count = 3) {
    const sentinel = (daemon as unknown as { sentinel: { tick: () => void } }).sentinel;
    const original = sentinel.tick.bind(sentinel);
    let seen = 0;
    sentinel.tick = () => { seen++; original(); };
    await until(() => seen >= count, { what: `${count} more memory looks` });
  }

  it("over the limit: one LIMIT line, one stop request, no second one on later ticks", async () => {
    let asked = 0;
    const { daemon, lines } = await started({ limitBytes: 1, intervalMs: 20, freeBytes: () => null }, () => { asked++; });
    await until(() => asked > 0, { what: "the stop request" });
    await laterTicks(daemon);
    expect(asked).toBe(1);
    expect(lines.filter((line) => line.startsWith("memory: LIMIT"))).toHaveLength(1);
    expect(lines.some((line) => line.startsWith("memory: heap snapshot skipped"))).toBe(true);
  }, 60_000);

  it("under the limit it only logs, and `memory: false` and BOTLING_MEMORY_LIMIT_MB=0 start nothing that acts", async () => {
    let asked = 0;
    const a = await started({ limitBytes: 2 ** 40, intervalMs: 20 }, () => { asked++; });
    await until(() => a.lines.some((line) => line.startsWith("memory: rss=")), { what: "the memory line" });
    const b = await started(false, () => { asked++; });
    const c = await started({ intervalMs: 20 }, () => { asked++; }, { BOTLING_MEMORY_LIMIT_MB: "0" });
    await until(() => c.lines.some((line) => line.startsWith("memory: rss=")), { what: "the memory line with the limit off" });
    await Promise.all([laterTicks(a.daemon), laterTicks(c.daemon)]);
    expect(asked).toBe(0);
    expect(b.lines.some((line) => line.startsWith("memory:"))).toBe(false);
    // `memory: false` starts no sentinel at all (not just none that has ticked yet).
    expect((b.daemon as unknown as { sentinel: unknown }).sentinel).toBeNull();
    expect((a.daemon as unknown as { sentinel: unknown }).sentinel).not.toBeNull();
  }, 60_000);

  it("the exit code is 76, not 0 (a service manager restarts only a failed exit)", () => {
    expect(MEMORY_LIMIT_EXIT_CODE).toBe(76);
  });

  it("the built botlingd over its limit writes one heap snapshot, stops gracefully and exits 76", async () => {
    const root = testRoot("memory-exit");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    const daemon = new BotlingdProcess(dataDir, { BOTLING_MEMORY_LIMIT_MB: "1" });
    cleanups.push(async () => { await daemon.stop("SIGKILL"); });
    await daemon.ready();
    // The first look is 10 s after the start (MEMORY_TICK_MS).
    expect(await daemon.exited()).toBe(MEMORY_LIMIT_EXIT_CODE);
    expect(daemon.log).toMatch(/memory: LIMIT rss=\d+MB limit=1MB/);
    expect(daemon.log).toMatch(/memory: restarting to stay under the limit/);
    // The graceful stop ran to its end after the request (not the 120 s cut-off).
    expect(daemon.log.lastIndexOf("stopped")).toBeGreaterThan(daemon.log.indexOf("memory: restarting"));
    expect(readdirSync(join(dataDir, "diagnostics")).filter((name) => name.endsWith(".heapsnapshot"))).toHaveLength(1);
  }, 90_000);
});
