// Card R04 (design P): the satellite registry on the primary. A real server.db in a temp folder (migration v19, the
// store's writer), a fake host for the switch and the satellite-side lookups; the last block sends the `satellites.*`
// contract commands to an in-process botlingd over its local socket (a `req` for the list, `cmd` slots for the writes),
// with the switch in a temp settings.json.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { applySetting, readSettings, satellitesSwitchOn, settingsView } from "../../src/core/settings";
import { Command, CommandTypeEnum, SATELLITE_COMMAND_TYPES } from "../../src/contract";
import type { Message, MessageOf, Slot } from "../../src/protocol";
import { commandScope } from "../../src/protocol/scopes";
import { Botlingd } from "../../src/server/botlingd";
import { COMMAND_ROUTES } from "../../src/server/intents";
import {
  FOLDER_KEY, MAX_FOLDERS, MAX_SATELLITES, SatelliteRegistry, SatelliteRegistryError, satelliteRegistry, type SatelliteRegistryHost,
} from "../../src/server/satellites";
import { DURABLE_TABLES, openServerStore, type Db, type ServerStore } from "../../src/server/store";
import { botlingdEnv, ScriptClient, testRoot } from "../botlingd-harness";
import { desktop } from "../helpers";

const dirs: string[] = [];
const stores: ServerStore[] = [];
const readers: Db[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
  for (const reader of readers.splice(0)) reader.close();
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One read connection per store, closed before the store (as botlingd's hub.reader()). */
function readerOf(store: ServerStore): () => Db {
  const reader = store.openReader();
  readers.push(reader);
  return () => reader;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "botling-satellites-"));
  dirs.push(dir);
  return dir;
}

interface Fake {
  on: boolean;
  /** Satellite path → real path; a missing key throws (no such folder). */
  real: Map<string, string>;
  /** Runs while a folder is being resolved (between the check and the write). */
  during?: () => Promise<void> | void;
  /** Runs when a write is handed to the store, before its transaction. */
  beforeWrite?: () => void;
  asked: string[];
  /** What the satellite answers for its data folder and ~/.ssh (a function: throws or answers anything). */
  guarded: () => readonly unknown[];
}

async function setup(dir = tempDir()): Promise<{ store: ServerStore; fake: Fake; registry: SatelliteRegistry; dir: string }> {
  const store = await openServerStore(dir, { compaction: false });
  stores.push(store);
  const fake: Fake = { on: true, real: new Map(), asked: [], guarded: () => ["/home/u/.botling", "/home/u/.ssh"] };
  let clock = 1_000;
  const host: SatelliteRegistryHost = {
    submit: (command) => { fake.beforeWrite?.(); return store.submit((tx) => command(tx)); },
    reader: readerOf(store),
    switchOn: () => fake.on,
    realFolder: async (alias, path) => {
      fake.asked.push(`${alias}:${path}`);
      await fake.during?.();
      const real = fake.real.get(path);
      if (real === undefined) throw new Error(`realpath: ${path}: No such file or directory`);
      return real;
    },
    protectedFolders: async () => fake.guarded() as readonly string[],
    now: () => ++clock,
  };
  return { store, fake, registry: new SatelliteRegistry(host), dir };
}

async function refusal(promise: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof promise === "function" ? promise() : promise);
  } catch (error) {
    if (error instanceof SatelliteRegistryError) return error.code;
    throw error;
  }
  throw new Error("expected a refusal");
}

const rowCount = (store: ServerStore) => {
  const db = store.openReader();
  try { return Number(db.prepare("SELECT COUNT(*) AS n FROM satellites").get()!.n); } finally { db.close(); }
};

