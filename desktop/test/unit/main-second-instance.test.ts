// The window's main module writes the component-shot script while it loads (main/main.ts `coreEnvironment`), and a second
// launch, which gets no single-instance lock, loads the whole module before it quits. So this runs the real module, bundled,
// under Node with a stand-in `electron`, in a throwaway HOME.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { SHOT_WRAPPER } from "../../src/core/shot-command";
import { tempDir } from "../helpers";

const desktop = resolve(__dirname, "../..");
const RUNNING = "#!/bin/sh\n# written by the running app\n";

/** Every electron name is a function that takes any call, except the few `app` answers the module acts on. */
const PROBE = `
const Module = require("node:module");
const any = (own = {}) => new Proxy(function () {}, {
  get: (_t, key) => key in own ? own[key] : key === "then" ? undefined : key === Symbol.toPrimitive ? () => "" : (own[key] = any()),
  apply: () => any(),
  construct: () => any(),
});
const app = any({
  isPackaged: true,
  getPath: () => process.env.PROBE_APP_DATA,
  getVersion: () => "4.0.0",
  isReady: () => false,
  whenReady: () => new Promise(() => {}),
  requestSingleInstanceLock: () => process.env.PROBE_LOCK === "1",
  hasSingleInstanceLock: () => process.env.PROBE_LOCK === "1",
});
const protocol = any({ registerSchemesAsPrivileged: (schemes) => { console.log("PROBE_SCHEMES " + JSON.stringify(schemes)); } });
const electron = any({ app, protocol });
process.resourcesPath = process.env.PROBE_APP_DATA;
const load = Module._load;
Module._load = function (request, ...rest) { return request === "electron" ? electron : load.call(this, request, ...rest); };
require(process.argv[2]);
process.exit(0);
`;

describe.skipIf(process.platform === "win32")("the window's main module and the component-shot script", () => {
  let work = "";
  beforeAll(async () => {
    work = tempDir("second-instance");
    await build({
      absWorkingDir: desktop, entryPoints: [join(desktop, "src/main/main.ts")], outfile: join(work, "out/main/main.cjs"),
      bundle: true, platform: "node", format: "cjs", external: ["electron", "original-fs"], logLevel: "silent",
      define: { __BOTLING_BUILD_VERSION__: '"4.0.0"' },
    });
    writeFileSync(join(work, "probe.cjs"), PROBE);
  });

  /** Loads the module in a HOME that already holds the running app's script; returns the script afterwards, and what was printed. */
  function launch(name: string, lock: boolean): { script: string; printed: string } {
    const home = join(work, name);
    const bin = join(home, ".botling", "bin");
    mkdirSync(bin, { recursive: true, mode: 0o700 });
    writeFileSync(join(bin, SHOT_WRAPPER), RUNNING, { mode: 0o755 });
    const run = spawnSync(process.execPath, [join(work, "probe.cjs"), join(work, "out/main/main.cjs")], {
      // The data folder has a space, as "Application Support/Botling 3" does, so the script goes to ~/.botling/bin.
      env: { PATH: process.env.PATH, HOME: home, PROBE_APP_DATA: join(home, "app data"), PROBE_LOCK: lock ? "1" : "0" },
      encoding: "utf8", timeout: 30_000,
    });
    expect(run.status, run.stderr).toBe(0);
    return { script: readFileSync(join(bin, SHOT_WRAPPER), "utf8"), printed: run.stdout };
  }

  it("is written by the launch that holds the lock", () => {
    expect(launch("first", true).script).toContain('--component-shot "$@"');
  });

  it("is left alone by a second launch, which quits", () => {
    expect(launch("second", false).script).toBe(RUNNING);
  });

  it("registers the hidden shrink page's scheme with what its fetch of the picture needs", () => {
    const line = launch("schemes", true).printed.split("\n").find((text) => text.startsWith("PROBE_SCHEMES "))!;
    const schemes = JSON.parse(line.slice("PROBE_SCHEMES ".length)) as { scheme: string; privileges: Record<string, boolean> }[];
    expect(schemes.find(({ scheme }) => scheme === "botling-picture")?.privileges).toEqual({ standard: true, secure: true, supportFetchAPI: true });
  });
});
