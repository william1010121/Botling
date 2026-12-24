// The one-click plugin Update (core/plugin-store.ts `direct`, maintainer.ts `installNow`, plugins/registry.ts `revisions`,
// renderer/plugin-stamp.ts). Real folders in a temp dir, the core's registry, store and desk, and the server's row reconcile on
// an in-memory server.db; the catalog is a fake fetch serving real (crafted) tarballs. No app, no network, no git
// (BOTLING_GIT_PATH points nowhere, as plugin-catalog.test.ts).
//
// What it shows: a newer catalog version is an update offer for an installed and for a built-in plugin; the Update button
// (direct) swaps the code in the library with no install card and no comparison of what the new version asks for (grants are
// not touched here: a plugin is trusted after its first install); a built-in's update keeps the built-in's rights (it is
// still `builtIn`) only while its files are what the catalog check verified; Remove puts the built-in back.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "../helpers";
import { folderHash, OFFICIAL_INDEX_URL, type Fetch } from "../../src/core/plugins/catalog";
import { PluginStore } from "../../src/core/plugin-store";
import { MaintainerDesk } from "../../src/core/maintainer";
import { PluginRegistry } from "../../src/core/plugins/registry";
import { MemorySecretStore } from "../../src/core/plugins/secrets";
import { ComponentLibrary } from "../../src/core/components/library";
import { PluginRow } from "../../src/protocol/table-rows";
import { installedFromRegistry, reconcilePluginRows } from "../../src/server/replica/plugin-rows";
import { ownTableStream, readRowBody } from "../../src/server/replica/tables";
import { frameNeedsReload, pluginStamp } from "../../src/renderer/plugin-stamp";
import { memoryStore } from "./server-slots-harness";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

// ---------------------------------------------------------------------------------------------
// A small tar writer (ustar, as git archive writes them; names stay under 100 bytes) and the catalog's folder hash, written out again.

