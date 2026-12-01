// F6b fix round: the web-bundle reference format and size cap exist in three places that must agree, with no shared constant:
//   - contract/bundle-ref.ts        WEB_REF, MAX_BUNDLE_BYTES   (renderer row loader, main's web-by-ref)
//   - server/content/plugin-bundle.ts REF_RE, PLUGIN_BUNDLE_MAX_BYTES   (what the server publishes, serves and checks against a row)
//   - main-v3/server-client.ts      BUNDLE_REF, and its cap from the contract   (the window's local bundle fetcher)
// Each is exercised through its exported behaviour on the same boundary inputs; a change to one copy alone fails here.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_BUNDLE_BYTES, bundleMatches, webRefOf } from "../../src/contract/bundle-ref";
import { localBundleFetcher } from "../../src/main-v3/server-client";
import { PLUGIN_BUNDLE_MAX_BYTES, bundleOfPlugin, bundlePath, pluginWebRef, readWebBundle } from "../../src/server/content/plugin-bundle";

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = (): string => { const dir = mkdtempSync(join(tmpdir(), "botling-bundle-parity-")); made.push(dir); return dir; };
const hexOf = (text: string): string => createHash("sha256").update(text).digest("hex");
const refOf = (text: string): string => `sha256:${hexOf(text)}`;

describe("the bundle reference format is one format in all three places", () => {
  const text = "export const parity = 1;";
  const hex = hexOf(text);
  const cases: [string, boolean][] = [
    [`sha256:${hex}`, true],
    [hex, false],
    [`x sha256:${hex}`, false],
    [`xsha256:${hex}`, false],
    [`sha256:${hex}x`, false],
    [`sha256:${hex}\n`, false],
    [`\nsha256:${hex}`, false],
    [`sha256:${hex.toUpperCase()}`, false],
    [`sha256:${hex.slice(1)}`, false],
    [`sha256:${hex}0`, false],
    [`sha512:${hex}`, false],
    ["sha256:", false],
    ["", false],
    [`sha256:../${hex.slice(3)}`, false],
  ];

  it("webRefOf, pluginWebRef, bundlePath and the local fetcher agree on every input", async () => {
    const serverDir = temp();
    const dir = join(serverDir, "plugin-bundles");
    mkdirSync(dir);
    writeFileSync(join(dir, hex), text);
    const fetched: string[] = [];
    const fetch = localBundleFetcher(serverDir, async (request) => { fetched.push(request.ref); return "FALLBACK"; });
    for (const [ref, valid] of cases) {
      const label = JSON.stringify(ref);
      expect(webRefOf({ web: ref }) !== null, `contract webRefOf ${label}`).toBe(valid);
      expect(pluginWebRef({ web: ref }) !== null, `server pluginWebRef ${label}`).toBe(valid);
      expect(bundlePath(dir, ref) !== null, `server bundlePath ${label}`).toBe(valid);
      expect(readWebBundle(dir, ref) !== null, `server readWebBundle ${label}`).toBe(valid);
      expect(await fetch({ plugin: "a", ref }), `local fetcher ${label}`).toBe(valid ? text : "FALLBACK");
      expect(await bundleMatches(text, ref), `contract bundleMatches ${label}`).toBe(valid);
    }
    expect(fetched).toEqual(cases.filter(([, valid]) => !valid).map(([ref]) => ref));
  });

  it("all of them read the reference as an own property of `files` and refuse the ones that are not objects", () => {
    const ref = `sha256:${hex}`;
    for (const files of [null, undefined, 5, "x", {}, { web: 5 }, Object.create({ web: ref })]) {
      expect(webRefOf(files), JSON.stringify(files)).toBeNull();
      expect(pluginWebRef(files), JSON.stringify(files)).toBeNull();
    }
  });
});

describe("the size cap is one cap in all three places", () => {
  it("is the same 5,000,000 bytes", () => {
    expect(MAX_BUNDLE_BYTES).toBe(5_000_000);
    expect(PLUGIN_BUNDLE_MAX_BYTES).toBe(MAX_BUNDLE_BYTES);
  });

  it("a bundle of exactly the cap is published, served and matches; one byte more is none of those", async () => {
    const atCap = "a".repeat(MAX_BUNDLE_BYTES);
    const over = "b".repeat(MAX_BUNDLE_BYTES + 1);

    // The server publishes from a plugin folder.
    const folder = temp();
    writeFileSync(join(folder, "at.js"), atCap);
    writeFileSync(join(folder, "over.js"), over);
    const published = bundleOfPlugin(join(temp(), "bundles"), folder, "at.js");
    expect(published).toEqual({ ref: refOf(atCap), size: MAX_BUNDLE_BYTES });
    expect(bundleOfPlugin(join(temp(), "bundles"), folder, "over.js")).toBeNull();

    // The server and the window's local fetcher read it back from the folder the server keeps.
    const serverDir = temp();
    const dir = join(serverDir, "plugin-bundles");
    mkdirSync(dir);
    writeFileSync(join(dir, hexOf(atCap)), atCap);
    writeFileSync(join(dir, hexOf(over)), over);
    expect(readWebBundle(dir, refOf(atCap))?.byteLength).toBe(MAX_BUNDLE_BYTES);
    expect(readWebBundle(dir, refOf(over))).toBeNull();
    const fetch = localBundleFetcher(serverDir, async () => "FALLBACK");
    expect(await fetch({ plugin: "a", ref: refOf(atCap) })).toBe(atCap);
    expect(await fetch({ plugin: "a", ref: refOf(over) })).toBe("FALLBACK");

    // The renderer and main check the text they were handed.
    expect(await bundleMatches(atCap, refOf(atCap))).toBe(true);
    expect(await bundleMatches(over, refOf(over))).toBe(false);
  }, 60_000);
});
