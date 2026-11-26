import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Plugins, type PluginWorld } from "../../src/core/plugins";
import { folderHash, OFFICIAL } from "../../src/core/plugins/catalog";
import { PluginHostClient } from "../../src/core/plugins/host-client";
import { tempDir } from "../helpers";

const name = "botling.catchup";
const cache = JSON.stringify({ "m1-m2-en": { bullets: ["first"], date: 800000000, model: "old", requestedBy: "user" } });
const legacy = { catchUpEnabledChoice: true, intervalSummaryEnabledChoice: false, catchUpThresholdChoice: 0,
  intervalSummaryThresholdChoice: 77, catchUpModelChoice: " sonnet ", catchUpModelEngine: "claude", summaryPromptChoice: " keep ", unrelated: "private" };
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(official = true) {
  const root = tempDir("catchup-upgrade"); dirs.push(root);
  const folder = join(root, "plugins", name), dir = join(root, "plugin-data", name);
  mkdirSync(folder, { recursive: true });
  const settings = Object.fromEntries(["unread", "interval", "unreadThreshold", "intervalThreshold", "customThresholds", "model", "engine", "prompt"].map(key =>
    [name + "." + key, { type: ["model", "engine", "prompt"].includes(key) ? "string" : key.endsWith("Threshold") ? "number" : "boolean", title: key }]));
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version: "1.0.0", engines: { ccb: "^2.0.0" }, ccb: { host: "host.mjs", contributes: { settings } } }));
  writeFileSync(join(folder, "host.mjs"), "export function activate() {}");
  writeFileSync(join(root, "catchup-summaries.json"), cache);
  writeFileSync(join(root, "settings.json"), JSON.stringify(legacy));
  const world = { appSettings: () => ({}), changed: vi.fn(), log: vi.fn() } as unknown as PluginWorld;
  let allowed = true;
  const make = (separateHosts = true) => new Plugins({ dataDir: root, world, hostScript: "", node: null, sealer: null, separateHosts, mayRunServerPart: () => allowed });
  const plugins = make();
  const source = `https://github.com/${OFFICIAL.owner}/${OFFICIAL.repo}/tree/${"b".repeat(40)}/${name}`;
  if (official) plugins.registry.noteInstalled(name, source, folderHash(folder));
  const updates = vi.spyOn(PluginHostClient.prototype, "update").mockImplementation(() => {});
  const sent = () => updates.mock.calls.flatMap(([specs]) => specs).at(-1);
  return { root, dir, folder, plugins, make, source, sent, grant: (on: boolean) => { allowed = on; }, target: join(dir, "summaries.json") };
}

it("delivers the legacy range cache and only the eight converted preferences to the first official host", async () => {
  const t = setup();
  await t.plugins.start();
  expect(t.sent()?.storageDir).toBe(t.dir);
  expect(t.sent()).not.toHaveProperty("appDataDir");
  expect(t.sent()?.settings).toEqual(Object.fromEntries(Object.entries({
    unread: true, interval: false, unreadThreshold: 1, intervalThreshold: 50, customThresholds: true, model: "sonnet", engine: "claude", prompt: " keep ",
  }).map(([key, value]) => [name + "." + key, value])));
  expect(readFileSync(t.target, "utf8")).toBe(cache);
  expect(readFileSync(join(t.root, "catchup-summaries.json"), "utf8")).toBe(cache);
  expect(JSON.parse(readFileSync(join(t.root, "settings.json"), "utf8"))).toEqual(legacy);
});

it("keeps newer cache, scoped storage and explicit preferences including false, and never reapplies after restart", async () => {
  const t = setup();
  mkdirSync(t.dir, { recursive: true });
  writeFileSync(t.target, '{"newer":{}}');
  writeFileSync(join(t.dir, "storage.json"), '{"migrated":true,"custom":12}');
  t.plugins.registry.set(name, name + ".unread", false);
  await t.plugins.start();
  expect(t.sent()?.settings[name + ".unread"]).toBe(false);
  expect(readFileSync(t.target, "utf8")).toBe('{"newer":{}}');
  expect(readFileSync(join(t.dir, "storage.json"), "utf8")).toBe('{"migrated":true,"custom":12}');
  rmSync(t.target); // An intentional removal after the completed upgrade.
  await t.make().start();
  expect(existsSync(t.target)).toBe(false);
});

