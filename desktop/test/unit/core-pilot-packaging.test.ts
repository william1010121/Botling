import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runMainV3 } from "../../src/main-v3/main";
import { pilotRuntime, sidecarSpec } from "../../src/main-v3/pilot/sidecar";

const require = createRequire(import.meta.url);
const dailyPath = require.resolve("../../electron-builder.config.cjs");
const pilotPath = require.resolve("../../electron-builder.pilot.cjs");
afterEach(() => {
  vi.unstubAllEnvs();
  delete require.cache[dailyPath];
  delete require.cache[pilotPath];
});

it("packages the pilot resources outside asar and leaves them opt-in for the daily build", () => {
  vi.stubEnv("BOTLING_BUNDLE_CORE_PILOT", undefined);
  vi.stubEnv("BOTLING_DIST_DIR", "/tmp/custom-pilot-dist");
  const daily = require(dailyPath);
  const pilot = require(pilotPath);
  const core = { from: "out/core-runtime", to: "core-runtime" };
  expect(daily.extraMetadata.botlingCorePilotDefault).toBe(false);
  expect(daily.extraResources).not.toContainEqual(core);
  expect(daily.files).toContain("!out/core-runtime/**/*");
  expect(pilot.extraResources).toEqual([core, expect.objectContaining({
    from: "out/core-runtime/node_modules", to: "core-runtime/node_modules",
  })]);
  expect(pilot.files).toContain("out/preload/pilot.cjs");
  expect(pilot.extraMetadata.main).toBe("out/main-v3/pilot.cjs");
  expect(pilot.directories.output).toBe("/tmp/custom-pilot-dist");
  expect(pilot.publish).toBeNull();
  const empty = mkdtempSync("/tmp/btl-package-");
  try {
    expect(() => daily.beforePack({ packager: { config: daily, projectDir: empty } })).not.toThrow();
    expect(() => pilot.beforePack({ packager: { config: pilot, projectDir: empty } })).toThrow(/runtime is missing/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }

  vi.stubEnv("BOTLING_BUNDLE_CORE_PILOT", "1");
  delete require.cache[dailyPath];
  const candidate = require(dailyPath);
  expect(candidate.extraResources).toEqual([...daily.extraResources, ...pilot.extraResources]);
  expect(candidate.extraMetadata).toEqual(daily.extraMetadata);
});

it("uses the packaged Node and daemon outside asar, leaving development overrides in the checkout", () => {
  const resources = resolve("/tmp/Candidate.app/Contents/Resources");
  const out = join(resources, "app.asar", "out");
  const packaged = pilotRuntime(out, resources);
  const env = { BOTLING_CORE_V5_NODE: "/tmp/elsewhere/node", BOTLING_CORE_V5_ROOT: "/tmp/elsewhere" };
  const dirs = { state: "/tmp/state", workspace: "/tmp/workspace" };
  expect(sidecarSpec(env, packaged.root, dirs, packaged.node)).toMatchObject({
    program: join(resources, "core-runtime/bin/node"),
    args: [join(resources, "core-runtime/src/daemon.ts"), "--desktop"],
  });
  expect(sidecarSpec(env, pilotRuntime(out).root, dirs)).toMatchObject({
    program: "/tmp/elsewhere/node", args: ["/tmp/elsewhere/src/daemon.ts", "--desktop"],
  });
});

it("selects a stamped packaged default and restores daily UI with either rollback override", async () => {
  const root = mkdtempSync("/tmp/btl-cutover-");
  const metadata = join(root, "package.json");
  const loadPilotMain = vi.fn(async () => undefined);
  const loadWindowMain = vi.fn();
  const runServerCli = vi.fn(async () => undefined);
  const deps = { root, electron: { app: { isPackaged: true } }, loadPilotMain, loadWindowMain, runServerCli };
  try {
    for (const value of [undefined, false, "true", 1]) {
      writeFileSync(metadata, JSON.stringify({ botlingCorePilotDefault: value }));
      await runMainV3({ ...deps, argv: ["app"], env: {} });
    }
    expect(loadPilotMain).not.toHaveBeenCalled();
    expect(loadWindowMain).toHaveBeenCalledTimes(4);
    writeFileSync(metadata, JSON.stringify({ botlingCorePilotDefault: true }));
    await runMainV3({ ...deps, argv: ["app"], env: {} });
    await runMainV3({ ...deps, argv: ["app", "--core-v5", "--core-v3"], env: { BOTLING_CORE_V5: "1" } });
    await runMainV3({ ...deps, argv: ["app", "--core-v5"], env: { BOTLING_CORE_V5: "0" } });
    await runMainV3({ ...deps, electron: { app: { isPackaged: false } }, argv: ["app"], env: {} });
    await runMainV3({ ...deps, argv: ["app", "--botlingd", "start"], env: {} });
    expect(loadPilotMain).toHaveBeenCalledTimes(1);
    expect(loadWindowMain).toHaveBeenCalledTimes(7);
    expect(runServerCli).toHaveBeenCalledOnce();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