describe("satellite registry (R04)", () => {
  it("with the switch off: add / rename / set folders / setup are refused, nothing is offered; list and remove still work", async () => {
    const { registry, fake, store } = await setup();
    const box = await registry.add({ alias: "buildbox" });
    fake.real.set("/home/u/api", "/home/u/api");
    await registry.setFolders(box.id, [{ label: "api", path: "/home/u/api" }]);
    await registry.recordSetup(box.id, "4.0.0+abc");
    expect(registry.active().map((s) => s.id)).toEqual([box.id]);
    fake.on = false;
    fake.asked.length = 0;
    expect(await refusal(registry.add({ alias: "other" }))).toBe("forbidden");
    expect(await refusal(registry.rename(box.id, "x"))).toBe("forbidden");
    expect(await refusal(registry.setFolders(box.id, [{ label: "api", path: "/home/u/api" }]))).toBe("forbidden");
    expect(fake.asked).toEqual([]);
    expect(await refusal(registry.recordSetup(box.id, "4.0.0+def"))).toBe("forbidden");
    expect(registry.active()).toEqual([]);
    expect(rowCount(store)).toBe(1);
    expect(registry.list()).toEqual([expect.objectContaining({ id: box.id, name: "buildbox", bundle: "4.0.0+abc", state: "ready" })]);
    expect((await registry.remove(box.id)).state).toBe("gone");
    expect(registry.list()).toEqual([]);
  });

  it("a switch that throws is off", async () => {
    const { store } = await setup();
    const registry = new SatelliteRegistry({
      submit: (command) => store.submit((tx) => command(tx)), reader: readerOf(store),
      switchOn: () => { throw new Error("settings unreadable"); }, realFolder: async (_a, p) => p, protectedFolders: async () => ["/h/.ssh"], now: () => 1,
    });
    expect(await refusal(registry.add({ alias: "buildbox" }))).toBe("forbidden");
    expect(registry.active()).toEqual([]);
  });

  it("the switch is read again inside the write, after the folder lookup's await (CS-02)", async () => {
    const { registry, fake, store } = await setup();
    const box = await registry.add({ alias: "buildbox" });
    fake.real.set("/home/u/api", "/home/u/api");
    fake.during = () => { fake.on = false; };
    expect(await refusal(registry.setFolders(box.id, [{ label: "api", path: "/home/u/api" }]))).toBe("forbidden");
    fake.on = true;
    fake.during = undefined;
    expect(registry.resolve(box.id)!.folders).toEqual([]);
    expect(rowCount(store)).toBe(1);
  });

  it("every write checks the switch again inside its transaction (turned off after the entry check)", async () => {
    const { registry, fake, store } = await setup();
    const box = await registry.add({ alias: "buildbox" });
    fake.beforeWrite = () => { fake.on = false; };
    const writes: Array<() => Promise<unknown>> = [
      () => registry.add({ alias: "gpu" }), () => registry.rename(box.id, "renamed"), () => registry.recordSetup(box.id, "4.0.0+abc"),
    ];
    for (const write of writes) {
      fake.on = true;
      expect(await refusal(write())).toBe("forbidden");
    }
    fake.on = true;
    fake.beforeWrite = undefined;
    expect(registry.list()).toEqual([expect.objectContaining({ id: box.id, name: "buildbox", state: "setup", bundle: null })]);
    expect(rowCount(store)).toBe(1);
  });

  it("a satellite removed while its folders were being resolved is not written (CS-02)", async () => {
    const { registry, fake } = await setup();
    const box = await registry.add({ alias: "buildbox" });
    fake.real.set("/home/u/api", "/home/u/api");
    fake.during = async () => { fake.during = undefined; await registry.remove(box.id); };
    expect(await refusal(registry.setFolders(box.id, [{ label: "api", path: "/home/u/api" }]))).toBe("not_found");
    expect(registry.resolve(box.id)).toMatchObject({ state: "gone", folders: [] });
  });

  it("folder ids and labels pass /^[A-Za-z0-9_-]{1,64}$/: '.', '..', '/', '' and 65 characters fail (L-006)", async () => {
    const { registry, fake } = await setup();
    const box = await registry.add({ alias: "buildbox" });
    fake.real.set("/srv/a", "/srv/a");
    for (const bad of [".", "..", "a/b", "", "a.b", "x".repeat(65), "a b", "é"]) {
      expect(await refusal(registry.setFolders(box.id, [{ label: bad, path: "/srv/a" }])), `label ${JSON.stringify(bad)}`).toBe("invalid");
      expect(await refusal(registry.setFolders(box.id, [{ id: bad, label: "ok", path: "/srv/a" }])), `id ${JSON.stringify(bad)}`).toBe("invalid");
    }
    expect(FOLDER_KEY.test("x".repeat(64))).toBe(true);
    await registry.setFolders(box.id, [{ id: "x".repeat(64), label: "y".repeat(64), path: "/srv/a" }]);
    expect(registry.resolve(box.id)!.folders).toEqual([{ id: "x".repeat(64), label: "y".repeat(64), path: "/srv/a" }]);
    expect(fake.asked.every((entry) => entry === "buildbox:/srv/a")).toBe(true);
  });

  it("'constructor' and '__proto__' are ordinary keys: labels, ids and names round-trip; never resolve as built-ins (CS-01)", async () => {
    const { registry, fake } = await setup();
    expect(registry.resolve("constructor")).toBeNull();
    expect(registry.resolve("__proto__")).toBeNull();
    expect(registry.resolve("toString")).toBeNull();
    const box = await registry.add({ alias: "constructor", name: "constructor" });
    fake.real.set("/srv/a", "/srv/a").set("/srv/b", "/srv/b");
    const first = await registry.setFolders(box.id, [{ label: "__proto__", path: "/srv/a" }, { id: "constructor", label: "toString", path: "/srv/b" }]);
    expect(first.folders[1]).toEqual({ id: "constructor", label: "toString", path: "/srv/b" });
    const again = await registry.setFolders(box.id, [{ label: "__proto__", path: "/srv/a" }, { label: "constructor", path: "/srv/b" }]);
    const [proto, ctor] = again.folders;
    expect(proto).toMatchObject({ label: "__proto__", path: "/srv/a" });
    expect(proto!.id).toMatch(FOLDER_KEY);
    // The same label keeps its id; a label that was not there before gets a new one (never Object.prototype's).
    expect(proto!.id).toBe(first.folders[0]!.id);
    expect(ctor!.id).not.toBe("constructor");
    expect(typeof ctor!.id).toBe("string");
    expect(registry.list().map((s) => s.name)).toEqual(["constructor"]);
  });

  it("stores the satellite's real path, and refuses what is not one", async () => {
    const { registry, fake, store } = await setup();
    const box = await registry.add({ alias: "buildbox" });
    fake.real.set("/home/u/link-to-api", "/srv/work/api");
    const saved = await registry.setFolders(box.id, [{ label: "api", path: "/home/u/link-to-api" }]);
    expect(saved.folders).toEqual([{ id: expect.stringMatching(FOLDER_KEY), label: "api", path: "/srv/work/api" }]);
    const db = store.openReader();
    try { expect(JSON.parse(String(db.prepare("SELECT folders FROM satellites WHERE id = ?").get(box.id)!.folders))[0].path).toBe("/srv/work/api"); } finally { db.close(); }
    // The asked path must be absolute before anything runs on the satellite.
    fake.asked.length = 0;
    expect(await refusal(registry.setFolders(box.id, [{ label: "rel", path: "work/api" }]))).toBe("invalid");
    // Review R04: a control character (a newline into the satellite's `realpath` over SSH) is refused before it is asked.
    for (const path of ["/srv/a\nb", "/srv/a\u0000b", "/srv/a\rb", "/srv/a\u007fb", "/srv/a\u001bb"]) {
      fake.real.set(path, "/srv/a");
      expect(await refusal(registry.setFolders(box.id, [{ label: "ctl", path }])), JSON.stringify(path)).toBe("invalid");
    }
    expect(fake.asked).toEqual([]);
    // What the satellite answers is checked too.
    for (const [answer, why] of [["work/api", "relative"], ["/", "the whole disk"], ["/srv/../etc", "not normalized"], ["/srv/a/", "trailing /"], ["/srv/a\nb", "control"], ["", "empty"]] as const) {
      fake.real.set("/ask", answer);
      expect(await refusal(registry.setFolders(box.id, [{ label: "x", path: "/ask" }])), why).toBe("invalid");
    }
    // A folder that does not exist there, and two labels for one real folder.
    expect(await refusal(registry.setFolders(box.id, [{ label: "gone", path: "/nope" }]))).toBe("invalid");
    fake.real.set("/home/u/api", "/srv/work/api");
    expect(await refusal(registry.setFolders(box.id, [{ label: "a", path: "/home/u/link-to-api" }, { label: "b", path: "/home/u/api" }]))).toBe("invalid");
    // Labels are unique without regard to case (a place is typed by hand); ids are unique.
    fake.real.set("/srv/x", "/srv/x").set("/srv/y", "/srv/y");
    expect(await refusal(registry.setFolders(box.id, [{ label: "Api", path: "/srv/x" }, { label: "api", path: "/srv/y" }]))).toBe("invalid");
    // With distinct ids given, only the label rule can refuse (no id reused from the stored "api").
    expect(await refusal(registry.setFolders(box.id, [{ id: "f1", label: "Docs", path: "/srv/x" }, { id: "f2", label: "docs", path: "/srv/y" }]))).toBe("invalid");
    expect(await refusal(registry.setFolders(box.id, [{ id: "f1", label: "a", path: "/srv/x" }, { id: "f1", label: "b", path: "/srv/y" }]))).toBe("invalid");
    expect(await refusal(registry.setFolders(box.id, Array.from({ length: MAX_FOLDERS + 1 }, (_, i) => ({ label: `l${i}`, path: "/srv/x" }))))).toBe("invalid");
    expect(registry.resolve(box.id)!.folders.map((f) => f.path)).toEqual(["/srv/work/api"]);
  });

  it("refuses a folder that is, holds or lies inside the satellite's data folder or ~/.ssh; a failed lookup refuses", async () => {
    const { registry, fake } = await setup();
    const box = await registry.add({ alias: "buildbox" });
    for (const path of ["/home/u/.ssh", "/home/u/.botling", "/home/u", "/home", "/home/u/.botling/app-1", "/home/u/.ssh/keys"]) fake.real.set(path, path);
    for (const path of ["/home/u/.ssh", "/home/u/.botling", "/home/u", "/home", "/home/u/.botling/app-1", "/home/u/.ssh/keys"]) {
      expect(await refusal(registry.setFolders(box.id, [{ label: "x", path }])), path).toBe("invalid");
    }
    // Through a link: the real path counts.
    fake.real.set("/work/keys", "/home/u/.ssh");
    expect(await refusal(registry.setFolders(box.id, [{ label: "x", path: "/work/keys" }]))).toBe("invalid");
    // A name that only starts the same is another folder.
    fake.real.set("/home/u/.sshx", "/home/u/.sshx").set("/home/u/.botling2", "/home/u/.botling2");
    await registry.setFolders(box.id, [{ label: "a", path: "/home/u/.sshx" }, { label: "b", path: "/home/u/.botling2" }]);
    expect(registry.resolve(box.id)!.folders.map((f) => f.path)).toEqual(["/home/u/.sshx", "/home/u/.botling2"]);
    for (const answer of [() => { throw new Error("ssh: connection refused"); }, () => [], () => ["relative/.ssh"], () => ["/"], () => [42]]) {
      fake.guarded = answer;
      expect(await refusal(registry.setFolders(box.id, [{ label: "a", path: "/home/u/.sshx" }]))).toBe("unavailable");
    }
    expect(registry.resolve(box.id)!.folders).toHaveLength(2);
  });

  it("the SSH alias and the name are checked: a leading '-' and an option-like alias fail; names are plain words, unique without regard to case", async () => {
    const { registry, store } = await setup();
    for (const alias of ["-oProxyCommand=sh", "-", "a b", "a;b", "", "x".repeat(256)]) expect(await refusal(registry.add({ alias })), alias).toBe("invalid");
    for (const name of [".", "..", "a/b", "a b", "a.b", "", "x".repeat(65), "é"]) expect(await refusal(registry.add({ alias: "ok", name })), name).toBe("invalid");
    expect(await refusal(registry.add({ alias: "box.lan" }))).toBe("invalid");
    expect((await registry.add({ alias: "box.lan", name: "lan" })).name).toBe("lan");
    // An alias that is not a valid name needs a name.
    expect(await refusal(registry.add({ alias: ".hidden" }))).toBe("invalid");
    const box = await registry.add({ alias: "buildbox", name: "Build" });
    expect(await refusal(registry.add({ alias: "buildbox", name: "Other" }))).toBe("conflict");
    expect(await refusal(registry.add({ alias: "gpu", name: "build" }))).toBe("conflict");
    const gpu = await registry.add({ alias: "gpu" });
    expect(await refusal(registry.rename(gpu.id, "BUILD"))).toBe("conflict");
    expect((await registry.rename(gpu.id, "gpu2")).name).toBe("gpu2");
    expect(await refusal(registry.rename("nope", "x"))).toBe("not_found");
    expect(await refusal(registry.rename("../x", "x"))).toBe("invalid");
    expect(registry.list().map((s) => [s.alias, s.name])).toEqual([["box.lan", "lan"], ["buildbox", "Build"], ["gpu", "gpu2"]]);
    expect(rowCount(store)).toBe(3);
    expect(box.state).toBe("setup");
  });

  it("at most 63 live satellites (welcome.servers holds 64, this machine included); a removed one frees its place", async () => {
    const { registry, store } = await setup();
    await store.submit((tx) => {
      const insert = tx.prepare("INSERT INTO satellites (id, alias, name, folders, bundle, state, addedAt, setupAt, removedAt) VALUES (?, ?, ?, '[]', NULL, 'setup', ?, NULL, NULL)");
      for (let i = 0; i < MAX_SATELLITES; i++) insert.run(`s${i}`, `box${i}`, `box${i}`, i);
    });
    expect(registry.list()).toHaveLength(MAX_SATELLITES);
    expect(await refusal(registry.add({ alias: "onemore" }))).toBe("conflict");
    await registry.remove("s0");
    expect((await registry.add({ alias: "onemore" })).state).toBe("setup");
    expect(registry.list()).toHaveLength(MAX_SATELLITES);
  });

  it("removing a satellite that pending tasks name keeps them resolvable: they find it `gone`, with its folders", async () => {
    const { registry, fake } = await setup();
    const box = await registry.add({ alias: "buildbox" });
    fake.real.set("/srv/api", "/srv/api");
    const withFolders = await registry.setFolders(box.id, [{ label: "api", path: "/srv/api" }]);
    await registry.recordSetup(box.id, "4.0.0+abc");
    // A pending task holds the satellite id and the folder id.
    const task = { satellite: box.id, folder: withFolders.folders[0]!.id };
    const removed = await registry.remove(task.satellite);
    expect(removed.state).toBe("gone");
    const found = registry.resolve(task.satellite)!;
    expect(found).toMatchObject({ id: box.id, state: "gone", name: "buildbox" });
    expect(found.removedAt).toEqual(expect.any(Number));
    expect(found.folders.find((f) => f.id === task.folder)?.label).toBe("api");
    expect(registry.list()).toEqual([]);
    expect(registry.active()).toEqual([]);
    // Removed once: a second removal, a rename or new folders find no such satellite.
    expect(await refusal(registry.remove(box.id))).toBe("not_found");
    expect(await refusal(registry.rename(box.id, "x"))).toBe("not_found");
    expect(await refusal(registry.setFolders(box.id, []))).toBe("not_found");
    expect(await refusal(registry.recordSetup(box.id, "4.0.0+abc"))).toBe("not_found");
    // The same machine can be added again: a new id; the old task still finds the old one gone.
    const again = await registry.add({ alias: "buildbox" });
    expect(again.id).not.toBe(box.id);
    expect(registry.resolve(task.satellite)!.state).toBe("gone");
    expect(registry.list().map((s) => s.id)).toEqual([again.id]);
  });

  it("is read back from disk by a store opened again (L-034), and the table is durable (flushed)", async () => {
    const dir = tempDir();
    const first = await setup(dir);
    const box = await first.registry.add({ alias: "buildbox", name: "box" });
    first.fake.real.set("/srv/api", "/srv/api");
    await first.registry.setFolders(box.id, [{ label: "api", path: "/srv/api" }]);
    await first.registry.recordSetup(box.id, "4.0.0+abc");
    for (const reader of readers.splice(0)) reader.close();
    await first.store.close();
    stores.splice(stores.indexOf(first.store), 1);
    const second = await setup(dir);
    expect(second.store.migrated).toEqual([]);
    expect(second.registry.list()).toEqual([expect.objectContaining({
      id: box.id, alias: "buildbox", name: "box", state: "ready", bundle: "4.0.0+abc", folders: [expect.objectContaining({ label: "api", path: "/srv/api" })],
    })]);
    expect(DURABLE_TABLES).toContain("satellites");
  });

  it("a damaged row is shown as corrupt, never offered, and can be repaired or removed", async () => {
    const { registry, fake, store } = await setup();
    const box = await registry.add({ alias: "buildbox" });
    const other = await registry.add({ alias: "gpu" });
    fake.real.set("/srv/api", "/srv/api");
    await registry.setFolders(box.id, [{ label: "api", path: "/srv/api" }]);
    await registry.recordSetup(box.id, "4.0.0+abc");
    await registry.recordSetup(other.id, "4.0.0+abc");
    const damage = (id: string, sql: string) => store.submit((tx) => { tx.prepare(sql).run(id); });
    for (const sql of [
      "UPDATE satellites SET folders = '{not json' WHERE id = ?",
      "UPDATE satellites SET folders = '[{\"id\":\"..\",\"label\":\"api\",\"path\":\"/srv/api\"}]' WHERE id = ?",
      "UPDATE satellites SET folders = '[{\"id\":\"a\",\"label\":\"api\",\"path\":\"relative\"}]' WHERE id = ?",
      "UPDATE satellites SET folders = '[{\"id\":\"a\",\"label\":\"api\",\"path\":\"/srv/api\",\"extra\":1}]' WHERE id = ?",
      "UPDATE satellites SET folders = '{\"__proto__\":[]}' WHERE id = ?",
    ]) {
      await damage(box.id, sql);
      const seen = registry.list().find((s) => s.id === box.id)!;
      expect(seen, sql).toMatchObject({ corrupt: true, folders: [] });
      expect(registry.active().map((s) => s.id), sql).toEqual([other.id]);
      expect(await refusal(registry.recordSetup(box.id, "4.0.0+def")), sql).toBe("conflict");
    }
    // Repaired by setting its folders again.
    const repaired = await registry.setFolders(box.id, [{ label: "api", path: "/srv/api" }]);
    expect(repaired.corrupt).toBeUndefined();
    await registry.recordSetup(box.id, "4.0.0+def");
    expect(registry.active().map((s) => s.id).sort()).toEqual([box.id, other.id].sort());
    // An unknown state: corrupt, not offered; removing it works.
    await damage(other.id, "UPDATE satellites SET state = 'live' WHERE id = ?");
    expect(registry.list().find((s) => s.id === other.id)).toMatchObject({ corrupt: true, state: "setup" });
    expect(registry.active().map((s) => s.id)).toEqual([box.id]);
    expect((await registry.remove(other.id)).state).toBe("gone");
    // A damaged alias is never handed to ssh.
    await damage(box.id, "UPDATE satellites SET alias = '-oProxyCommand=x' WHERE id = ?");
    fake.asked.length = 0;
    expect(await refusal(registry.setFolders(box.id, [{ label: "api", path: "/srv/api" }]))).toBe("conflict");
    expect(fake.asked).toEqual([]);
    expect(registry.active()).toEqual([]);
  });
});

