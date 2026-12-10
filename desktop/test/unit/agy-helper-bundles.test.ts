// agy-helper-trust.ts reads `agy-file-helper.base64` from `__dirname`, i.e. from the folder of whichever built bundle contains it.
// Botling 3's packaged botlingd is the Electron app started with `--botlingd`, so it runs out/main-v3/main.cjs (which bundles botlingd),
// not out/server/main.cjs: a base64 only beside core/ and server/ left every Botling 3 build (dist:dir and release alike) with "Bundled Botling helper is missing".
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { build, type Plugin } from "esbuild";
import { describe, expect, it } from "vitest";
import { AGY_HELPER_BUNDLE_DIRS, placeAgyHelper } from "../../scripts/package-agy-helper.mjs";
import { tempDir } from "../helpers";

const desktop = resolve(__dirname, "../..");
const TRUST = "src/core/agent/agy-helper-trust.ts";

/**
 * Every bundle build.mjs makes with esbuild's `build()` for Node (the renderer and the preloads live in their own files and are browser or
 * sandbox bundles), read from the source of build.mjs itself: a bundle someone adds there is checked without touching this test.
 * `entry` is relative to desktop/; `dir` is the folder under out/ the bundle lands in.
 */
type NodeBundle = { entry: string; dir: string; format: "cjs" | "esm" };
function nodeBundlesOfBuildMjs(source = readFileSync(join(desktop, "build.mjs"), "utf8")): NodeBundle[] {
  const found: NodeBundle[] = [];
  for (const line of source.split("\n")) {
    const entry = /entryPoints:\s*\[join\((here|root|web),\s*"([^"]+)"\)\]/.exec(line);
    if (!entry) continue;
    const path = entry[1] === "web" ? join("..", "Web", entry[2]) : entry[2];
    // `outfile: join(out, "core/main.cjs")`; buildMain and buildMainV3 pass `outfile` as a variable, and land in the folder of their entry.
    const outfile = /outfile:\s*join\((?:out|root),\s*"([^"]+)"\)/.exec(line);
    found.push({
      entry: path, dir: outfile ? dirname(outfile[1]) : basename(dirname(entry[2])),
      format: outfile?.[1].endsWith(".mjs") ? "esm" : "cjs",
    });
  }
  return found;
}

/** Appends `import "<spec>"` to the file at `path` as esbuild loads it (a stand-in for a source edit, for the probes). */
const alsoImports = (path: string, spec: string): Plugin => ({
  name: "also-imports",
  setup(b) {
    b.onLoad({ filter: /\.ts$/ }, (args) => (args.path === join(desktop, path) ? { contents: `${readFileSync(args.path, "utf8")}\nimport ${JSON.stringify(spec)};`, loader: "ts", resolveDir: dirname(args.path) } : undefined));
  },
});

/** The out/ folders of the bundles that contain the trust module. `plugins` only edits what is loaded; nothing on disk changes. */
async function bundlesWithTrust(plugins: Plugin[] = []): Promise<string[]> {
  const folders = new Set<string>();
  for (const { entry, dir, format } of nodeBundlesOfBuildMjs()) {
    const r = await build({
      bundle: true, platform: "node", format, target: "node22", write: false, metafile: true, logLevel: "silent", external: ["electron", "original-fs"],
      absWorkingDir: desktop, entryPoints: [entry], outfile: `out/${dir}/bundle.${format === "esm" ? "mjs" : "cjs"}`, plugins,
    });
    if (Object.hasOwn(r.metafile.inputs, TRUST)) folders.add(dir);
  }
  return [...folders];
}
const unlisted = (folders: string[]) => folders.filter((dir) => !AGY_HELPER_BUNDLE_DIRS.includes(dir));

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
  it("build.mjs calls placeAgyHelper after packageAgyHelper (the wiring, not only the helper)", () => {
    const src = readFileSync(join(desktop, "build.mjs"), "utf8");
    const pack = src.indexOf("packageAgyHelper(here)");
    const place = src.indexOf("placeAgyHelper(out)");
    expect(pack).toBeGreaterThan(-1);
    expect(place).toBeGreaterThan(pack);
  });
});

describe("the bundle list is checked against what build.mjs really builds", () => {
  it("the entries read from build.mjs include the known Node bundles (the reading itself has not rotted)", () => {
    const bundles = nodeBundlesOfBuildMjs();
    for (const entry of ["src/main-v3/main.ts", "src/core/main.ts", "src/server/main.ts", "src/cli/run.ts", "src/host/utility.ts", "../Web/host/src/host.ts"]) {
      expect(bundles.map((b) => b.entry)).toContain(entry);
    }
    expect(bundles.find((b) => b.entry === "src/main-v3/main.ts")?.dir).toBe("main-v3");
    expect(bundles.find((b) => b.entry === "src/cli/run.ts")?.dir).toBe("cli");
    expect(bundles.find((b) => b.entry === "src/host/utility.ts")?.dir).toBe("host");
  });
  it("every built bundle that contains agy-helper-trust.ts is in AGY_HELPER_BUNDLE_DIRS", async () => {
    const folders = await bundlesWithTrust();
    expect(folders).toEqual(expect.arrayContaining(["core", "server", "main-v3"]));
    expect(unlisted(folders)).toEqual([]);
    // The window's 2.x main talks to the core over a process boundary and must not bundle it.
    expect(folders).not.toContain("main");
  }, 120_000);
  it("probe: a bundle added to build.mjs that imports the trust module is caught (src/cli/run.ts, a folder that is not listed)", async () => {
    const folders = await bundlesWithTrust([alsoImports("src/cli/run.ts", "../core/agent/agy-helper-trust")]);
    expect(unlisted(folders)).toEqual(["cli"]);
  }, 120_000);
  it("probe: the same for src/host/utility.ts, which is built for the host folder", async () => {
    const folders = await bundlesWithTrust([alsoImports("src/host/utility.ts", "../core/agent/agy-helper-trust")]);
    expect(unlisted(folders)).toEqual(["host"]);
  }, 120_000);
  it("probe: the reading of build.mjs finds a bundle that is added there, with its folder", () => {
    const added = `build({ ...node, entryPoints: [join(here, "src/new/thing.ts")], outfile: join(out, "newer/thing.cjs") }),`;
    expect(nodeBundlesOfBuildMjs(added)).toEqual([{ entry: "src/new/thing.ts", dir: "newer", format: "cjs" }]);
    expect(nodeBundlesOfBuildMjs(added.replace(".cjs", ".mjs"))).toEqual([{ entry: "src/new/thing.ts", dir: "newer", format: "esm" }]);
  });
});
