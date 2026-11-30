// The folder hash exists twice: `src/core/plugins/catalog.ts` (the core's, TypeScript) and `scripts/lib/folder-hash.mjs` (the
// build scripts', plain Node, which the core cannot import). This proves they give the same hash on the same tree (card B5).
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { folderHash as catalogHash } from "../../src/core/plugins/catalog";
import { folderHash as scriptHash } from "../../scripts/lib/folder-hash.mjs";

const made: string[] = [];
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "folder-hash-parity-")); made.push(dir); return dir; };
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("folderHash: catalog.ts and scripts/lib/folder-hash.mjs", () => {
  it("agree on names with spaces and non-ASCII, nested folders, an empty file and a link to a file", () => {
    const root = scratch();
    mkdirSync(join(root, "dir", "deep", "er"), { recursive: true });
    mkdirSync(join(root, "Zeta folder"));
    writeFileSync(join(root, "a b.txt"), "alpha");
    writeFileSync(join(root, "名前.md"), "名前");
    writeFileSync(join(root, "dir", "deep", "er", "c.txt"), "gamma");
    writeFileSync(join(root, "dir", "B.txt"), Buffer.from([0, 255, 10, 13]));
    writeFileSync(join(root, "Zeta folder", "z"), "z");
    writeFileSync(join(root, "empty"), "");
    symlinkSync(join(root, "a b.txt"), join(root, "link"));
    expect(scriptHash(root)).toBe(catalogHash(root));
  });

  it("agree on an empty folder, and both change when a byte changes", () => {
    const root = scratch();
    expect(scriptHash(root)).toBe(catalogHash(root));
    writeFileSync(join(root, "f"), "1");
    const before = scriptHash(root);
    expect(before).toBe(catalogHash(root));
    writeFileSync(join(root, "f"), "2");
    expect(scriptHash(root)).not.toBe(before);
    expect(scriptHash(root)).toBe(catalogHash(root));
  });

  it("both refuse a link to a folder (it is listed as a file and cannot be read as one)", () => {
    const root = scratch(), other = scratch();
    writeFileSync(join(other, "x"), "x");
    symlinkSync(other, join(root, "folder-link"));
    expect(() => scriptHash(root)).toThrow();
    expect(() => catalogHash(root)).toThrow();
  });
});
