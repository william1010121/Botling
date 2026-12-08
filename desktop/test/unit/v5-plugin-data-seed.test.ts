// @vitest-environment node
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { rehearsalArgs } from "../../../core-v5/scripts/rehearsal-args";
import { remapPluginStorage, seedPluginData } from "../../../core-v5/scripts/seed-plugin-data";

const overrides = vi.hoisted(() => ({ file: "", resolved: "" }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const realpath = Object.assign(fs.realpathSync.bind(fs), {
    native: (path: Parameters<typeof fs.realpathSync.native>[0], options?: Parameters<typeof fs.realpathSync.native>[1]) =>
      path === overrides.file ? overrides.resolved : fs.realpathSync.native(path, options),
  });
  return { ...fs, realpathSync: realpath };
});

const cleanup: string[] = [];
afterEach(() => {
  overrides.file = "";
  vi.unstubAllEnvs();
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "plugin-data-seed-")));
  cleanup.push(root);
  const profile = join(root, "profile");
  const stage = join(root, "staged-plugin-data");
  mkdirSync(profile);
  mkdirSync(join(stage, "design-duel"), { recursive: true });
  mkdirSync(join(stage, "progress-tab"), { recursive: true });
  mkdirSync(join(stage, "botling.board"));
  const path = join(stage, "design-duel", "storage.json");
  const live = join(profile, "v5-adapter", "plugin-data");
  writeFileSync(path, '{"current:old":"duel","current:removed":"skip","task:1":{"botId":"old"},"constructor":true}');
  writeFileSync(join(stage, "progress-tab", "storage.json"), '{"marked":"old","marked.newmodel":"unknown","important":"old"}');
  const mapping = [{ legacyId: "old", projectId: "v3-new" }];
  return { root, profile, stage, path, live, mapping, seed: () => seedPluginData(root, profile, mapping) };
}

it("parses seed options before, between and after positionals", () => {
  expect(rehearsalArgs(["--seed-plugin-data", "profile", "export", "assets", "--seed-pin-area", "pins", "new"])).toEqual({
    input: "export", assets: "assets", target: "new", pinArea: "pins", pluginData: "profile",
  });
  expect(() => rehearsalArgs(["export", "assets", "new", "--seed-plugin-data"])).toThrow();
});

it("remaps known bot fields, preserves opaque values, reports skips and refuses a replay", () => {
  const f = fixture();
  expect(f.seed()).toEqual({ plugins: 2, files: 2, skipped: 2, skippedPlugins: 1 });
  const read = (plugin: string) => JSON.parse(readFileSync(join(f.live, plugin, "storage.json"), "utf8"));
  expect(read("design-duel")).toEqual(JSON.parse('{"current:v3-new":"duel","task:1":{"botId":"v3-new"},"constructor":true}'));
  expect(read("progress-tab")).toEqual({ marked: "v3-new", important: "old" });
  expect(() => f.seed()).toThrow(/^Plugin data destination already exists$/);
  expect(read("progress-tab")).toEqual({ marked: "v3-new", important: "old" });
});

it.each(["symlink", "hardlink"] as const)("refuses a staged %s instead of reading it", (kind) => {
  const f = fixture();
  const external = join(f.root, "external");
  writeFileSync(external, "{}");
  rmSync(f.path);
  (kind === "symlink" ? symlinkSync : linkSync)(external, f.path);
  expect(() => f.seed()).toThrow();
});

it("refuses a destination symlink and invalid or duplicate destination IDs", () => {
  const f = fixture();
  symlinkSync(f.stage, join(f.profile, "v5-adapter"), "dir");
  expect(() => f.seed()).toThrow(/real plugin data directory/);
  expect(() => seedPluginData(f.root, f.profile, [{ legacyId: "old", projectId: "../bad" }])).toThrow(/mapping/);
  expect(() => seedPluginData(f.root, f.profile, [...f.mapping, { legacyId: "other", projectId: "v3-new" }])).toThrow(/mapping/);
});

it.each(["source", "target"] as const)("rejects a %s under the synthetic live profile", (which) => {
  const f = fixture();
  const home = join(f.root, "fake-home");
  vi.stubEnv("HOME", home);
  const live = join(home, "Library", "Application Support", "Botling 3", "server");
  mkdirSync(join(live, "staged-plugin-data", "design-duel"), { recursive: true });
  writeFileSync(join(live, "staged-plugin-data", "design-duel", "storage.json"), "{}");
  const [source, target] = which === "source" ? [live, f.profile] : [f.root, live];
  expect(() => seedPluginData(source, target, f.mapping)).toThrow(/requires staged copies and an isolated profile/);
});

it("rejects overlap in both directions", () => {
  const f = fixture();
  const nested = join(f.stage, "profile");
  mkdirSync(nested);
  expect(() => seedPluginData(f.root, nested, f.mapping)).toThrow(/must be separate/);
  expect(() => seedPluginData(f.root, f.root, f.mapping)).toThrow(/must be separate/);
});

it("refuses a node that resolves outside the stage after opening", () => {
  const f = fixture();
  overrides.file = f.path;
  overrides.resolved = join(f.profile, "outside");
  expect(f.seed).toThrow(/Expected a regular staged plugin data file/);
});

it("refuses linked plugin folders on either side with specific errors", () => {
  const f = fixture();
  const linked = join(f.stage, "linked");
  symlinkSync(f.profile, linked, "dir");
  expect(f.seed).toThrow(/^Staged plugin data contains a symlink$/);
  rmSync(linked);
  mkdirSync(f.live, { recursive: true });
  symlinkSync(f.profile, join(f.live, "design-duel"), "dir");
  expect(f.seed).toThrow(/^Plugin data destination is not a real directory$/);
});

it("drops rows whose explicit bot field has no mapping", () => {
  const f = fixture();
  writeFileSync(f.path, '{"card:missing":{"botId":"gone"},"task:known":{"botId":"old"}}');
  expect(f.seed().skipped).toBe(2);
  expect(JSON.parse(readFileSync(join(f.live, "design-duel/storage.json"), "utf8"))).toEqual({ "task:known": { botId: "v3-new" } });
});

const CAP = 128 * 1024 * 1024;
it("enforces the input cap before processing an oversized storage file", () => {
  const f = fixture();
  truncateSync(f.path, CAP + 1);
  expect(f.seed).toThrow(/^Expected a regular staged plugin data file within the size limit$/);
});

it("enforces the output cap when rewriting bot IDs makes the staged data larger", () => {
  const f = fixture();
  const plugin = join(f.stage, "design-duel");
  const storage = '{"current:old":"duel"}';
  writeFileSync(f.path, storage);
  rmSync(join(f.stage, "progress-tab"), { recursive: true });
  const filler = join(plugin, "filler");
  writeFileSync(filler, "");
  truncateSync(filler, CAP - Buffer.byteLength(storage));
  expect(f.seed).toThrow(/^Remapped plugin data exceeds the rehearsal size limit$/);
});

it("checks the staging depth before processing the tree", () => {
  const f = fixture();
  mkdirSync(join(f.stage, "design-duel", ...Array<string>(33).fill("d")), { recursive: true });
  expect(f.seed).toThrow(/^Staged plugin data has too many entries$/);
});

it("refuses a remap that would overwrite another storage key", () => {
  const ids = new Map([["a", "same"], ["b", "same"]]);
  expect(() => remapPluginStorage("design-duel", { "current:a": "first", "current:b": "second" }, ids))
    .toThrow(/^Plugin storage keys collide after import$/);
});