describe("the experimental switch (settings.json experimentalSatellites)", () => {
  it("is off by default, on only for a literal true, and a machine setting (the local window only)", () => {
    expect(satellitesSwitchOn({})).toBe(false);
    for (const value of ["true", 1, null, {}, [true]]) expect(satellitesSwitchOn({ experimentalSatellites: value })).toBe(false);
    expect(satellitesSwitchOn(Object.create({ experimentalSatellites: true }))).toBe(false);
    expect(satellitesSwitchOn({ experimentalSatellites: true })).toBe(true);
    expect(settingsView({}).experimentalSatellites).toBeUndefined();
    const on = applySetting({}, { key: "experimentalSatellites", value: true });
    expect(on.experimentalSatellites).toBe(true);
    expect(settingsView(on).experimentalSatellites).toBe(true);
    expect(Object.hasOwn(applySetting(on, { key: "experimentalSatellites", value: false }), "experimentalSatellites")).toBe(false);
    expect(commandScope({ type: "settings.set", change: { key: "experimentalSatellites", value: true } })).toBe("machine");
  });
  it("keeps the other machine-security settings at the machine scope", () => {
    for (const key of ["claudeBypassPermissions", "codexBypassPermissions", "agyBypassPermissions", "agyAcpPath", "developerMode", "developerProject"] as const) {
      expect(commandScope({ type: "settings.set", change: { key, value: null } as never }), key).toBe("machine");
    }
  });

  it("a missing or damaged settings.json is off (fail closed)", async () => {
    const dir = tempDir();
    const store = await openServerStore(dir, { compaction: false });
    stores.push(store);
    const registry = satelliteRegistry({ dataDir: dir, store, reader: readerOf(store) });
    expect(await refusal(registry.add({ alias: "buildbox" }))).toBe("forbidden");
    writeFileSync(join(dir, "settings.json"), "{\"experimentalSatellites\": tru");
    expect(readSettings(join(dir, "settings.json"))).toEqual({});
    expect(await refusal(registry.add({ alias: "buildbox" }))).toBe("forbidden");
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ experimentalSatellites: true }));
    const box = await registry.add({ alias: "buildbox" });
    // Without the SSH transport no folder is stored unresolved.
    expect(await refusal(registry.setFolders(box.id, [{ label: "api", path: "/srv/api" }]))).toBe("unavailable");
    expect(registry.resolve(box.id)!.folders).toEqual([]);
  });

  it("the contract takes the satellites commands (scope admin, botlingd's own routes) and refuses bad input", () => {
    expect(Command.safeParse({ type: "satellites.add", alias: "buildbox" }).success).toBe(true);
    expect(Command.safeParse({ type: "satellites.setFolders", satelliteId: "s1", folders: [{ label: "api", path: "/srv/api" }] }).success).toBe(true);
    expect(Command.safeParse({ type: "satellites.remove", satelliteId: "s1", force: true }).success).toBe(false);
    expect(Command.safeParse({ type: "satellites.add", alias: "-oProxyCommand=sh" }).success).toBe(false);
    expect(Command.safeParse({ type: "satellites.rename", satelliteId: "s1", name: ".." }).success).toBe(false);
    expect(Command.safeParse({ type: "satellites.setFolders", satelliteId: "s1", folders: [{ label: "..", path: "/a" }] }).success).toBe(false);
    expect(Command.safeParse({ type: "satellites.setFolders", satelliteId: "s1", folders: Array.from({ length: 65 }, (_, i) => ({ label: `a${i}`, path: "/a" })) }).success).toBe(false);
    for (const type of ["satellites.list", "satellites.add", "satellites.rename", "satellites.setFolders", "satellites.remove", "satellites.wake", "satellites.aliases", "satellites.setup", "satellites.retry"] as const) {
      expect(commandScope({ type } as Command), type).toBe("admin");
    }
    // R05: the window's wake hint takes nothing, and changes nothing in server.db.
    expect(Command.safeParse({ type: "satellites.wake" }).success).toBe(true);
    expect(Command.safeParse({ type: "satellites.wake", satelliteId: "s1" }).success).toBe(false);
    expect(COMMAND_ROUTES["satellites.wake"]).toMatchObject({ kind: "legacy", replay: "reserveSlot", risk: "none" });
    expect(COMMAND_ROUTES["satellites.list"].kind).toBe("read");
    // Review R04 (manager decision): no plugin may be granted a satellite command, as no plugin may a peer command.
    expect(SATELLITE_COMMAND_TYPES.length).toBe(11); // R05 satellites.wake; R18 satellites.content.read / .cancel; R19 aliases, setup, retry
    for (const type of SATELLITE_COMMAND_TYPES) expect(CommandTypeEnum.safeParse(type).success, type).toBe(false);
    const grant = { type: "plugin.grant", plugin: "botling.note", codeHash: "sha256:abc", tier: "write", reads: [], requests: ["chat.send"] };
    expect(Command.safeParse(grant).success).toBe(true);
    for (const type of SATELLITE_COMMAND_TYPES) expect(Command.safeParse({ ...grant, requests: ["chat.send", type] }).success, type).toBe(false);
    for (const type of ["satellites.add", "satellites.rename", "satellites.setFolders", "satellites.remove"] as const) {
      expect(COMMAND_ROUTES[type], type).toMatchObject({ kind: "legacy", replay: "reserveSlot" });
    }
  });
});