function header(name: string, size: number, type: string, mode = 0o644): Buffer {
  const block = Buffer.alloc(512);
  const put = (text: string, at: number, length: number) => block.write(text.slice(0, length), at, length, "utf8");
  put(name, 0, 100);
  put(mode.toString(8).padStart(7, "0"), 100, 8);
  put("0000000", 108, 8); put("0000000", 116, 8);
  put(size.toString(8).padStart(11, "0"), 124, 12);
  put("00000000000", 136, 12);
  block.fill(0x20, 148, 156);
  put(type, 156, 1);
  put("ustar\u000000", 257, 8);
  let sum = 0;
  for (const byte of block) sum += byte;
  put(sum.toString(8).padStart(6, "0") + "\u0000 ", 148, 8);
  return block;
}
function tarballOf(files: Record<string, string>, name = "demo"): Buffer {
  const parts: Buffer[] = [header("botling-plugins-abc/", 0, "5", 0o755)];
  const folders = new Set<string>([name]);
  for (const path of Object.keys(files)) for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) folders.add(`${name}/${path.slice(0, at)}`);
  for (const folder of [...folders].sort()) parts.push(header(`botling-plugins-abc/${folder}/`, 0, "5", 0o755));
  for (const [path, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    parts.push(header(`botling-plugins-abc/${name}/${path}`, data.length, "0"), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}
function expectedHash(files: Record<string, string>): string {
  const sha = (data: string) => createHash("sha256").update(data).digest("hex");
  return sha(Object.keys(files).sort().map((path) => `${path}\0${sha(files[path]!)}\n`).join(""));
}

interface Spec { permissions: string[]; host: boolean; claude?: boolean }

/** The demo plugin's folder at `version`: a web part, and (with `host`) a program part whose code says the version. */
function demoFiles(version: string, spec: Spec): Record<string, string> {
  return {
    "package.json": JSON.stringify({
      name: "demo", displayName: "Demo", version, description: "A demo.", license: "MIT", engines: { ccb: "^2.0.0" },
      ccb: { permissions: spec.permissions, web: "dist/web.js", ...(spec.host ? { host: "dist/host.mjs" } : {}), ...(spec.claude ? { claude: "claude" } : {}) },
    }, null, 2),
    "dist/web.js": `export const version = "${version}";\n`,
    ...(spec.host ? { "dist/host.mjs": `export function activate() { return "${version}"; }\n` } : {}),
    ...(spec.claude ? { "claude/.claude-plugin/plugin.json": JSON.stringify({ name: "demo" }) } : {}),
  };
}
function entryOf(version: string, files: Record<string, string>, commit: string, spec: Spec): Record<string, unknown> {
  return {
    name: "demo", displayName: "Demo", description: "A demo.", version, license: "MIT", permissions: spec.permissions, engines: { ccb: "^2.0.0" },
    minAppVersion: "2.0.0", parts: [], path: "demo", files: Object.keys(files).length, size: 0, sha256: expectedHash(files), commit,
  };
}
function writeFolder(folder: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
}
function fakeFetch(routes: Record<string, string | Buffer>, redirects: Map<string, string>, fetched: string[] = []): Fetch {
  return (async (url: string) => {
    fetched.push(url);
    const location = redirects.get(url);
    if (location) return new Response(null, { status: 302, headers: { location } });
    const route = routes[url];
    return route === undefined ? new Response("not found", { status: 404 }) : new Response(typeof route === "string" ? route : new Uint8Array(route), { status: 200 });
  }) as unknown as Fetch;
}

const C1 = "1".repeat(40), C2 = "2".repeat(40);
const tarball = (commit: string) => `https://codeload.github.com/william1010121/botling-plugins/tar.gz/${commit}`;

/** The core's registry, store and desk over a temp folder; `builtIn` v1 (when given) ships with the app, else nothing does. */
function setup(from: Spec, to: Spec, options: { builtIn?: boolean; name?: string; override?: string } = {}) {
  const name = options.name ?? "demo";
  const root = tempDir("plugin-update");
  dirs.push(root);
  mkdirSync(join(root, "plugins"), { recursive: true });
  const v1 = demoFiles("1.0.0", from), v2 = demoFiles("1.1.0", to);
  for (const files of [v1, v2]) files["package.json"] = JSON.stringify({ ...JSON.parse(files["package.json"]!), name });
  const index = (version: string, files: Record<string, string>, commit: string, spec: Spec) =>
    JSON.stringify({ schema: 1, plugins: [{ ...entryOf(version, files, commit, spec), name, path: name }] });
  let builtIns: string | null = null;
  if (options.builtIn) {
    builtIns = join(root, "app-plugins");
    writeFolder(join(builtIns, name), v1);
  }
  const notices: { text: string; choices?: { label: string }[]; answer?: (index: number) => void }[] = [];
  const main = { id: "MAIN", profile: { name: "Main bot" }, appNotice(text: string, choices?: { label: string }[], answer?: (index: number) => void) { notices.push({ text, choices, answer }); return "n"; } };
  const registry = new PluginRegistry(join(root, "plugins"), join(root, "plugins.json"), new MemorySecretStore(), builtIns);
  const desk = new MaintainerDesk({ root, maintainer: () => null, mainBot: () => main as never, bots: () => [], library: new ComponentLibrary(() => []), plugins: () => ({ registry }) as never, log: () => {} });
  const routes: Record<string, string | Buffer> = {
    [OFFICIAL_INDEX_URL]: index("1.0.0", v1, C1, from),
    [tarball(C1)]: tarballOf(v1, name),
    [tarball(C2)]: tarballOf(v2, name),
  };
  if (options.override) routes[options.override] = routes[OFFICIAL_INDEX_URL]!;
  const redirects = new Map<string, string>();
  const fetched: string[] = [];
  const store = new PluginStore({ root, desk, registry: () => registry, indexOverride: () => options.override, appVersion: "2.7.0", fetcher: fakeFetch(routes, redirects, fetched), changed: () => {}, log: () => {} });
  const entry = (view = store.view()) => view.entries.find((candidate) => candidate.name === name)!;
  /** The catalog moves on to 1.1.0. */
  const offer = async () => { routes[OFFICIAL_INDEX_URL] = index("1.1.0", v2, C2, to); return store.refresh(); };
  /** The usual path: install 1.0.0 on the install card. */
  const installV1 = async () => { await store.refresh(); await store.install(name); notices.at(-1)!.answer!(0); };
  const dataRoot = join(root, "plugin-data");
  const library = join(root, "plugins", name);

  // The server's rows (plugin-rows.ts) for what the registry runs, in memory.
  const { db, writer } = memoryStore();
  const stream = ownTableStream(db);
  const reconcile = (now: number) => writer.submit((tx) => reconcilePluginRows(tx, stream, installedFromRegistry(registry.plugins), now, { log: () => {} }));
  const row = () => PluginRow.parse(readRowBody(db, stream, "plugin:demo"));
  const cards = () => notices.filter((notice) => notice.choices);
  return { root, registry, desk, store, routes, redirects, fetched, notices, entry, offer, installV1, dataRoot, library, v1, v2, db, stream, reconcile, row, cards };
}

beforeEach(() => { vi.stubEnv("BOTLING_GIT_PATH", "/nonexistent/git"); });
afterEach(() => { vi.unstubAllEnvs(); });

const SAME: Spec = { permissions: ["files", "bots"], host: true };

describe("former shipped names from the official catalog", () => {
  it.each(["cards", "catchup", "usage", "deps", "chat-extras", "pin-area"])("installs botling.%s on approval and updates as external", async suffix => {
    const name = `botling.${suffix}`;
    const t = setup(SAME, SAME, { name });
    await t.store.refresh();
    await t.store.install(name, { direct: true });
    expect(existsSync(t.library)).toBe(false);
    t.cards()[0]!.answer!(0);
    expect(t.registry.plugin(name)).toMatchObject({ builtIn: false, enabled: true, manifest: { version: "1.0.0" } });
    await t.offer();
    await t.store.install(name, { direct: true });
    expect(t.registry.plugin(name)).toMatchObject({ builtIn: false, manifest: { version: "1.1.0" } });
    expect(t.cards()).toHaveLength(1);
  });

  it.each([
    { name: "botling.dev" },
    { name: "botling.usage", override: "https://raw.githubusercontent.com/other/botling-plugins/main/index.json" },
  ])("refuses an unapproved name or source (%o)", async options => {
    const t = setup(SAME, SAME, options);
    // The alternate catalog can serve exactly the same valid package.
    t.routes[tarball(C1).replace("william1010121", "other")] = t.routes[tarball(C1)]!;
    await t.store.refresh();
    await t.store.install(options.name);
    expect(t.entry().status?.kind).toBe("failed");
    expect(t.cards()).toHaveLength(0);
    expect(existsSync(t.library)).toBe(false);
  });

  it.each([OFFICIAL_INDEX_URL, tarball(C1)])("requires the exact release URL even for a same-host redirect from %s", async url => {
    for (const name of ["demo", "botling.cards"]) {
      const t = setup(SAME, SAME, { name });
      const redirected = new URL("/alternate", url).href;
      t.routes[redirected] = t.routes[url]!;
      t.redirects.set(url, redirected);
      await t.store.refresh();
      await t.store.install(name);
      expect(t.entry().status?.kind).toBe(name === "demo" ? "asking" : "failed");
    }
  });

  it("never offers botling.report, removed from Botling, and refuses it before any download", async () => {
    const name = "botling.report";
    const t = setup(SAME, SAME, { name });
    await t.store.refresh();
    expect(t.entry().state).toBe("retired");
    expect(t.entry().installedVersion).toBeNull();
    for (const direct of [false, true]) {
      t.fetched.length = 0;
      await t.store.install(name, { direct });
      expect(t.entry().status).toEqual({ kind: "failed", message: '"botling.report" was removed from Botling and can\'t be installed.' });
      expect(t.fetched).toEqual([]);
    }
    expect(t.cards()).toHaveLength(0);
    expect(existsSync(t.library)).toBe(false);
    expect(existsSync(join(t.root, "install-staging"))).toBe(false);
    // a newer release in the catalog changes nothing
    await t.offer();
    expect(t.entry().state).toBe("retired");
  });

  it("botling.whiteboard is retired: a stored copy, its switch and saved state load and it does not run", async () => {
    const name = "botling.whiteboard";
    const t = setup(SAME, SAME, { name });
    await t.store.refresh();
    expect(t.entry().state).toBe("retired");
    await t.store.install(name, { direct: true });
    expect(t.entry().status?.kind).toBe("failed");
    expect(t.cards()).toHaveLength(0);
    // What an earlier build left: a library copy, the plugin named in plugins.json, and its enablement generation.
    writeFolder(t.library, t.v1);
    const stateFile = join(t.root, "plugins.json");
    writeFileSync(stateFile, JSON.stringify({ disabled: [name], settings: { [name]: {} }, installed: { [name]: "catalog" }, whiteboardEnablement: "kept" }));
    const restarted = new PluginRegistry(join(t.root, "plugins"), stateFile, new MemorySecretStore(), null);
    expect(restarted.plugin(name)).toBeFalsy();
    expect(restarted.problems).toEqual({ [name]: [`${name} was removed from Botling; this library copy is not loaded.`] });
    restarted.setEnabled("other", false);
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).toMatchObject({ disabled: [name, "other"], whiteboardEnablement: "kept" });
    expect(existsSync(t.library)).toBe(true);
  });

  it("keeps a shipped copy even when the catalog version is newer", async () => {
    const name = "botling.usage";
    const t = setup(SAME, SAME, { name, builtIn: true });
    await t.offer();
    await t.store.install(name, { direct: true });
    expect(t.registry.plugin(name)).toMatchObject({ builtIn: true, manifest: { version: "1.0.0" } });
    expect(existsSync(t.library)).toBe(false);
    expect(t.cards()).toHaveLength(0);
  });

  it("keeps the installed code external if a subsequent app ships the same name", async () => {
    const name = "botling.deps";
    const t = setup(SAME, SAME, { name });
    await t.installV1();
    const builtIns = join(t.root, "later-app");
    writeFolder(join(builtIns, name), t.v1);
    const restarted = new PluginRegistry(join(t.root, "plugins"), join(t.root, "plugins.json"), new MemorySecretStore(), builtIns);
    expect(restarted.plugin(name)).toMatchObject({ folder: t.library, builtIn: false, replacesBuiltIn: "1.0.0" });
  });

  it("preserves an edited external release when Update is pressed", async () => {
    const name = "botling.usage";
    const t = setup(SAME, SAME, { name });
    await t.installV1();
    appendFileSync(join(t.library, "dist/web.js"), "// local edit");
    const edited = folderHash(t.library);
    await t.offer();
    await t.store.install(name, { direct: true });
    expect(t.entry().status?.kind).toBe("failed");
    expect(folderHash(t.library)).toBe(edited);
  });

  it.each(["disabled", "development", "staging"])("rechecks %s changes while approval is pending", async change => {
    const name = "botling.usage";
    const t = setup(SAME, SAME, { name });
    await t.store.refresh();
    await t.store.install(name);
    if (change === "disabled") t.registry.setEnabled(name, false);
    if (change === "development") writeFolder(t.library, t.v1);
    if (change === "staging") {
      const work = join(t.root, "install-staging");
      appendFileSync(join(work, readdirSync(work)[0]!, name, "dist/web.js"), "// changed");
    }
    t.cards()[0]!.answer!(0);
    expect(t.entry().status?.kind).toBe("failed");
    expect(t.registry.installedSource(name)).toBeNull();
    expect(existsSync(t.library)).toBe(change === "development");
  });
});

describe("a newer catalog version is an update offer", () => {
  it("installed: the entry says update and the count says 1; built in: the same", async () => {
    const installed = setup(SAME, SAME);
    await installed.installV1();
    expect(installed.entry()).toMatchObject({ state: "installed", installedVersion: "1.0.0" });
    const view = await installed.offer();
    expect(installed.entry(view)).toMatchObject({ state: "update", installedVersion: "1.0.0", version: "1.1.0" });
    expect(view.updates).toBe(1);

    const builtIn = setup(SAME, SAME, { builtIn: true });
    await builtIn.store.refresh();
    expect(builtIn.entry()).toMatchObject({ state: "builtIn", installedVersion: "1.0.0" });
    const builtView = await builtIn.offer();
    expect(builtIn.entry(builtView)).toMatchObject({ state: "update", installedVersion: "1.0.0" });
    expect(builtView.updates).toBe(1);
  });

  it("direct is only for an update: a plugin that is not installed still asks on the install card", async () => {
    const t = setup(SAME, SAME);
    await t.store.refresh();
    await t.store.install("demo", { direct: true });
    expect(t.cards().at(-1)!.choices!.map((choice) => choice.label)).toEqual(["Install", "Don't install"]);
    expect(t.registry.plugin("demo")).toBeUndefined();
    expect(t.entry().status).toEqual({ kind: "asking", message: null });
  });
});

describe("Update (direct) of an installed plugin", () => {
  it("no card: the new code is live in the library and the host spec, the old version is kept for Revert, the row follows the new code", async () => {
    const t = setup(SAME, SAME);
    await t.installV1();
    await t.reconcile(1_000);
    const oldHash = folderHash(t.library);
    const before = t.registry.hostSpecs(t.dataRoot)[0]!;
    expect(before).toMatchObject({ name: "demo", version: "1.0.0", main: join(t.library, "dist", "host.mjs") });

    await t.offer();
    const cardsBefore = t.cards().length;
    const view = await t.store.install("demo", { direct: true });

    // No install card; done in one step.
    expect(t.cards().length).toBe(cardsBefore);
    expect(t.entry(view).status).toEqual({ kind: "installed", message: null });
    expect(t.entry(view)).toMatchObject({ state: "installed", installedVersion: "1.1.0" });
    expect(view.updates).toBe(0);
    expect(folderHash(t.library)).toBe(expectedHash(t.v2));
    expect(readdirSync(join(t.root, "install-staging"))).toEqual([]);
    // The program part the host loads is the new one (a new fingerprint makes the host reload just this plugin).
    const after = t.registry.hostSpecs(t.dataRoot)[0]!;
    expect(after).toMatchObject({ name: "demo", version: "1.1.0", main: before.main });
    expect(after.fingerprint).not.toBe(before.fingerprint);
    // The row follows the new code (its hash is what the page's loader and the host's reload key on).
    await t.reconcile(3_000);
    const newHash = folderHash(t.library);
    expect(newHash).not.toBe(oldHash);
    expect(t.row().codeHash).toBe(newHash);
    // The old version is kept for Revert.
    expect(t.desk.previousOf("demo")).toMatchObject({ version: "1.0.0" });
  });

  it("no comparison of what it asks for: a version with a new permission, a program part and a bot tools folder is swapped the same way", async () => {
    const t = setup({ permissions: ["files"], host: false }, { permissions: ["files", "exec"], host: true, claude: true });
    await t.installV1();
    await t.offer();
    const cardsBefore = t.cards().length;
    const view = await t.store.install("demo", { direct: true });
    expect(t.cards().length).toBe(cardsBefore);
    expect(t.entry(view).status).toEqual({ kind: "installed", message: null });
    expect(t.registry.plugin("demo")).toMatchObject({ manifest: { version: "1.1.0" } });
    expect(folderHash(t.library)).toBe(expectedHash(t.v2));
    expect(t.registry.hostSpecs(t.dataRoot)[0]).toMatchObject({ name: "demo", version: "1.1.0" });
  });

  it("a plugin installed from outside (not built in) is swapped as an ordinary library plugin", async () => {
    const t = setup(SAME, SAME);
    await t.installV1();
    await t.offer();
    await t.store.install("demo", { direct: true });
    expect(t.registry.plugin("demo")).toMatchObject({ builtIn: false });
    expect(t.registry.plugin("demo")!.replacesBuiltIn).toBeUndefined();
    expect(t.registry.revisionOf("demo")).toBe(expectedHash(t.v2));
  });

  it("an update that is not direct (the Explore list's Install on an older copy) still asks on the card", async () => {
    const t = setup(SAME, SAME);
    await t.installV1();
    await t.offer();
    await t.store.install("demo");
    const card = t.cards().at(-1)!;
    expect(card.text).toContain('Update the plugin "Demo" from 1.0.0 to 1.1.0?');
    expect(card.choices!.map((choice) => choice.label)).toEqual(["Install", "Don't install"]);
    expect(t.entry().status).toEqual({ kind: "asking", message: null });
    expect(t.registry.plugin("demo")!.manifest.version).toBe("1.0.0");
  });

  it("a failed check refuses before anything changes (hash mismatch), direct or not", async () => {
    const t = setup(SAME, SAME);
    await t.installV1();
    await t.offer();
    t.routes[tarball(C2)] = tarballOf({ ...t.v2, "dist/web.js": "export const evil = 1;\n" });
    const view = await t.store.install("demo", { direct: true });
    expect(t.entry(view).status!.kind).toBe("failed");
    expect(t.entry(view).status!.message).toMatch(/does not match the index/);
    expect(t.registry.plugin("demo")!.manifest.version).toBe("1.0.0");
    expect(folderHash(t.library)).toBe(expectedHash(t.v1));
  });
});

describe("a built-in plugin can be updated the same way", () => {
  it("no card: the update runs in place of the built-in, still built in (its row stays the built-in's, appDataDir kept)", async () => {
    const t = setup(SAME, SAME, { builtIn: true });
    await t.store.refresh();
    expect(t.registry.plugin("demo")).toMatchObject({ builtIn: true, installedFrom: null });
    await t.reconcile(1_000);
    const shippedHash = t.row().codeHash;
    expect(t.row()).toMatchObject({ author: "builtin" });
    await t.offer();
    expect(t.registry.hostSpecs(t.dataRoot)[0]!.version).toBe("1.0.0");

    const view = await t.store.install("demo", { direct: true });
    expect(t.cards()).toEqual([]);
    expect(t.entry(view).status).toEqual({ kind: "installed", message: null });
    // The registry: version 1.1.0 from the library, still built in, with the built-in version it replaced.
    expect(t.registry.plugin("demo")).toMatchObject({ builtIn: true, replacesBuiltIn: "1.0.0", folder: t.library, manifest: { version: "1.1.0" } });
    expect(t.registry.plugin("demo")!.installedFrom).toContain(C2);
    expect(t.registry.revisionOf("demo")).toBe(expectedHash(t.v2));
    const spec = t.registry.hostSpecs(t.dataRoot)[0]!;
    expect(spec).toMatchObject({ version: "1.1.0", main: join(t.library, "dist", "host.mjs") });
    expect(spec.appDataDir).toBeDefined();
    // The row: still the built-in's, at the new hash.
    await t.reconcile(3_000);
    const newHash = folderHash(t.library);
    expect(newHash).not.toBe(shippedHash);
    expect(t.row()).toMatchObject({ author: "builtin", codeHash: newHash });
    // The built-in's version is untouched in the app.
    expect(folderHash(join(t.root, "app-plugins", "demo"))).toBe(expectedHash(t.v1));
  });

  it("the built-in's rights last only while the files are what the catalog check verified: one changed byte makes it an ordinary library copy", async () => {
    const t = setup(SAME, SAME, { builtIn: true });
    await t.store.refresh();
    await t.offer();
    await t.store.install("demo", { direct: true });
    expect(t.registry.plugin("demo")!.builtIn).toBe(true);
    await t.reconcile(3_000);
    const verifiedHash = folderHash(t.library);

    appendFileSync(join(t.library, "dist", "host.mjs"), "// edited by hand\n");
    t.registry.rescan(true);
    expect(t.registry.plugin("demo")).toMatchObject({ builtIn: false, replacesBuiltIn: "1.0.0", manifest: { version: "1.1.0" } });
    // Its row is a user's now: edited code does not run as the built-in.
    await t.reconcile(4_000);
    expect(folderHash(t.library)).not.toBe(verifiedHash);
    expect(t.row().author).toBe("user");
  });

  it("the record is kept across a restart (plugins.json), and a library copy with no catalog record is not built in", async () => {
    const t = setup(SAME, SAME, { builtIn: true });
    await t.store.refresh();
    await t.offer();
    await t.store.install("demo", { direct: true });
    const again = new PluginRegistry(join(t.root, "plugins"), join(t.root, "plugins.json"), new MemorySecretStore(), join(t.root, "app-plugins"));
    again.rescan(true);
    expect(again.plugin("demo")).toMatchObject({ builtIn: true, replacesBuiltIn: "1.0.0" });

    // The same files noted without a catalog hash (any other source): an ordinary library plugin that happens to replace the built-in.
    again.noteInstalled("demo", "https://example.invalid/demo.git");
    expect(again.revisionOf("demo")).toBeNull();
    expect(again.plugin("demo")).toMatchObject({ builtIn: false, replacesBuiltIn: "1.0.0" });
  });

  it("a library copy older than the built-in version never gets the built-in's rights, record or not", async () => {
    const t = setup(SAME, SAME, { builtIn: true });
    await t.store.refresh();
    await t.offer();
    await t.store.install("demo", { direct: true });
    // The app now ships 1.2.0: the library's 1.1.0 is older and is ignored (versions.ts), whatever the record says.
    const shipped = join(t.root, "app-plugins", "demo");
    rmSync(shipped, { recursive: true, force: true });
    writeFolder(shipped, demoFiles("1.2.0", SAME));
    t.registry.rescan(true);
    expect(t.registry.plugin("demo")).toMatchObject({ builtIn: true, manifest: { version: "1.2.0" }, folder: shipped });
    expect(t.registry.plugin("demo")!.replacesBuiltIn).toBeUndefined();
    expect(t.registry.plugin("demo")!.ignoredLibraryCopy).toMatchObject({ version: "1.1.0" });
  });

  it("Remove puts the built-in version back (and drops the record)", async () => {
    const t = setup(SAME, SAME, { builtIn: true });
    await t.store.refresh();
    await t.offer();
    await t.store.install("demo", { direct: true });
    expect(t.desk.removePlugin("demo")).toBeNull();
    expect(existsSync(t.library)).toBe(false);
    expect(t.registry.plugin("demo")).toMatchObject({ builtIn: true, installedFrom: null, manifest: { version: "1.0.0" } });
    expect(t.registry.plugin("demo")!.replacesBuiltIn).toBeUndefined();
    expect(t.registry.revisionOf("demo")).toBeNull();
    expect(t.entry(await t.store.refresh())).toMatchObject({ state: "update" });
    // A plain built-in (nothing replacing it) still cannot be removed.
    expect(t.desk.removePlugin("demo")).toMatch(/not a plugin installed from outside/);
  });

  it("updating again after Remove records the verified hash again", async () => {
    const t = setup(SAME, SAME, { builtIn: true });
    await t.store.refresh();
    await t.offer();
    await t.store.install("demo", { direct: true });
    // Back to the shipped version by Remove, then the update again.
    expect(t.desk.removePlugin("demo")).toBeNull();
    await t.store.install("demo", { direct: true });
    expect(t.registry.plugin("demo")).toMatchObject({ builtIn: true, replacesBuiltIn: "1.0.0" });
    expect(t.registry.revisionOf("demo")).toBe(expectedHash(t.v2));
  });
});

describe("review probes (review/v3-plugin-update-fix)", () => {
  const C3 = "3".repeat(40);
  /** The catalog moves on to 1.2.0 (after `offer`'s 1.1.0). */
  const offerV3 = async (t: ReturnType<typeof setup>) => {
    const v3 = demoFiles("1.2.0", SAME);
    t.routes[tarball(C3)] = tarballOf(v3);
    t.routes[OFFICIAL_INDEX_URL] = JSON.stringify({ schema: 1, plugins: [entryOf("1.2.0", v3, C3, SAME)] });
    await t.store.refresh();
    return v3;
  };

  it("a link in a verified built-in update ends its rights, even to a file with the same bytes (its target can change unseen)", async () => {
    const t = setup(SAME, SAME, { builtIn: true });
    await t.store.refresh();
    await t.offer();
    await t.store.install("demo", { direct: true });
    expect(t.registry.plugin("demo")!.builtIn).toBe(true);
    const outside = join(t.root, "outside-host.mjs");
    writeFileSync(outside, t.v2["dist/host.mjs"]!);
    rmSync(join(t.library, "dist", "host.mjs"));
    symlinkSync(outside, join(t.library, "dist", "host.mjs"));
    t.registry.rescan(true);
    expect(t.registry.plugin("demo")).toMatchObject({ builtIn: false, replacesBuiltIn: "1.0.0" });
    // Changing the target later does not bring the rights back either.
    appendFileSync(outside, "// changed outside\n");
    t.registry.rescan(true);
    expect(t.registry.plugin("demo")!.builtIn).toBe(false);
  });

  it("a verified built-in update whose folder breaks the plugin check is kept running, but not as the built-in", async () => {
    const t = setup(SAME, SAME, { builtIn: true });
    await t.store.refresh();
    await t.offer();
    await t.store.install("demo", { direct: true });
    expect(t.registry.plugin("demo")!.builtIn).toBe(true);
    appendFileSync(join(t.library, "dist", "host.mjs"), "// edited\n");
    writeFileSync(join(t.library, "package.json"), "{ not json");
    t.registry.rescan(true);
    expect(t.registry.problems.demo).toBeDefined();
    expect(t.registry.plugin("demo")).toMatchObject({ builtIn: false, manifest: { version: "1.1.0" } });
  });

  it("direct is checked again after the download: a plugin removed meanwhile asks on the card", async () => {
    const t = setup(SAME, SAME);
    await t.installV1();
    await t.offer();
    const catalog = (t.store as unknown as { catalog: { download: (...args: unknown[]) => Promise<unknown> } }).catalog;
    const real = catalog.download.bind(catalog);
    catalog.download = async (...args: unknown[]) => { const staged = await real(...args); expect(t.desk.removePlugin("demo")).toBeNull(); return staged; };
    const cardsBefore = t.cards().length;
    await t.store.install("demo", { direct: true });
    expect(t.cards().length).toBe(cardsBefore + 1);
    expect(t.registry.plugin("demo")).toBeUndefined();
    expect(t.entry().status).toEqual({ kind: "asking", message: null });
  });

  it("direct only swaps a copy from this catalog (or the built-in): one installed from git asks on the card", async () => {
    const t = setup(SAME, SAME);
    await t.installV1();
    t.registry.noteInstalled("demo", "https://example.invalid/demo.git");
    await t.offer();
    const cardsBefore = t.cards().length;
    await t.store.install("demo", { direct: true });
    expect(t.cards().length).toBe(cardsBefore + 1);
    expect(t.registry.plugin("demo")!.manifest.version).toBe("1.0.0");
  });

  it("Revert between two verified built-in updates keeps the built-in's rights; a changed kept copy comes back without them", async () => {
    const t = setup(SAME, SAME, { builtIn: true });
    await t.store.refresh();
    await t.offer();
    await t.store.install("demo", { direct: true });
    const v3 = await offerV3(t);
    await t.store.install("demo", { direct: true });
    expect(t.registry.plugin("demo")).toMatchObject({ builtIn: true, manifest: { version: "1.2.0" } });
    expect(t.registry.revisionOf("demo")).toBe(expectedHash(v3));

    expect(t.desk.revertPlugin("demo")).toBeNull();
    expect(t.registry.plugin("demo")).toMatchObject({ builtIn: true, replacesBuiltIn: "1.0.0", manifest: { version: "1.1.0" } });
    expect(t.registry.revisionOf("demo")).toBe(expectedHash(t.v2));

    // The kept 1.2.0 is changed by hand before Revert again: it returns as an ordinary library copy.
    appendFileSync(join(t.root, "plugin-previous", "demo", "dist", "host.mjs"), "// edited\n");
    expect(t.desk.revertPlugin("demo")).toBeNull();
    expect(t.registry.plugin("demo")).toMatchObject({ builtIn: false, manifest: { version: "1.2.0" } });
    expect(t.registry.revisionOf("demo")).toBe(expectedHash(v3));
  });
});

describe("an open frame knows when its plugin was updated (renderer/plugin-stamp.ts)", () => {
  const plugin = (version: string, more: { builtIn?: boolean; replacesBuiltIn?: string } = {}) => ({ name: "demo", version, ...more });
  it("a new version, or the plugin now running from another copy, reloads; the same, none, gone or an unknown start do not", () => {
    const loaded = pluginStamp(plugin("1.0.0"));
    expect(loaded).not.toBeNull();
    expect(frameNeedsReload(loaded, [plugin("1.0.0")], "demo")).toBe(false);
    expect(frameNeedsReload(loaded, [plugin("1.1.0")], "demo")).toBe(true);
    expect(frameNeedsReload(loaded, [plugin("1.0.0", { replacesBuiltIn: "0.9.0" })], "demo")).toBe(true);
    expect(frameNeedsReload(loaded, [plugin("1.0.0", { builtIn: true })], "demo")).toBe(true);
    expect(frameNeedsReload(loaded, [{ name: "other", version: "9.0.0" }], "demo")).toBe(false);
    expect(frameNeedsReload(null, [plugin("1.1.0")], "demo")).toBe(false);
    expect(pluginStamp(undefined)).toBeNull();
  });
});
