// agy-helper-trust.ts reads `agy-file-helper.base64` from `__dirname`, i.e. from the folder of whichever built bundle contains it.
// Botling 3's packaged botlingd is the Electron app started with `--botlingd`, so it runs out/main-v3/main.cjs (which bundles botlingd),
// not out/server/main.cjs: a base64 only beside core/ and server/ left every Botling 3 build (dist:dir and release alike) with "Bundled Botling helper is missing".
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { buildMainV3 } from "../../build.mjs";
import { AGY_HELPER_BUNDLE_DIRS, placeAgyHelper } from "../../scripts/package-agy-helper.mjs";
import { tempDir } from "../helpers";

const desktop = resolve(__dirname, "../..");
const TRUST = "src/core/agent/agy-helper-trust.ts";
const nodeOptions = { bundle: true, platform: "node", format: "cjs", target: "node22", write: false, metafile: true, logLevel: "silent", external: ["electron", "original-fs"], absWorkingDir: desktop } as const;

/** The folder (under out/) of every bundle in `entries` that contains the trust module. */
async function bundlesWithTrust(): Promise<string[]> {
  const entries: Record<string, string> = { core: "src/core/main.ts", server: "src/server/main.ts", main: "src/main/main.ts" };
  const found: string[] = [];
  for (const [dir, entry] of Object.entries(entries)) {
    const r = await build({ ...nodeOptions, entryPoints: [entry], outfile: `out/${dir}/main.cjs` });
    if (Object.hasOwn(r.metafile.inputs, TRUST)) found.push(dir);
  }
  const v3 = await buildMainV3({ root: desktop, write: false, metafile: true });
  if (Object.hasOwn(v3.metafile!.inputs, TRUST)) found.push("main-v3");
  return found;
}

function fakeOut(withHelper: boolean) {
  const root = tempDir("agy-bundles");
  const out = join(root, "out");
  mkdirSync(join(out, "core"), { recursive: true });
  if (withHelper) writeFileSync(join(out, "core/agy-file-helper.base64"), "aGVscGVy");
  return out;
}

describe("the shipped helper sits beside every bundle that reads it", () => {
  it("placeAgyHelper copies out/core/agy-file-helper.base64 into every other bundle folder, byte for byte", () => {
    const out = fakeOut(true);
    placeAgyHelper(out);
    for (const dir of AGY_HELPER_BUNDLE_DIRS) {
      expect(readFileSync(join(out, dir, "agy-file-helper.base64"), "utf8")).toBe("aGVscGVy");
    }
    expect(AGY_HELPER_BUNDLE_DIRS).toEqual(expect.arrayContaining(["core", "server", "main-v3"]));
  });
  it("copies nothing when the build made no helper (off macOS arm64): no file appears, the runtime stays fail closed", () => {
    const out = fakeOut(false);
    placeAgyHelper(out);
    for (const dir of AGY_HELPER_BUNDLE_DIRS) expect(existsSync(join(out, dir, "agy-file-helper.base64"))).toBe(false);
    expect(existsSync(join(out, "main-v3"))).toBe(false);
  });
  it("every built bundle that contains agy-helper-trust.ts is in AGY_HELPER_BUNDLE_DIRS (a new entry point that pulls it in must be listed)", async () => {
    const found = await bundlesWithTrust();
    expect(found).toEqual(expect.arrayContaining(["core", "server", "main-v3"]));
    for (const dir of found) expect(AGY_HELPER_BUNDLE_DIRS).toContain(dir);
    // The window's 2.x main talks to the core over a process boundary and must not bundle it.
    expect(found).not.toContain("main");
  }, 120_000);
  it("build.mjs calls placeAgyHelper after packageAgyHelper (the wiring, not only the helper)", () => {
    const src = readFileSync(join(desktop, "build.mjs"), "utf8");
    const pack = src.indexOf("packageAgyHelper(here)");
    const place = src.indexOf("placeAgyHelper(out)");
    expect(pack).toBeGreaterThan(-1);
    expect(place).toBeGreaterThan(pack);
  });
});
