// @vitest-environment node
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { rehearsalArgs } from "../../../core-v5/scripts/rehearsal-args";
import { seedPluginData } from "../../../core-v5/scripts/seed-plugin-data";

const cleanup: string[] = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }); });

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
  expect(() => f.seed()).toThrow(/already exists/);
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
