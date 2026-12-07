// @vitest-environment node
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { seedPinArea } from "../../../core-v5/scripts/seed-pin-area";

// Observe even a temporary directory that was created and cleaned up outside the profile.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, mkdtempSync: vi.fn(fs.mkdtempSync) };
});

const cleanup: string[] = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }); });

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pin-area-seed-")));
  cleanup.push(root);
  const profile = join(root, "profile");
  mkdirSync(profile);
  const source = join(root, "staged-pin-area-storage.json");
  const target = join(profile, "v5-adapter", "plugin-data", "botling.pin-area", "storage.json");
  const pins = { seq: 1, pins: [{ id: "p-0001", title: "Kept" }], removed: [] };
  const mapping = [{ legacyId: "old", projectId: "v3-new" }];
  const stage = () => writeFileSync(source, JSON.stringify({ "pins:old": pins, "pins:absent": pins, "pins:bots": ["old", "absent"], presence: {} }));
  return {
    root, profile, source, target, pins, mapping, stage,
    seed: (to = profile, ids = mapping) => seedPinArea(root, to, ids),
  };
}

it("seeds only mapped Pin Area books, rebuilds the index and never replaces existing storage", () => {
  const f = fixture();
  f.stage();
  expect(f.seed()).toEqual({ books: 1, skipped: 1 });
  const before = readFileSync(f.target, "utf8");
  expect(JSON.parse(before)).toEqual({ "pins:v3-new": f.pins, "pins:bots": ["v3-new"] });
  expect(f.seed).toThrow(/EEXIST/);
  expect(readFileSync(f.target, "utf8")).toBe(before);
});

it("rejects staged symlinks and hard links", () => {
  const f = fixture();
  const external = join(f.root, "input.json");
  writeFileSync(external, "{}");
  symlinkSync(external, f.source);
  expect(f.seed).toThrow(/ELOOP/);
  rmSync(f.source);
  linkSync(external, f.source);
  expect(f.seed).toThrow(/regular staged/);
  expect(readdirSync(f.profile)).toEqual([]);
});

it.each(["profile", "profile parent"] as const)("rejects a linked %s before creating any external directory", (where) => {
  const f = fixture();
  f.stage();
  const outside = join(f.root, "outside");
  const alias = join(f.root, "alias");
  const profile = where === "profile" ? alias : join(alias, "nested");
  const actual = where === "profile" ? outside : join(outside, "nested");
  mkdirSync(actual, { recursive: true });
  symlinkSync(outside, alias);
  expect(() => f.seed(profile)).toThrow(/isolated/);
  expect(readdirSync(actual)).toEqual([]);
});

it("refuses a regular file as a profile directory", () => {
  const f = fixture();
  f.stage();
  expect(() => f.seed(f.source)).toThrow(/isolated/);
});

it("never creates directories or temporary files through a linked destination parent", () => {
  const f = fixture();
  f.stage();
  const external = join(f.root, "outside");
  mkdirSync(external);
  symlinkSync(external, join(f.profile, "v5-adapter"));
  const temporaryCalls = vi.mocked(mkdtempSync).mock.calls.length;
  expect(f.seed).toThrow(/isolated/);
  expect(readdirSync(external)).toEqual([]);
  expect(mkdtempSync).toHaveBeenCalledTimes(temporaryCalls);
});

it("rejects a staged file above the byte cap even if its JSON is valid", () => {
  const f = fixture();
  writeFileSync(f.source, "{}" + " ".repeat(16 * 1024 * 1024));
  expect(f.seed).toThrow(/regular staged/);
  expect(readdirSync(f.profile)).toEqual([]);
});

it("enforces the output byte cap when a longer project ID expands a book", () => {
  const f = fixture();
  const empty = JSON.stringify({ "pins:old": { ...f.pins, extra: "" } });
  const extra = "x".repeat(16 * 1024 * 1024 - Buffer.byteLength(empty));
  writeFileSync(f.source, JSON.stringify({ "pins:old": { ...f.pins, extra } }));
  expect(() => f.seed(f.profile, [{ legacyId: "old", projectId: "longer-id" }])).toThrow(/new Pin Area storage/);
  expect(readdirSync(f.profile)).toEqual([]);
});

it.each([null, { pins: {} }, { pins: [], removed: {} }])("refuses a malformed mapped book (%j)", (book) => {
  const f = fixture();
  writeFileSync(f.source, JSON.stringify({ "pins:old": book }));
  expect(f.seed).toThrow(/Invalid staged Pin Area book/);
  expect(readdirSync(f.profile)).toEqual([]);
});

it.each([
  [{ legacyId: "old", projectId: "one" }, { legacyId: "old", projectId: "two" }],
  [{ legacyId: "old", projectId: "one" }, { legacyId: "absent", projectId: "one" }],
  [{ legacyId: "old", projectId: "invalid/id" }],
  [{ legacyId: "old", projectId: "bots" }],
].map((mapping) => ({ mapping })))("refuses an invalid mapping ($mapping)", ({ mapping }) => {
  const f = fixture();
  f.stage();
  expect(() => f.seed(f.profile, mapping)).toThrow(/Invalid Pin Area import mapping/);
  expect(readdirSync(f.profile)).toEqual([]);
});

it("never treats the Pin Area index as a book", () => {
  const f = fixture();
  f.stage();
  expect(f.seed(f.profile, [{ legacyId: "bots", projectId: "v3-new" }])).toEqual({ books: 0, skipped: 2 });
  expect(JSON.parse(readFileSync(f.target, "utf8"))).toEqual({ "pins:bots": [] });
});

it("refuses a linked destination file and preserves the file it points to", () => {
  const f = fixture();
  f.stage();
  const external = join(f.root, "outside.json");
  writeFileSync(external, "keep");
  mkdirSync(join(f.target, ".."), { recursive: true });
  symlinkSync(external, f.target);
  expect(f.seed).toThrow(/EEXIST/);
  expect(readFileSync(external, "utf8")).toBe("keep");
});