describe("satellites commands through botlingd's local socket (in-process botlingd, temp data folder)", () => {
  const root = testRoot("satellite-registry");
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const isResult = (slot: Slot) => (m: Message): m is MessageOf<"cmd.result"> => m.t === "cmd.result" && m.slot.n === slot.n && m.slot.originEpoch === slot.originEpoch;

  async function start(dataDir: string, originEpoch: string) {
    const daemon = await Botlingd.start({
      env: botlingdEnv(dataDir, { BOTLING_SERVER_PORT: "off", BOTLING_SERVER_BACKUP_CHECK_MS: "0" }),
      outDir: join(desktop, "out"),
    });
    const client = new ScriptClient("desktop", originEpoch);
    await client.connect(daemon.paths.socket, daemon.token);
    await client.sub(client.srv);
    const srv = await client.wait((m): m is MessageOf<"snap"> => m.t === "snap" && m.stream === client.srv, "srv snap");
    let n = 0;
    /** One `cmd` in its own slot on this server's `srv:` stream; resolves with its outcome. */
    const cmd = async (body: unknown) => {
      const slot: Slot = { origin: "desktop", originEpoch, target: client.srv, n: ++n };
      client.cmd(slot, body, srv.logId);
      return (await client.wait(isResult(slot), JSON.stringify(body))).outcome as { kind: string; result?: { satellite: { id: string; state: string } }; detail?: string };
    };
    return { daemon, client, cmd, stop: async () => { client.close(); await daemon.stop(); } };
  }

  it("refused with the switch off; with it on: add, list, set folders refused without SSH, remove; kept across a restart; remove with it off", async () => {
    const dataDir = join(root, `d${Date.now()}`);
    let running = await start(dataDir, "0123456789abcdef0123456789abcdef");
    cleanups.push(() => running.stop());
    const settings = (on: boolean) => writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ ...readSettings(join(dataDir, "settings.json")), experimentalSatellites: on }));
    const off = await running.cmd({ type: "satellites.add", alias: "buildbox" });
    expect(off).toMatchObject({ kind: "refused" });
    expect(off.detail).toMatch(/forbidden: .*turned off/);
    expect(await running.client.req({ type: "satellites.list" })).toMatchObject({ ok: true, result: { satellites: [] } });
    // R05: the window's wake hint reaches botlingd's supervisors (none run yet).
    expect(await running.cmd({ type: "satellites.wake" })).toMatchObject({ kind: "applied", result: { told: 0 } });
    settings(true);
    const added = await running.cmd({ type: "satellites.add", alias: "buildbox", name: "box" });
    expect(added).toMatchObject({ kind: "applied", result: { satellite: { state: "setup" } } });
    const id = added.result!.satellite.id;
    expect(await running.cmd({ type: "satellites.add", alias: "buildbox", name: "box2" })).toMatchObject({ kind: "refused", detail: expect.stringMatching(/^conflict: /) });
    expect(await running.cmd({ type: "satellites.setFolders", satelliteId: id, folders: [{ label: "api", path: "/srv/api" }] }))
      .toMatchObject({ kind: "refused", detail: expect.stringMatching(/reachable over SSH/) });
    const gpu = await running.cmd({ type: "satellites.add", alias: "gpu" });
    expect(await running.cmd({ type: "satellites.remove", satelliteId: gpu.result!.satellite.id })).toMatchObject({ kind: "applied", result: { satellite: { state: "gone" } } });
    await running.stop();
    running = await start(dataDir, "fedcba9876543210fedcba9876543210");
    const listed = await running.client.req({ type: "satellites.list" }) as { ok: true; result: { satellites: Array<{ id: string; name: string }> } };
    expect(listed.result.satellites.map((s) => [s.id, s.name])).toEqual([[id, "box"]]);
    settings(false);
    expect(await running.cmd({ type: "satellites.rename", satelliteId: id, name: "other" })).toMatchObject({ kind: "refused", detail: expect.stringMatching(/turned off/) });
    expect(await running.cmd({ type: "satellites.remove", satelliteId: id })).toMatchObject({ kind: "applied", result: { satellite: { state: "gone" } } });
    expect(await running.client.req({ type: "satellites.list" })).toMatchObject({ ok: true, result: { satellites: [] } });
  }, 120_000);
});
