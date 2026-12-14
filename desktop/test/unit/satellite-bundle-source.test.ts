// Card R-ship: this build's satellite bundle — packed by scripts/package.mjs into out/satellite, shipped beside app.asar
// as Resources/satellite (electron-builder.config.cjs), found by bundle-source.ts in both layouts, and refused (one clean
// line) when missing or damaged. The real packaged check (a dist build's Resources/satellite) is not made here.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { packSatellite, SATELLITE_PARTS } from "../../scripts/pack-satellite.mjs";
import { bundleRefusal, bundleVersionAt, loadSatelliteBundle, satelliteBundleDir, SATELLITE_BUNDLE_FOLDER } from "../../src/server/satellites/bundle-source";

const req = createRequire(import.meta.url);
// package.mjs has no .d.mts: loaded the way package-signing.test.ts loads it (it runs nothing when imported).
const { SATELLITE_FOLDER } = (await import(pathToFileURL(resolve(__dirname, "../../scripts/package.mjs")).href)) as { SATELLITE_FOLDER: string };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "botling-bundle-src-")); dirs.push(dir); return dir; };

/** A small out/ with every part the pack takes. */
function fakeOut(root: string): string {
  const out = join(root, "out");
  for (const part of SATELLITE_PARTS) {
    mkdirSync(join(out, part), { recursive: true });
    writeFileSync(join(out, part, "index.js"), `// ${part}\n`);
  }
  return out;
}
const oneLine = (text: string) => !/[\r\n]/.test(text) && text.length <= 600;

describe("the satellite bundle's place (R-ship)", () => {
  it("a checkout reads out/satellite, the packaged app Resources/satellite, a packaged app without Resources nothing", () => {
    expect(satelliteBundleDir({ packaged: false, outDir: "/w/desktop/out", resourcesPath: "/R" })).toBe("/w/desktop/out/satellite");
    expect(satelliteBundleDir({ packaged: true, outDir: "/A/app.asar/out", resourcesPath: "/A/Resources" })).toBe("/A/Resources/satellite");
    expect(satelliteBundleDir({ packaged: true, outDir: "/A/app.asar/out", resourcesPath: undefined })).toBeNull();
  });

  it("the package carries out/satellite as Resources/satellite and keeps it out of app.asar", () => {
    const config = req(resolve(__dirname, "../../electron-builder.config.cjs")) as { files: string[]; extraResources: Array<{ from: string; to: string }> };
    expect(SATELLITE_FOLDER).toBe(SATELLITE_BUNDLE_FOLDER);
    expect(config.extraResources).toContainEqual({ from: `out/${SATELLITE_BUNDLE_FOLDER}`, to: SATELLITE_BUNDLE_FOLDER });
    expect(config.files).toContain(`!out/${SATELLITE_BUNDLE_FOLDER}/**/*`);
    // The package script packs right after the build, into the folder the config ships.
    const script = readFileSync(resolve(__dirname, "../../scripts/package.mjs"), "utf8");
    expect(script).toMatch(/pack-satellite\.mjs"\), join\(desktop, "out", SATELLITE_FOLDER\)/);
    // A failed pack stops the package (no app without its bundle).
    expect(script).toContain("if (packed.status !== 0) process.exit(packed.status ?? 1);");
  });

  it.each([
    ["checkout", (_root: string, out: string) => ({ dest: join(out, "satellite"), where: { packaged: false, outDir: out } })],
    ["packaged", (root: string, out: string) => ({ dest: join(root, "Resources", "satellite"), where: { packaged: true, outDir: join(root, "app.asar", "out"), resourcesPath: join(root, "Resources") } })],
  ])("%s layout: the packed bundle is found, its version read and its tgz hash-checked", (_name, layout) => {
    const root = temp();
    const out = fakeOut(root);
    const { dest, where } = layout(root, out);
    const packed = packSatellite({ outDir: out, dest, packageVersion: "4.0.0" });
    const dir = satelliteBundleDir(where);
    expect(dir).toBe(dest);
    expect(bundleVersionAt(dir)).toBe(packed.version);
    expect(bundleRefusal(dir)).toBeNull();
    const bundle = loadSatelliteBundle(dir);
    expect(bundle.version).toBe(packed.version);
    expect(bundle.tgz.equals(readFileSync(join(dest, "satellite.tgz")))).toBe(true);
  });

  it("no bundle: no version, a one-line refusal, and loading refuses with kind bundle", () => {
    const dir = join(temp(), "satellite");
    expect(bundleVersionAt(dir)).toBeNull();
    const refusal = bundleRefusal(dir)!;
    expect(refusal).toContain("no satellite bundle");
    expect(oneLine(refusal)).toBe(true);
    expect(() => loadSatelliteBundle(dir)).toThrow(expect.objectContaining({ kind: "bundle" }));
    expect(bundleRefusal(null)).toContain("no satellite bundle");
    expect(() => loadSatelliteBundle(null)).toThrow(expect.objectContaining({ kind: "bundle" }));
  });

  it("a version that is not `<version>+<sha256>`, too long, or a link is no version", () => {
    const root = temp();
    const out = fakeOut(root);
    const dir = join(root, "satellite");
    const packed = packSatellite({ outDir: out, dest: dir, packageVersion: "4.0.0" });
    writeFileSync(join(dir, "version"), "4.0.0\n");
    expect(bundleVersionAt(dir)).toBeNull();
    writeFileSync(join(dir, "version"), `${packed.version}\n${"x".repeat(5000)}`);
    expect(bundleVersionAt(dir)).toBeNull();
    // Over the cap but parseable once trimmed (review R-ship, mutant s4): only the size cap refuses it.
    writeFileSync(join(dir, "version"), `${packed.version}\n${" ".repeat(5000)}`);
    expect(bundleVersionAt(dir)).toBeNull();
    writeFileSync(join(dir, "version"), `${packed.version}\n${" ".repeat(4000)}`);
    expect(bundleVersionAt(dir)).toBe(packed.version);
    const real = join(root, "real-version");
    writeFileSync(real, `${packed.version}\n`);
    rmSync(join(dir, "version"));
    symlinkSync(real, join(dir, "version"));
    expect(bundleVersionAt(dir)).toBeNull();
    expect(bundleRefusal(dir)).not.toBeNull();
    // CS-17: a FIFO in its place is refused without blocking (O_NONBLOCK, then fstat), a folder too.
    rmSync(join(dir, "version"));
    execFileSync("mkfifo", [join(dir, "version")]);
    expect(bundleVersionAt(dir)).toBeNull();
    rmSync(join(dir, "version"));
    mkdirSync(join(dir, "version"));
    expect(bundleVersionAt(dir)).toBeNull();
  });

  it("a tgz that does not hash to its version (a mixed or cut pack) is refused on load, one clean line", () => {
    const root = temp();
    const dir = join(root, "satellite");
    packSatellite({ outDir: fakeOut(root), dest: dir, packageVersion: "4.0.0" });
    const tgz = readFileSync(join(dir, "satellite.tgz"));
    tgz[tgz.length - 1] ^= 0xff;
    writeFileSync(join(dir, "satellite.tgz"), tgz);
    // The version file alone still reads (a start is allowed); the run's load refuses before anything is sent.
    expect(bundleVersionAt(dir)).not.toBeNull();
    let caught: unknown;
    try { loadSatelliteBundle(dir); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ kind: "bundle" });
    expect(oneLine((caught as Error).message)).toBe(true);
    expect((caught as Error).message).toContain("not usable");
  });
});
