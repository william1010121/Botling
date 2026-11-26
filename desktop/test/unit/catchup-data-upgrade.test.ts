import { constants, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Plugins, type PluginWorld } from "../../src/core/plugins";
import { catchupUpgrade } from "../../src/core/plugins/catchup-upgrade";
import { folderHash, OFFICIAL } from "../../src/core/plugins/catalog";
import { PluginHostClient } from "../../src/core/plugins/host-client";
import { tempDir } from "../helpers";

// The hook runs synchronously at the actual I/O boundary. All other operations use
// the real filesystem, including the competing writer and the destination publication.
interface FileHooks {
  afterRead?(value: string | Buffer): void;
  beforeLink?(destination: import("node:fs").PathLike): void;
  beforeSync?(fd: number): void;
  differentInode?(fd: number, ino: number | bigint): boolean;
  otherFolder?: string;
  canonicalPath?(path: string): string;
}
const io = vi.hoisted((): FileHooks => ({}));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs,
    openSync: vi.fn(fs.openSync),
    writeFileSync: vi.fn(fs.writeFileSync),
    readFileSync(...args: Parameters<typeof fs.readFileSync>) {
      const value = fs.readFileSync(...args);
      io.afterRead?.(value);
      return value;
    },
    fstatSync(...args: Parameters<typeof fs.fstatSync>) {
      const stat = fs.fstatSync(...args);
      if (io.differentInode?.(args[0], stat.ino)) return Object.assign(stat, { ino: -1 });
      return stat;
    },
    lstatSync(...args: Parameters<typeof fs.lstatSync>) {
      const stat = fs.lstatSync(...args);
      if (stat && io.otherFolder === args[0]) return Object.assign(stat, { ino: -1 });
      return stat;
    },
    fsyncSync(fd: number) {
      io.beforeSync?.(fd);
      fs.fsyncSync(fd);
    },
    realpathSync: Object.assign((...args: Parameters<typeof fs.realpathSync>) => fs.realpathSync(...args), {
      native(...args: Parameters<typeof fs.realpathSync.native>) {
        const path = fs.realpathSync.native(...args);
        return typeof path === "string" ? io.canonicalPath?.(path) ?? path : path;
      },
    }),
    linkSync(...args: Parameters<typeof fs.linkSync>) {
      io.beforeLink?.(args[1]);
      return fs.linkSync(...args);
    },
  };
});

const name = "botling.catchup";
const cache = JSON.stringify({ "m1-m2-en": { bullets: ["first"], date: 800000000, model: "old", requestedBy: "user" } });
const legacy = { catchUpEnabledChoice: true, intervalSummaryEnabledChoice: false, catchUpThresholdChoice: 0,
  intervalSummaryThresholdChoice: 77, catchUpModelChoice: " sonnet ", catchUpModelEngine: "claude", summaryPromptChoice: " keep ", unrelated: "private" };
