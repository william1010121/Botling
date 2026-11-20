// botlingd wires the memory sentinel (server/memory-sentinel.ts): over the limit it logs once, writes no snapshot when
// the disk is short, and asks the caller to stop once (main.ts turns that into a graceful stop with exit code 76).
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Botlingd } from "../../src/server/botlingd";
import { MEMORY_LIMIT_EXIT_CODE } from "../../src/server/memory-sentinel";
import { botlingdEnv, testRoot } from "../botlingd-harness";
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

  it("over the limit: one LIMIT line, one stop request, no second one on later ticks", async () => {
    let asked = 0;
    const { lines } = await started({ limitBytes: 1, intervalMs: 20, freeBytes: () => null }, () => { asked++; });
    await until(() => asked > 0, { what: "the stop request" });
    await new Promise((resolve) => setTimeout(resolve, 200));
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
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(asked).toBe(0);
    expect(b.lines.some((line) => line.startsWith("memory:"))).toBe(false);
  }, 60_000);

  it("the exit code is 76, not 0 (a service manager restarts only a failed exit)", () => {
    expect(MEMORY_LIMIT_EXIT_CODE).toBe(76);
  });
});
