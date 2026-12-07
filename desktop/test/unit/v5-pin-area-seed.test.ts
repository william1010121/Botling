// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { seedPinArea } from "../../../core-v5/scripts/seed-pin-area";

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
  return { root, profile, source, target, pins, mapping, stage, seed: () => seedPinArea(root, profile, mapping) };
}

it("seeds only mapped Pin Area books, rebuilds the index and never replaces existing storage", () => {
  const f = fixture();
  f.stage();
  expect(f.seed()).toEqual({ books: 1 });
  const before = readFileSync(f.target, "utf8");
  expect(JSON.parse(before)).toEqual({ "pins:v3-new": f.pins, "pins:bots": ["v3-new"] });
  expect(f.seed).toThrow(/EEXIST/);
  expect(readFileSync(f.target, "utf8")).toBe(before);
});

it("refuses both a linked staging file and a linked destination ancestor", () => {
  const f = fixture();
  const external = join(f.root, "external");
  mkdirSync(external);
  const secret = join(external, "input.json");
  writeFileSync(secret, "{}");
  symlinkSync(secret, f.source);
  expect(f.seed).toThrow();
  rmSync(f.source);
  f.stage();
  symlinkSync(external, join(f.profile, "v5-adapter"));
  expect(f.seed).toThrow(/isolated/);
  expect(readFileSync(secret, "utf8")).toBe("{}");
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