const dirs: string[] = [];
afterEach(() => {
  for (const key of Object.keys(io) as (keyof FileHooks)[]) delete io[key];
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(official = true, declared = ["unread", "interval", "unreadThreshold", "intervalThreshold", "customThresholds", "model", "engine", "prompt"]) {
  const root = tempDir("catchup-upgrade"); dirs.push(root);
  const folder = join(root, "plugins", name), dir = join(root, "plugin-data", name);
  mkdirSync(folder, { recursive: true });
  const settings = Object.fromEntries(declared.map(key =>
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

it("requests O_NOFOLLOW when opening each legacy source", () => {
  const t = setup();
  const opens = vi.mocked(openSync).mockClear();
  catchupUpgrade(t.root);
  for (const file of ["catchup-summaries.json", "settings.json"]) {
    const flags = opens.mock.calls.filter(([path]) => path === join(t.root, file)).map(([, flags]) => flags);
    expect(flags).toHaveLength(1);
    expect(Number(flags[0]) & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
  }
});

it("opens no staging file when the storage directory resolves elsewhere", () => {
  const t = setup();
  io.canonicalPath = path => path === t.dir ? t.root : path;
  const opens = vi.mocked(openSync).mockClear();
  expect(() => catchupUpgrade(t.root)).toThrow("Unexpected storage folder");
  expect(opens.mock.calls.filter(([path]) => dirname(String(path)) === t.dir)).toHaveLength(0);
});

it("writes nothing when the first identity check of the staging descriptor fails", () => {
  const t = setup();
  const writes = vi.mocked(writeFileSync).mockClear();
  // The only descriptor opened inside the destination folder belongs to the staged cache.
  const opens = vi.mocked(openSync).mockClear();
  let rejected = false;
  io.differentInode = fd => {
    const stage = opens.mock.calls.findIndex(([path]) => dirname(String(path)) === t.dir);
    if (stage < 0 || opens.mock.results[stage]?.value !== fd) return false;
    rejected = true;
    return true;
  };
  expect(() => catchupUpgrade(t.root)).toThrow("Unexpected staging file");
  expect(rejected).toBe(true);
  expect(writes).not.toHaveBeenCalled();
});

it("delivers only declared settings in the first host spec of a partial manifest", async () => {
  const t = setup(true, ["unread", "model"]);
  await t.plugins.start();
  expect(t.sent()?.settings).toEqual({ [name + ".unread"]: true, [name + ".model"]: "sonnet" });
  expect(readFileSync(t.target, "utf8")).toBe(cache);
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

it.each([false, true])("keeps the entire cache published after the source read (interrupt settings: %s)", async interrupted => {
  const t = setup();
  const newer = JSON.stringify({ "next-range-en": { bullets: ["newer", "完整摘要"], date: 800000001, model: "new" } }, null, 2) + "\n";
  const state = join(t.root, "plugins.json");
  const initialState = readFileSync(state, "utf8");
  if (interrupted) writeFileSync(join(t.root, "settings.json"), "{");
  let published = false;
  io.afterRead = value => {
    if (value !== cache) return;
    io.afterRead = undefined;
    mkdirSync(t.dir, { recursive: true });
    writeFileSync(t.target, newer, { flag: "wx" });
    published = true;
  };
  await t.plugins.start();
  expect(published).toBe(true);
  if (interrupted) {
    expect(t.sent()).toBeUndefined();
    expect(readFileSync(state, "utf8")).toBe(initialState);
  } else {
    expect(t.sent()?.settings[name + ".model"]).toBe("sonnet");
    expect(JSON.parse(readFileSync(state, "utf8")).catchupDataUpgraded).toBe(true);
  }
  expect(readFileSync(t.target)).toEqual(Buffer.from(newer));
  expect(readdirSync(t.dir)).toEqual(["summaries.json"]);

  writeFileSync(join(t.root, "settings.json"), JSON.stringify(legacy));
  await t.make().start();
  expect(readFileSync(t.target, "utf8")).toBe(newer);
  expect(readFileSync(join(t.root, "catchup-summaries.json"), "utf8")).toBe(cache);
  expect(JSON.parse(readFileSync(state, "utf8")).catchupDataUpgraded).toBe(true);
  expect(t.sent()?.settings[name + ".model"]).toBe("sonnet");
});

it("holds dispatch on a publication I/O error and retries from the unchanged legacy files", async () => {
  const t = setup();
  const state = join(t.root, "plugins.json");
  const initialState = readFileSync(state, "utf8");
  io.beforeLink = destination => {
    if (destination !== t.target) return;
    throw Object.assign(new Error("fixture publication failure"), { code: "EIO" });
  };
  await t.plugins.start();
  expect(t.sent()).toBeUndefined();
  expect(readFileSync(state, "utf8")).toBe(initialState);
  expect(readFileSync(join(t.root, "catchup-summaries.json"), "utf8")).toBe(cache);
  expect(JSON.parse(readFileSync(join(t.root, "settings.json"), "utf8"))).toEqual(legacy);
  expect(readdirSync(t.dir)).toEqual([]);

  io.beforeLink = undefined;
  await t.make().start();
  expect(readFileSync(t.target, "utf8")).toBe(cache);
  expect(JSON.parse(readFileSync(state, "utf8")).catchupDataUpgraded).toBe(true);
  expect(t.sent()?.settings[name + ".model"]).toBe("sonnet");
});

it.each(["source identity", "invalid cache", "stage identity", "fsync error", "cleanup folder", "replaced folder", "directory conflict"])(
  "preserves source data and retries after %s", async failure => {
    const t = setup();
    const source = join(t.root, "catchup-summaries.json");
    const state = join(t.root, "plugins.json");
    const initialState = readFileSync(state, "utf8");
    const original = failure === "invalid cache" ? "[]" : cache;
    writeFileSync(source, original);
    const sourceInode = statSync(source).ino;
    let injected = false;
    if (failure === "source identity") {
      io.differentInode = (_fd, ino) => ino === sourceInode;
    } else if (failure === "stage identity" || failure === "fsync error") {
      io.beforeSync = stagedFd => {
        injected = true;
        if (failure === "fsync error") throw Object.assign(new Error("fixture sync failure"), { code: "EIO" });
        // Subsequent fstats of the staged descriptor report another identity.
        io.differentInode = fd => fd === stagedFd;
      };
    } else if (failure === "cleanup folder" || failure === "replaced folder") {
      io.beforeLink = destination => {
        if (destination !== t.target) return;
        if (failure === "replaced folder") io.otherFolder = t.dir;
        else io.canonicalPath = path => path === t.dir ? t.root : path;
        injected = true;
        throw Object.assign(new Error("fixture publication failure"), { code: "EIO" });
      };
    } else if (failure === "directory conflict") {
      io.beforeLink = destination => {
        if (destination === t.target) { mkdirSync(t.target); injected = true; }
      };
    }
    await t.plugins.start();
    expect(t.sent()).toBeUndefined();
    expect(readFileSync(state, "utf8")).toBe(initialState);
    expect(readFileSync(source, "utf8")).toBe(original);
    expect(JSON.parse(readFileSync(join(t.root, "settings.json"), "utf8"))).toEqual(legacy);
    if (failure !== "invalid cache" && failure !== "source identity") expect(injected).toBe(true);
    if (failure === "directory conflict") {
      expect(statSync(t.target).isDirectory()).toBe(true);
      rmSync(t.target, { recursive: true });
    } else expect(existsSync(t.target)).toBe(false);
    if (failure === "cleanup folder" || failure === "replaced folder" || failure === "stage identity") {
      // An unverified path is left alone even during cleanup.
      const staged = readdirSync(t.dir);
      expect(staged).toHaveLength(1);
      expect(readFileSync(join(t.dir, staged[0]!), "utf8")).toBe(cache);
    }
    for (const key of Object.keys(io) as (keyof FileHooks)[]) delete io[key];
    if (failure === "invalid cache") writeFileSync(source, cache);
    await t.make().start();
    expect(readFileSync(t.target, "utf8")).toBe(cache);
    expect(JSON.parse(readFileSync(state, "utf8")).catchupDataUpgraded).toBe(true);
    expect(t.sent()?.settings[name + ".model"]).toBe("sonnet");
  },
);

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
