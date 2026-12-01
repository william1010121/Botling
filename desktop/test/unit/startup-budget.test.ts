// Runtime companion to the startup-imports lint ratchet. Run on the Linux test host with --repeat 5.
import { execFile } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { desktop } from "../helpers";

// howard-32 ext4, Node 24.22.3, 10 warm restarts: 1,032 ms median / 1,040 ms max (rounded up).
const MAX_RESTART_MS = 2 * 1_040;
const deferred = new Set([
  "src/server/admin-client.ts",
  "src/server/plugin-cli.ts",
  "src/server/restore.ts",
  "src/fe-link/unix-dial.ts",
]);
// Zod initializes its locale catalog on startup (63 locale files in the calibration trace).
const startupPackages = new Set(["effect", "zod"]);

interface StartupMeasurement {
  fixture: { bots: number; rows: number; messages: number };
  samples: Array<{ totalMs: number }>;
  loaded: string[];
}

it.runIf(process.platform === "linux")("restarts a populated botlingd and checks the startup path", async () => {
  // Own the parent so it can be cleaned even if execFile has to terminate the harness. A short path keeps the socket under it.
  const root = mkdtempSync(join(realpathSync.native("/tmp"), "b10-test-"));
  // Two measured starts per round give CS-08 ten real restarts in the single --repeat 5 call.
  const { stdout } = await promisify(execFile)(process.execPath, [
    join(desktop, "scripts", "measure-startup.mjs"), "--runs", "2", "--trace-modules",
    "--flag", "BOTLING_SERVER_DAILY_BACKUP=0",
  ], { timeout: 240_000, env: { ...process.env, TMPDIR: root } })
    .finally(() => rmSync(root, { recursive: true, force: true }));
  const result: StartupMeasurement = JSON.parse(stdout);
  expect(result.fixture).toMatchObject({ bots: 50, rows: 25_000, messages: 100_000 });
  expect(result.samples).toHaveLength(2);
  // Shared CI shards still check the startup path. Apply the calibrated time bound on the non-CI test host.
  if (process.env.CI === undefined) {
    for (const { totalMs } of result.samples) expect(totalMs).toBeLessThan(MAX_RESTART_MS);
  }

  // These positive controls prevent an empty or broken trace from passing.
  expect(result.loaded).toContain("src/server/botlingd.ts");
  expect(result.loaded).toContain("src/server/botlingd-start.ts");
  // Denylist: four deferred modules, packages other than effect/zod, and main/renderer code.
  // New eager modules elsewhere under src/core or src/server are outside its coverage.
  const unexpected = result.loaded.filter((path) => {
    if (deferred.has(path)) return true;
    const packageName = path.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1];
    if (packageName) return !startupPackages.has(packageName);
    // Avatar data is shared with Core today. The desktop shell and renderer must stay out of botlingd.
    return /^(src\/(main(?:-v3)?|renderer)\/|\.\.\/Web\/(host|src\/renderer)\/)/.test(path) && path !== "src/renderer/avatars.ts";
  });
  expect(unexpected).toEqual([]);
}, 270_000);