it("waits for both enablement and the running-code grant", async () => {
  const t = setup();
  t.plugins.registry.setEnabled(name, false);
  await t.plugins.start();
  expect(existsSync(t.target)).toBe(false);
  expect(t.sent()).toBeUndefined();
  t.grant(false);
  t.plugins.registry.setEnabled(name, true);
  expect(existsSync(t.target)).toBe(false);
  t.grant(true); t.plugins.rowsChanged();
  expect(readFileSync(t.target, "utf8")).toBe(cache);
});

it.each(["local", "modified"])("does not import into an unverified %s package", async kind => {
  const t = setup(kind !== "local");
  if (kind === "modified") writeFileSync(join(t.folder, "host.mjs"), "// edited");
  await t.plugins.start();
  expect(existsSync(t.target)).toBe(false);
  expect(t.sent()?.settings[name + ".model"]).not.toBe("sonnet");
});

it.each(["no snapshot", "no revision", "different snapshot"])("skips only the data upgrade with %s, then retries on a matching dispatch", async kind => {
  const t = setup();
  const registry = t.plugins.registry;
  const revision = folderHash(t.folder);
  const dispatch = kind === "no snapshot" ? t.make(false) : t.plugins;
  if (kind === "no revision") registry.noteInstalled(name, t.source);
  if (kind === "different snapshot") {
    // Restore the official library contents after snapshot capture. The registry's ordinary
    // install checks now pass, while the actual host spec still names the other snapshot.
    const asset = join(t.folder, "extra.txt");
    writeFileSync(asset, "unofficial");
    dispatch.options.mayRunServerPart = () => {
      rmSync(asset, { force: true });
      return true;
    };
  }
  await dispatch.start();
  const spec = t.sent();
  expect(spec?.name).toBe(name);
  if (kind === "different snapshot") {
    expect(folderHash(t.folder)).toBe(revision);
    expect(folderHash(spec!.dir!)).not.toBe(revision);
    expect(registry.acceptsMigratedInstall(name, revision)).toBe(true);
  }
  expect(existsSync(t.target)).toBe(false);
  expect(spec?.settings[name + ".model"]).not.toBe("sonnet");
  const state = JSON.parse(readFileSync(join(t.root, "plugins.json"), "utf8"));
  expect(state.catchupDataUpgraded).toBeUndefined();
  expect(state.settings[name]).toBeUndefined();
  expect(readFileSync(join(t.root, "catchup-summaries.json"), "utf8")).toBe(cache);
  if (kind === "no revision") registry.noteInstalled(name, t.source, revision);
  await t.make().start();
  expect(readFileSync(t.target, "utf8")).toBe(cache);
  expect(t.sent()?.settings[name + ".model"]).toBe("sonnet");
});

it("restarts after the cache copy and a failed settings read without overwriting intervening data", async () => {
  const t = setup();
  writeFileSync(join(t.root, "settings.json"), "{");
  await t.plugins.start();
  expect(t.sent()).toBeUndefined();
  expect(readFileSync(t.target, "utf8")).toBe(cache);
  writeFileSync(t.target, '{"newer":{}}');
  writeFileSync(join(t.root, "settings.json"), JSON.stringify(legacy));
  await t.make().start();
  expect(readFileSync(t.target, "utf8")).toBe('{"newer":{}}');
  expect(t.sent()?.settings[name + ".model"]).toBe("sonnet");
});

it.each(["parent", "folder", "destination", "source", "hardlink", "settings"])("rejects a linked %s and leaves outside data intact", async kind => {
  const t = setup();
  const outside = tempDir("catchup-outside"); dirs.push(outside);
  const file = join(outside, "secret");
  writeFileSync(file, '{"secret":true}');
  if (kind === "parent") symlinkSync(outside, join(t.root, "plugin-data"));
  else if (kind === "folder") { mkdirSync(join(t.root, "plugin-data")); symlinkSync(outside, t.dir); }
  else if (kind === "destination") { mkdirSync(t.dir, { recursive: true }); symlinkSync(file, t.target); }
  else {
    const source = join(t.root, kind === "settings" ? "settings.json" : "catchup-summaries.json");
    rmSync(source);
    if (kind === "hardlink") linkSync(file, source);
    else symlinkSync(file, source);
  }
  await t.plugins.start();
  expect(t.sent()).toBeUndefined();
  expect(readFileSync(file, "utf8")).toBe('{"secret":true}');
  expect(existsSync(join(outside, "summaries.json"))).toBe(false);
  expect(existsSync(join(outside, name))).toBe(false);
});
