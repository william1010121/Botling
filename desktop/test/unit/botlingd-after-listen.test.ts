// Start-up work held until the window has its first view (botlingd-after-listen.ts): the plugin rows' first sync and the
// 2.x exports. What is held must still run: after the first snapshot, for a plugin admin request, and before a stop.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeLink, MemoryFeStorage, systemClock } from "../../src/fe-link";
import { unixDial } from "../../src/fe-link/unix-dial";
import { AdminClient } from "../../src/server/admin-client";
import { AfterListen } from "../../src/server/botlingd-after-listen";
import { builtInRowsCurrent, rowsSyncedBefore, syncBuiltInRows } from "../../src/server/built-in-rows";
import { Botlingd } from "../../src/server/botlingd";
import { MIN_FE_VERSION } from "../../src/server/botlingd-start";
import { SessionCommands, type SessionLink } from "../../src/server/session/session-commands";
import { folderHash } from "../../src/core/plugins/catalog";
import { saveProjectRow } from "../../src/core/projects";
import { botlingdEnv, testRoot } from "../botlingd-harness";
import { desktop, until } from "../helpers";
import { foreign } from "../helpers/typed-fakes";

const OPTIONS = { noFrontEndMs: 100, settleMs: 50, maxMs: 1_000 };

describe("AfterListen", () => {
  afterEach(() => { vi.useRealTimers(); });

  function held(frontEnds: number) {
    vi.useFakeTimers();
    const work = vi.fn(async () => undefined);
    const log = vi.fn();
    const after = new AfterListen(OPTIONS);
    after.hold(work, () => frontEnds, log);
    return { after, work, log };
  }

  it("waits for the first view and its settle time while a front end is connected", async () => {
    const { after, work } = held(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(work).not.toHaveBeenCalled();
    after.viewSent();
    await vi.advanceTimersByTimeAsync(49);
    expect(work).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(work).toHaveBeenCalledTimes(1);
    after.viewSent();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("runs when no front end came, and at the latest after maxMs", async () => {
    const headless = held(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(headless.work).toHaveBeenCalledTimes(1);
    const silent = held(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(silent.work).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(silent.work).toHaveBeenCalledTimes(1);
  });

  it("now() runs the held work and resolves after it; a failure is logged, not thrown", async () => {
    const { after, work, log } = held(1);
    work.mockRejectedValueOnce(new Error("disk"));
    await after.now();
    expect(work).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("after listen: disk");
  });

  it("without options holds nothing", async () => {
    const after = new AfterListen(undefined);
    expect(after.holds).toBe(false);
    after.viewSent();
    await after.now();
  });
});

describe("which session commands wait for the held plugin rows", () => {
  /** A session whose rows are not synced until `release`; a `plugins.call` is served as a req only after that. */
  function session() {
    let synced = false;
    let release!: () => void;
    const rows = new Promise<void>((resolve) => { release = () => { synced = true; resolve(); }; });
    const asked = vi.fn(() => rows);
    const sent: Array<{ ok: boolean }> = [];
    const received = vi.fn(async () => ({ status: "done" }));
    const link = {
      host: { pluginRows: asked, engine: { run: async () => null }, runtime: { receive: received, legacy: { receive: received } } },
      cmdScope: () => ({ scope: "local" }),
      kind: () => ({ local: true, peer: false }), state: () => "open",
      taken: () => Promise.resolve(),
      reqRefusal: (cmd: { type: string }) => cmd.type === "plugins.call" && !synced ? { code: "bad_request", message: "send it as a cmd" } : null,
      send: (message: { ok: boolean }) => { sent.push(message); return true; },
      sendRes: (message: { ok: boolean }) => { sent.push(message); return true; },
    };
    const commands = new SessionCommands(foreign<SessionLink>(link));
    const req = (type: string) => commands.req({ t: "req", req: "r1", cmd: { type } } as never);
    const cmd = (type: string) => commands.cmd({ cmd: { type }, slot: { n: 1 } } as never);
    return { req, cmd, received, asked, sent, release };
  }

  it("does not wait for what the window asks while it draws its first view", async () => {
    const { req, asked, sent } = session();
    const types = ["chat.snapshot", "settings.get", "plugins.web", "plugins.store", "plugins.storeDismiss", "plugins.file",
      "plugins.loaded", "plugins.failed", "plugins.notice"];
    for (const type of types) await req(type);
    expect(asked).not.toHaveBeenCalled();
    expect(sent).toHaveLength(types.length);
  });

  it.each(["plugins.list", "plugins.panel", "plugin.grant"])("%s waits for the rows", async (type) => {
    const { req, asked, sent, release } = session();
    const answered = req(type);
    await Promise.resolve();
    expect(asked).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(0);
    release();
    await answered;
    expect(sent).toEqual([expect.objectContaining({ ok: true })]);
  });

  it("a plugin command sent as a cmd is received after the rows are synced", async () => {
    const { cmd, received, release } = session();
    const done = cmd("plugins.enable");
    await Promise.resolve();
    expect(received).not.toHaveBeenCalled();
    release();
    await done;
    expect(received).toHaveBeenCalledTimes(1);
  });

  it("decides whether a plugins.call is a read only after the rows are synced", async () => {
    const { req, sent, release } = session();
    const answered = req("plugins.call");
    release();
    await answered;
    expect(sent).toEqual([expect.objectContaining({ ok: true })]);
  });
});

/** A routine's turn calls plugin tools through `botTool`; it may come before the first view, so before the rows are synced. */
describe("a plugin tool between listen and the first sync, after the plugin's code changed", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  const OWNER = "7A7A0000-0000-4000-8000-000000000001";
  const PLUGIN = "progress-tab";
  const source = { kind: "view", plugin: PLUGIN, view: "progress-tab.tab" } as const;

  it("answers without waiting, at the old row's approval", async () => {
    const root = testRoot("after-listen-tool");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    const folder = join(root, "project");
    const packageDir = join(dataDir, "plugins", PLUGIN);
    mkdirSync(packageDir, { recursive: true });
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(packageDir, "package.json"), JSON.stringify({
      name: PLUGIN, version: "0.3.0", engines: { ccb: "^2.10.0" },
      ccb: {
        permissions: ["tools"], host: "host.mjs", web: "web.js",
        contributes: {
          views: [{ id: source.view, title: "Progress", where: "mainTab", forRole: "marked", chat: "float" }],
          tools: [{ name: "progress_overview", effect: "read", description: "Read progress", views: [source.view], workers: true,
            inputSchema: { type: "object", properties: {}, additionalProperties: false } }],
        },
      },
    }));
    const program = (answer: string) => writeFileSync(join(packageDir, "host.mjs"),
      `export function activate(api) { api.tools.handle("progress_overview", () => ({ answer: "${answer}" })); }\n`);
    program("old");
    writeFileSync(join(packageDir, "web.js"), "export const activate = () => {}");
    const options = { env: botlingdEnv(dataDir), outDir: join(desktop, "out"), log: () => undefined };
    // server.db first: a folder with projects.json and none reads as Botling 2.x data, which botlingd refuses.
    await (await Botlingd.start(options)).stop();
    saveProjectRow(dataDir, { id: OWNER, name: "EEG", folder, avatar: "triangle" });

    const first = await Botlingd.start(options);
    cleanups.push(() => first.stop());
    const admin = await AdminClient.connect(first.paths.socket, first.token);
    const listed = await admin.request({ op: "plugins.list" }) as { plugins: Array<{ name: string; asks: "read" | "request" | "write" }> };
    const granted = await admin.request({ op: "plugins.grant", plugin: PLUGIN, tier: listed.plugins.find((p) => p.name === PLUGIN)!.asks });
    expect(granted).toMatchObject({ ok: true });
    admin.close();
    first.core.plugins.markedTabs.set(PLUGIN, source.view, OWNER, true);
    await first.core.corePluginWorld.tabs.bind({ type: "tabs.bind", owner: OWNER, source, mode: "owner", requestId: randomUUID() });
    const oldHash = folderHash(packageDir);
    await first.stop();

    program("new");
    expect(folderHash(packageDir)).not.toBe(oldHash);
    const daemon = await Botlingd.start({ ...options, deferAfterListen: { noFrontEndMs: 60_000, settleMs: 0, maxMs: 60_000 } });
    cleanups.push(() => daemon.stop());
    // No front end here, and the start is held: what botlingd does after a first snapshot, done by hand.
    void daemon.core.corePluginWorld.startPlugins();
    await until(() => daemon.core.plugins.hostFor(PLUGIN).runs(PLUGIN), { what: "program part" });
    await expect(daemon.core.bots.get(OWNER)!.botTool("tab_progress_overview", {}, "worker")).resolves.toEqual({ answer: "new" });
    const db = new DatabaseSync(join(dataDir, "server.db"), { readOnly: true });
    cleanups.push(() => db.close());
    const row = db.prepare("SELECT body FROM rows WHERE key = ? AND deleted = 0").get(`plugin:${PLUGIN}`) as { body: string };
    expect(JSON.parse(row.body).codeHash).toBe(oldHash);
  });

  // A built-in runs only at the hash its row was written for. After an app update its row is written before listening;
  // should that write fail, its program part is held back until the full sync. None offers bot tools; one that did would
  // leave a routine's session without them there.
  it("no shipped built-in offers bot tools", () => {
    const builtins = join(desktop, "builtin-plugins");
    const offering = readdirSync(builtins).filter((name) => {
      let manifest: { ccb?: { permissions?: string[] } };
      try { manifest = JSON.parse(readFileSync(join(builtins, name, "package.json"), "utf8")); } catch { return false; }
      return manifest.ccb?.permissions?.includes("tools") === true;
    });
    expect(offering).toEqual([]);
  });
});

describe("botlingd with held start-up work", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  function sql<T>(dataDir: string, run: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(join(dataDir, "server.db"));
    try {
      db.exec("PRAGMA busy_timeout = 10000");
      return run(db);
    } finally { db.close(); }
  }

  /** A data folder an earlier run synced, with a plugin of the user's added since: its row says whether this run has synced. */
  async function synced() {
    const root = testRoot("after-listen");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const options = { env: botlingdEnv(dataDir), outDir: join(desktop, "out"), log: () => undefined };
    await (await Botlingd.start(options)).stop();
    const late = join(dataDir, "plugins", "late");
    mkdirSync(late, { recursive: true });
    writeFileSync(join(late, "package.json"), JSON.stringify({ name: "late", version: "1.0.0", engines: { ccb: "^2.10.0" }, ccb: { web: "web.js" } }));
    writeFileSync(join(late, "web.js"), "export const activate = () => {}");
    const lateRows = () => sql(dataDir, (db) => Number((db.prepare("SELECT count(*) AS n FROM rows WHERE key = 'plugin:late' AND deleted = 0").get() as { n: number }).n));
    /** A server that holds its work until a view or a request asks for it (the timers are far away). */
    const held = async (log: (line: string) => void = options.log) => {
      const daemon = await Botlingd.start({ ...options, log, deferAfterListen: { noFrontEndMs: 60_000, settleMs: 0, maxMs: 60_000 } });
      cleanups.push(() => daemon.stop());
      return daemon;
    };
    return { dataDir, held, pluginRows: lateRows };
  }

  async function start() {
    const { held, pluginRows } = await synced();
    return { daemon: await held(), pluginRows };
  }

  const boardHash = (dataDir: string) => sql(dataDir, (db) =>
    (db.prepare("SELECT json_extract(body, '$.codeHash') AS hash FROM rows WHERE key = 'plugin:botling.board' AND deleted = 0").get() as { hash: string } | undefined)?.hash);
  const shippedBoardHash = (daemon: Botlingd) => folderHash(daemon.core.plugins.registry.plugins.find((plugin) => plugin.manifest.name === "botling.board")!.folder);

  it("syncs before listening on a first start, so no built-in is held back from the first front end", async () => {
    const root = testRoot("after-listen-first");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const daemon = await Botlingd.start({
      env: botlingdEnv(dataDir), outDir: join(desktop, "out"), log: () => undefined,
      deferAfterListen: { noFrontEndMs: 60_000, settleMs: 0, maxMs: 60_000 },
    });
    cleanups.push(() => daemon.stop());
    expect(boardHash(dataDir)).toBe(shippedBoardHash(daemon));
  });

  const stale = "0".repeat(64);
  const makeBoardStale = (dataDir: string) => sql(dataDir, (db) =>
    db.prepare("UPDATE rows SET body = json_set(body, '$.codeHash', ?) WHERE key = 'plugin:botling.board'").run(stale));

  it("after an app update writes only the built-ins' rows before listening; the rest waits for the first view", async () => {
    const { dataDir, held, pluginRows } = await synced();
    // A row of a plugin no longer installed: only a full sync may remove it.
    sql(dataDir, (db) => db.prepare("INSERT INTO rows (stream, key, rev, body, deleted) SELECT stream, 'plugin:gone', rev, body, 0 FROM rows WHERE key = 'plugin:botling.board'").run());
    const gone = () => sql(dataDir, (db) => Number((db.prepare("SELECT count(*) AS n FROM rows WHERE key = 'plugin:gone' AND deleted = 0").get() as { n: number }).n));
    makeBoardStale(dataDir);
    // A bundle only another plugin's row could name: the built-ins' write must not prune it.
    const otherBundle = join(dataDir, "plugin-bundles", "a".repeat(64));
    writeFileSync(otherBundle, "other");
    const lines: string[] = [];
    const daemon = await held((line) => lines.push(line));
    expect(lines).toContain("start: plugin rows: builtInRowsCurrent=false early=built-ins");
    expect(existsSync(otherBundle)).toBe(true);
    expect(boardHash(dataDir)).toBe(shippedBoardHash(daemon));
    expect([pluginRows(), gone()]).toEqual([0, 1]);
    // Its program part is held with the rest until the first view has left.
    expect(daemon.core.plugins.hostFor("botling.board").runs("botling.board")).toBe(false);
    const link = await FeLink.open({
      storage: new MemoryFeStorage(), dial: unixDial({ path: daemon.paths.socket }), deviceId: "desktop",
      feVersion: MIN_FE_VERSION, clock: systemClock, token: daemon.token,
    });
    cleanups.push(() => link.close());
    link.start();
    await until(() => link.status.attached, { what: "attach" });
    await link.request({ type: "chat.snapshot" });
    await until(() => pluginRows() === 1 && gone() === 0, { what: "full sync" });
    await until(() => daemon.core.plugins.hostFor("botling.board").runs("botling.board"), { what: "board program part" });
  });

  it("on a normal boot writes nothing before listening, and says so", async () => {
    const { held, pluginRows } = await synced();
    const lines: string[] = [];
    await held((line) => lines.push(line));
    expect(lines).toContain("start: plugin rows: builtInRowsCurrent=true early=none");
    expect(pluginRows()).toBe(0);
  });

  it("syncs everything before listening when the folder was never synced", async () => {
    const { dataDir, held, pluginRows } = await synced();
    sql(dataDir, (db) => db.prepare("DELETE FROM meta WHERE key = 'plugin.trust.v1'").run());
    makeBoardStale(dataDir);
    const lines: string[] = [];
    const daemon = await held((line) => lines.push(line));
    expect(lines).toContain("start: plugin rows: builtInRowsCurrent=false early=all");
    expect(pluginRows()).toBe(1);
    // The full sync has run and is not also held: a stop does not run it again, so a row removed now stays away.
    sql(dataDir, (db) => db.prepare("DELETE FROM rows WHERE key = 'plugin:late'").run());
    await daemon.stop();
    expect(pluginRows()).toBe(0);
  });

  it("counts a folder whose sync record cannot be read as never synced", () => {
    const content = foreign<Parameters<typeof rowsSyncedBefore>[0]>({ hub: { reader: () => { throw new Error("closed"); } } });
    expect(rowsSyncedBefore(content)).toBe(false);
  });

  it("logs a failed built-ins write instead of throwing", async () => {
    const log = vi.fn();
    const content = foreign<Parameters<typeof syncBuiltInRows>[0]>({
      paths: { dataDir: "unused" }, log, core: { plugins: { registry: { plugins: [] } } },
      runtime: { scope: { submit: () => Promise.reject(new Error("disk")) } },
    });
    await expect(syncBuiltInRows(content)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("built-in plugin rows: disk");
  });

  it("counts a built-in whose folder cannot be hashed as not current", () => {
    const content = (builtIn: boolean) => foreign<Parameters<typeof builtInRowsCurrent>[0]>({
      serverId: "s", hub: { reader: () => undefined },
      core: { plugins: { registry: { plugins: [{ builtIn, manifest: { name: "gone" }, folder: join(desktop, "no-such-plugin") }] } } },
    });
    expect(builtInRowsCurrent(content(true))).toBe(false);
    expect(builtInRowsCurrent(content(false))).toBe(true);
  });

  it("answers the first snapshot before the plugin rows are synced, then syncs them", async () => {
    const { daemon, pluginRows } = await start();
    const link = await FeLink.open({
      storage: new MemoryFeStorage(), dial: unixDial({ path: daemon.paths.socket }), deviceId: "desktop",
      feVersion: MIN_FE_VERSION, clock: systemClock, token: daemon.token,
    });
    cleanups.push(() => link.close());
    link.start();
    await until(() => link.status.attached, { what: "attach" });
    expect(pluginRows()).toBe(0);
    await link.request({ type: "chat.snapshot" });
    await until(() => pluginRows() > 0, { what: "plugin rows" });
  });

  it("a front end's plugin command runs the held sync before it is answered", async () => {
    const { daemon, pluginRows } = await start();
    const link = await FeLink.open({
      storage: new MemoryFeStorage(), dial: unixDial({ path: daemon.paths.socket }), deviceId: "desktop",
      feVersion: MIN_FE_VERSION, clock: systemClock, token: daemon.token,
    });
    cleanups.push(() => link.close());
    link.start();
    await until(() => link.status.attached, { what: "attach" });
    expect(pluginRows()).toBe(0);
    await link.request({ type: "plugins.list" });
    expect(pluginRows()).toBeGreaterThan(0);
  });

  it("a plugin admin request runs the held sync before it answers", async () => {
    const { daemon } = await start();
    const admin = await AdminClient.connect(daemon.paths.socket, daemon.token);
    cleanups.push(() => admin.close());
    const answer = await admin.request({ op: "plugins.list" }) as { plugins: unknown[] };
    expect(answer.plugins.length).toBeGreaterThan(0);
  });

  it("a stop runs what is still held, and starts no plugin program only to end it", async () => {
    const { daemon, pluginRows } = await start();
    const startPlugins = vi.spyOn(daemon.core.corePluginWorld, "startPlugins");
    expect(pluginRows()).toBe(0);
    await daemon.stop();
    expect(startPlugins).not.toHaveBeenCalled();
    expect(pluginRows()).toBeGreaterThan(0);
  });
});
