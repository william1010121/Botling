// Card R15 (design P): `welcome.servers` lists this machine and the primary's satellites (`live` / `stale` / `gone`);
// a satellite's change after attach reaches the window as a `server:<id>` row of the own `srv:` table, without a new
// `welcome`; this server names itself by its host name or the name the user gave, never "This Mac". A real server.db
// (the store's writer, the own table feed) and a real Session on a fake socket; the peer links are fakes whose status
// the test sets.
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Command } from "../../src/contract";
import {
  decodeWireFrame, encodeFrame, FRAME_LIMIT, FrameSplitter, packFrame, WelcomeServer, type Message, type MessageOf, type StreamId, type WireMessage,
} from "../../src/protocol";
import { ServerRow, type TableRow } from "../../src/protocol/table-rows";
import {
  chooseServerName, cleanServerName, hostServerName, satellitesAtStart, SERVER_NAME_FALLBACK, SERVER_NAME_MAX, serverName, serverNameFrom,
} from "../../src/server/botlingd-config";
import { ensureStream } from "../../src/server/log";
import { TableFeeds } from "../../src/server/replica";
import {
  MAX_SATELLITES, satelliteCommands, satelliteEntry, satelliteRow, SatelliteServers, type Satellite, type SatelliteCommands,
} from "../../src/server/satellites";
import { NO_OFFERS, type PeerLinkState, type PeerLinkStatus } from "../../src/server/satellites/link";
import { Session } from "../../src/server/session/session";
import type { SessionHost } from "../../src/server/session/session-types";
import { openServerStore, type Db, type ServerStore } from "../../src/server/store";
import { whenEmitted } from "../helpers/wait-d";

const TOKEN = "t".repeat(32);
const EPOCH = "0123456789abcdef0123456789abcdef";
const LOCAL = { local: true } as const;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "botling-r15-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A socket as Session uses it: what it writes is cut back into frames and decoded as a front end would. */
class FakeSocket extends EventEmitter {
  destroyed = false;
  writableLength = 0;
  readonly writes: Uint8Array[] = [];
  write(bytes: Uint8Array): boolean { this.writes.push(bytes); this.emit("wrote"); return true; }
  end(): void { /* the session closes itself */ }
  destroy(): void { this.destroyed = true; }
  /** Every frame so far, decoded as a front end would (`rows` included: the own table's feed). */
  frames(): WireMessage[] {
    const splitter = new FrameSplitter();
    const out: WireMessage[] = [];
    for (const chunk of this.writes) {
      const split = splitter.push(chunk);
      if (!split.ok) throw new Error(split.detail);
      for (const frame of split.frames) {
        expect(frame.length).toBeLessThanOrEqual(FRAME_LIMIT);
        const decoded = decodeWireFrame(frame, "server", LOCAL);
        if (!decoded.ok) throw new Error(decoded.detail);
        out.push(decoded.message);
      }
    }
    return out;
  }
  until(ready: () => boolean, what: string): Promise<void> { return whenEmitted(this, "wrote", ready, { what }); }
  feed(message: Message): void {
    const encoded = encodeFrame(message, "fe", LOCAL);
    if (!encoded.ok) throw new Error(encoded.detail);
    this.emit("data", Buffer.from(packFrame(encoded.text)));
  }
}

/** A peer link whose status the test sets (the seam R09 gives: status(), watch()). */
class FakeLink {
  private readonly watchers = new Set<(status: PeerLinkStatus) => void>();
  private current: PeerLinkState = { kind: "off" };
  private linkedAt: number | null = null;
  stopped = false;
  constructor(readonly satelliteId: string) {}
  status(): PeerLinkStatus { return { satelliteId: this.satelliteId, state: this.current, linkedAt: this.linkedAt, bundle: null, offers: NO_OFFERS }; }
  watch(listener: (status: PeerLinkStatus) => void): () => void { this.watchers.add(listener); return () => { this.watchers.delete(listener); }; }
  start(): void {}
  nudge(): void {}
  async stop(): Promise<void> { this.stopped = true; }
  set(state: PeerLinkState): void {
    this.current = state;
    if (state.kind === "live") this.linkedAt = state.since;
    for (const listener of [...this.watchers]) listener(this.status());
  }
}

interface Primary {
  store: ServerStore;
  reader: () => Db;
  serverId: string;
  srv: StreamId;
  feeds: TableFeeds;
  own: SatelliteCommands;
  settingsDir: string;
  setSwitch(on: boolean): void;
  log: string[];
}

async function primary(): Promise<Primary> {
  const dataDir = tempDir();
  const settingsDir = tempDir();
  const setSwitch = (on: boolean) => writeFileSync(join(settingsDir, "settings.json"), JSON.stringify(on ? { experimentalSatellites: true } : {}));
  setSwitch(true);
  const store = await openServerStore(dataDir, { compaction: false });
  const readerDb = store.openReader();
  cleanups.push(async () => { readerDb.close(); await store.close(); });
  const reader = () => readerDb;
  const serverId = store.meta("serverId")!;
  const srv = `srv:${serverId}` as StreamId;
  await store.submit((db) => { ensureStream(db, srv); });
  const feeds = new TableFeeds({ reader, ownStream: srv });
  cleanups.push(() => feeds.close());
  const log: string[] = [];
  const own = satelliteCommands({
    dataDir: settingsDir, store, reader, log: (line) => log.push(line),
    ownTable: { stream: srv, rowsWritten: () => feeds.notify(srv) },
  });
  cleanups.push(async () => { await own.close(); });
  return { store, reader, serverId, srv, feeds, own, settingsDir, setSwitch, log };
}

function openWindow(p: Pick<Primary, "serverId" | "srv" | "feeds">, satelliteServers: SessionHost["satelliteServers"], over: Partial<SessionHost> = {}) {
  const log: string[] = [];
  const host = {
    serverId: p.serverId, serverName: "Studio", startedAt: 5, minFeVersion: "3.0.0", token: () => TOKEN,
    hub: { attach: () => ({ close() {}, sub: async () => ({ ok: true }), unsub() {}, ack() {}, history: () => null }), reader: () => null },
    live: { subscribe: () => ({ close() {}, resync() {} }) },
    runtime: {}, engine: { run: async () => null }, content: null,
    shell: { attach() {}, detach() {}, answer() {} },
    nextFor: () => ({}), ensureBotStream: async () => false, log: (text: string) => log.push(text),
    tables: { isOwnTable: (stream: string) => stream === p.srv, subscribe: (stream: string, cursor: never, sink: never) => p.feeds.subscribe(stream, cursor, sink) },
    ...(satelliteServers ? { satelliteServers } : {}),
    ...over,
  };
  const socket = new FakeSocket();
  const session = new Session(socket as never, host as never, { helloTimeoutMs: 60_000, pingAfterMs: 60_000, deadAfterMs: 120_000 });
  cleanups.push(() => session.close());
  socket.feed({ t: "hello", deviceId: "test", feVersion: "3.0.0", protocol: 1, originEpoch: EPOCH, cursors: {}, outbox: [], want: [], token: TOKEN } as never);
  const welcome = () => socket.frames().find((frame): frame is MessageOf<"welcome"> => frame.t === "welcome");
  /** Every `server:<id>` row the window got so far, oldest first. */
  const rowsOf = (id: string): TableRow[] => socket.frames()
    .flatMap((frame): TableRow[] => (frame.t === "rows" ? frame.rows : []))
    .filter((row) => row.key === `server:${id}`);
  return { socket, session, log, welcome, rowsOf };
}

const cmd = (body: Record<string, unknown>): Command => body as never;

describe("R15: a satellite in welcome.servers and as server: rows", () => {
  it("welcome lists this machine then the satellite; a link state change reaches the attached window as a server: row, no new welcome", async () => {
    const p = await primary();
    const added = (await p.own.run(cmd({ type: "satellites.add", alias: "box1", name: "Box1" }))) as { satellite: { id: string } };
    const id = added.satellite.id;
    const link = new FakeLink(id);
    p.own.links.ensure(id, () => link as never);

    const win = openWindow(p, () => p.own.servers.entries());
    await win.socket.until(() => win.welcome() !== undefined, "the welcome");
    expect(win.welcome()!.servers).toEqual([
      { id: p.serverId, name: "Studio", state: "live", since: 5 },
      { id, name: "Box1", state: "stale", since: null },
    ]);

    win.socket.feed({ t: "sub", stream: p.srv, cursor: null } as never);
    await win.socket.until(() => win.rowsOf(id).length > 0, "the catch-up row");
    expect(win.rowsOf(id).at(-1)!.body).toEqual({ id, name: "Box1", state: "stale", since: null });

    link.set({ kind: "live", since: 700 });
    await win.socket.until(() => (win.rowsOf(id).at(-1)?.body as ServerRow | undefined)?.state === "live", "the live row");
    expect(win.rowsOf(id).at(-1)!.body).toEqual({ id, name: "Box1", state: "live", since: 700 });

    link.set({ kind: "waiting", until: 900, error: "offline" });
    await win.socket.until(() => (win.rowsOf(id).at(-1)?.body as ServerRow | undefined)?.state === "stale", "the stale row");
    expect(win.rowsOf(id).at(-1)!.body).toEqual({ id, name: "Box1", state: "stale", since: 700 });

    // A link that stopped for good is gone, and the row says why (diverged: the remedy is retry()).
    link.set({ kind: "stopped", reason: "diverged", message: "the satellite's log diverged" });
    await win.socket.until(() => (win.rowsOf(id).at(-1)?.body as ServerRow | undefined)?.state === "gone", "the gone row");
    expect(win.rowsOf(id).at(-1)!.body).toEqual({ id, name: "Box1", state: "gone", since: null, stopped: "diverged" });

    // A rename and a removal are rows too; the removed one stays as `gone` with when it was removed.
    await p.own.run(cmd({ type: "satellites.rename", satelliteId: id, name: "Renamed" }));
    await win.socket.until(() => (win.rowsOf(id).at(-1)?.body as ServerRow | undefined)?.name === "Renamed", "the renamed row");
    const removed = (await p.own.run(cmd({ type: "satellites.remove", satelliteId: id }))) as { satellite: { state: string } };
    expect(removed.satellite.state).toBe("gone");
    expect(link.stopped).toBe(true);
    await win.socket.until(() => (win.rowsOf(id).at(-1)?.body as ServerRow | undefined)?.stopped === undefined, "the removed row");
    const last = win.rowsOf(id).at(-1)!.body as ServerRow;
    expect(last).toMatchObject({ id, name: "Renamed", state: "gone" });
    expect(last.since).toEqual(expect.any(Number));
    // Never a second welcome: the changes came as rows on the one attach.
    expect(win.socket.frames().filter((frame) => frame.t === "welcome")).toHaveLength(1);
    // A removed satellite is not in a new welcome (only its `gone` row).
    expect(p.own.servers.entries()).toEqual([]);
  });

  it("an unchanged state writes no row (no rev moves); the plan is made again inside the write", async () => {
    const p = await primary();
    const { satellite } = (await p.own.run(cmd({ type: "satellites.add", alias: "box2", name: "Box2" }))) as { satellite: { id: string } };
    await p.own.servers.sync();
    const rev = () => Number(p.reader().prepare("SELECT MAX(rev) AS rev FROM rows WHERE stream = ?").get(p.srv)?.rev ?? 0);
    const before = rev();
    expect(await p.own.servers.sync()).toBe(0);
    expect(rev()).toBe(before);
    // The link goes live between the plan on the reader and the write: the write's own plan is what is written (CS-02).
    let current: PeerLinkStatus = { satelliteId: satellite.id, state: { kind: "connecting" }, linkedAt: null, bundle: null, offers: NO_OFFERS };
    const racing = new SatelliteServers({
      registry: p.own.registry, links: { statuses: () => [current], onChange: () => () => undefined },
      submit: (command) => {
        current = { ...current, state: { kind: "live", since: 10 }, linkedAt: 10 };
        return p.store.submit((tx) => command(tx));
      },
      reader: p.reader, ownStream: p.srv, rowsWritten: () => undefined, log: () => undefined,
    });
    current = { ...current, state: { kind: "stopped", reason: "incompatible", message: "x" } };
    expect(await racing.sync()).toBe(1);
    const body = JSON.parse(String(p.reader().prepare("SELECT body FROM rows WHERE stream = ? AND key = ?").get(p.srv, `server:${satellite.id}`)!.body)) as ServerRow;
    expect(body).toEqual({ id: satellite.id, name: "Box2", state: "live", since: 10 });
  });

  it("switch off: no satellite in welcome and every server: row is deleted (a tombstone, never an omission); on again: back", async () => {
    const p = await primary();
    const { satellite } = (await p.own.run(cmd({ type: "satellites.add", alias: "box3", name: "Box3" }))) as { satellite: { id: string } };
    await p.own.servers.sync();
    const win = openWindow(p, () => p.own.servers.entries());
    await win.socket.until(() => win.welcome() !== undefined, "the welcome");
    win.socket.feed({ t: "sub", stream: p.srv, cursor: null } as never);
    await win.socket.until(() => win.rowsOf(satellite.id).length > 0, "the catch-up row");

    p.setSwitch(false);
    expect(p.own.servers.entries()).toEqual([]);
    // The poll is what notices a setting (no change event): a second SatelliteServers polling fast stands in for it.
    const fast = new SatelliteServers({
      registry: p.own.registry, links: p.own.links, submit: (command) => p.store.submit((tx) => command(tx)), reader: p.reader,
      ownStream: p.srv, rowsWritten: () => p.feeds.notify(p.srv), log: () => undefined, pollMs: 20,
    });
    cleanups.push(() => fast.close());
    fast.start();
    await win.socket.until(() => win.rowsOf(satellite.id).at(-1)?.deleted === true, "the tombstone");
    const second = openWindow(p, () => p.own.servers.entries());
    await second.socket.until(() => second.welcome() !== undefined, "the second welcome");
    expect(second.welcome()!.servers.map((server) => server.id)).toEqual([p.serverId]);

    p.setSwitch(true);
    await win.socket.until(() => win.rowsOf(satellite.id).at(-1)?.deleted !== true, "the row again");
    expect(win.rowsOf(satellite.id).at(-1)!.body).toMatchObject({ id: satellite.id, state: "stale" });
  });
});

describe("R15: a start with the switch off (CS-19)", () => {
  it("loads the satellite module when an earlier run left server: rows (its first sync deletes them), else nothing loads", async () => {
    const p = await primary();
    const at = (over: Partial<Parameters<typeof satellitesAtStart>[0]> = {}) =>
      satellitesAtStart({ satellite: false, switchOn: false, reader: p.reader(), ownStream: p.srv, ...over });
    // A fresh primary with the switch off loads nothing (start as before R15); with the switch on it does.
    expect(at()).toBe(false);
    expect(at({ switchOn: true })).toBe(true);
    const { satellite } = (await p.own.run(cmd({ type: "satellites.add", alias: "box4", name: "Box4" }))) as { satellite: { id: string } };
    await p.own.servers.sync();
    const deletedOf = () => Number(p.reader().prepare("SELECT deleted FROM rows WHERE stream = ? AND key = ?").get(p.srv, `server:${satellite.id}`)?.deleted);
    expect(deletedOf()).toBe(0);
    // The run ends; the next one starts with the switch off and finds the row: the module loads and deletes it.
    p.own.close();
    p.setSwitch(false);
    expect(at()).toBe(true);
    expect(at({ satellite: true, switchOn: true })).toBe(false);
    const next = satelliteCommands({ dataDir: p.settingsDir, store: p.store, reader: p.reader, ownTable: { stream: p.srv, rowsWritten: () => p.feeds.notify(p.srv) } });
    cleanups.push(async () => { await next.close(); });
    await next.servers.sync();
    expect(deletedOf()).toBe(1);
    expect(at()).toBe(false);
  });
});

describe("R15: welcome.servers bounds (CS-10) and failures", () => {
  const p = { serverId: "server-1", srv: "srv:server-1" as StreamId, feeds: new TableFeeds({ reader: () => { throw new Error("unused"); }, ownStream: "srv:server-1" }) };
  const entry = (n: number, name = "中".repeat(SERVER_NAME_MAX)): WelcomeServer => ({ id: `s${n.toString(16).padStart(16, "0")}`, name, state: "stale", since: Number.MAX_SAFE_INTEGER });

  it("the largest welcome (this machine and 63 satellites, every name at its 200-unit cap in 3-byte characters) is one frame that decodes", async () => {
    const many = Array.from({ length: 70 }, (_, n) => entry(n));
    const win = openWindow(p, () => many, { serverName: "中".repeat(SERVER_NAME_MAX) });
    await win.socket.until(() => win.welcome() !== undefined, "the welcome");
    const servers = win.welcome()!.servers;
    expect(servers).toHaveLength(1 + MAX_SATELLITES);
    expect(servers.slice(1)).toEqual(many.slice(0, MAX_SATELLITES));
    const encoded = encodeFrame(win.welcome()!, "server", LOCAL);
    expect(encoded.ok).toBe(true);
    if (encoded.ok) expect(Buffer.byteLength(encoded.text, "utf8")).toBeLessThan(FRAME_LIMIT);
  });

  it("an entry with this server's id or a repeated id is left out; a failing list is this server alone, logged", async () => {
    const win = openWindow(p, () => [entry(1), { ...entry(2), id: "server-1" }, entry(1), entry(3)]);
    await win.socket.until(() => win.welcome() !== undefined, "the welcome");
    expect(win.welcome()!.servers.map((server) => server.id)).toEqual(["server-1", entry(1).id, entry(3).id]);

    const failing = openWindow(p, () => { throw new Error("registry\nbroken"); });
    await failing.socket.until(() => failing.welcome() !== undefined, "the welcome");
    expect(failing.welcome()!.servers.map((server) => server.id)).toEqual(["server-1"]);
    expect(failing.log.some((line) => line.includes("satellite servers"))).toBe(true);
  });

  it("entries() never throws: a registry that fails is no satellite, logged", () => {
    const log: string[] = [];
    const servers = new SatelliteServers({
      registry: { switchOn: () => true, list: () => { throw new Error("db\u0007gone"); }, all: () => [] },
      links: { statuses: () => [], onChange: () => () => undefined },
      submit: async () => { throw new Error("unused"); }, reader: () => { throw new Error("unused"); },
      ownStream: "srv:x", rowsWritten: () => undefined, log: (line) => log.push(line),
    });
    expect(servers.entries()).toEqual([]);
    expect(log).toEqual(["satellite servers: db\\u0007gone"]);
  });
});

describe("R15: satelliteRow (live / stale / gone)", () => {
  const base: Satellite = {
    id: "s0123456789abcdef", alias: "box", name: "Box", folders: [], bundle: null, state: "ready", addedAt: 1, setupAt: 2, removedAt: null,
  };
  const status = (state: PeerLinkState, linkedAt: number | null = null): PeerLinkStatus => ({ satelliteId: base.id, state, linkedAt, bundle: null, offers: NO_OFFERS });

  it.each<[string, Satellite, PeerLinkStatus | undefined, ServerRow]>([
    ["no link yet: stale, never linked", base, undefined, { id: base.id, name: "Box", state: "stale", since: null }],
    ["off", base, status({ kind: "off" }), { id: base.id, name: "Box", state: "stale", since: null }],
    ["connecting after a session", base, status({ kind: "connecting" }, 40), { id: base.id, name: "Box", state: "stale", since: 40 }],
    ["waiting to retry", base, status({ kind: "waiting", until: 99, error: "offline" }, 40), { id: base.id, name: "Box", state: "stale", since: 40 }],
    ["live", base, status({ kind: "live", since: 50 }, 50), { id: base.id, name: "Box", state: "live", since: 50 }],
    ["stopped (token): gone, says why", base, status({ kind: "stopped", reason: "token", message: "x" }, 50), { id: base.id, name: "Box", state: "gone", since: null, stopped: "token" }],
    ["removed, even with a live link", { ...base, state: "gone", removedAt: 77 }, status({ kind: "live", since: 50 }, 50), { id: base.id, name: "Box", state: "gone", since: 77 }],
    ["corrupt row", { ...base, corrupt: true, state: "setup" }, status({ kind: "live", since: 50 }, 50), { id: base.id, name: "Box", state: "gone", since: null }],
  ])("%s", (_what, satellite, linkStatus, want) => {
    const row = satelliteRow(satellite, linkStatus);
    expect(row).toEqual(want);
    expect(ServerRow.safeParse(row).success).toBe(true);
    const entry = satelliteEntry(satellite, linkStatus);
    expect(WelcomeServer.safeParse(entry).success).toBe(true);
    expect(entry).not.toHaveProperty("stopped");
  });

  it("a corrupt row's name is one clean line; an id that cannot name a server is no entry", () => {
    const odd = { ...base, corrupt: true as const, state: "setup" as const, name: " a\nb\u0007 c " };
    expect(satelliteRow(odd, undefined)!.name).toBe("a\\u000ab\\u0007\\u2028c");
    expect(ServerRow.safeParse(satelliteRow(odd, undefined)).success).toBe(true);
    expect(satelliteRow({ ...odd, name: "  ", alias: "" }, undefined)!.name).toBe(base.id);
    expect(satelliteRow({ ...base, corrupt: true, id: "../x y" }, undefined)).toBeNull();
    expect(ServerRow.safeParse({ id: base.id, name: "a\nb", state: "live", since: null }).success).toBe(false);
  });
});

describe("R15: this server's name", () => {
  it("is the name the user gave, else the host name (a trailing .local dropped), else a fallback; never \"This Mac\"", () => {
    expect(serverNameFrom({ serverName: "Studio" }, () => "box")).toBe("Studio");
    expect(serverNameFrom({}, () => "Pat-MacBook.local")).toBe("Pat-MacBook");
    expect(serverNameFrom({ serverName: "   " }, () => "linux-box")).toBe("linux-box");
    expect(serverNameFrom({ serverName: 42 }, () => "linux-box")).toBe("linux-box");
    // CS-01: a key on the prototype is not a setting.
    expect(serverNameFrom(Object.create({ serverName: "inherited" }) as Record<string, unknown>, () => "linux-box")).toBe("linux-box");
    expect(hostServerName(() => { throw new Error("no host"); })).toBe(SERVER_NAME_FALLBACK);
    expect(hostServerName(() => "")).toBe(SERVER_NAME_FALLBACK);
    expect(hostServerName()).not.toBe("This Mac");
    expect(serverName()).not.toBe("This Mac");
  });

  it("outside text is one clean line, cut to 200 units without splitting a character", () => {
    expect(cleanServerName("a\r\nb\u0000 c\t d")).toBe("a\\u000d\\u000ab\\u0000\\u2029c\\u0009 d");
    const cut = cleanServerName("😀".repeat(150))!;
    expect(cut.length).toBe(SERVER_NAME_MAX);
    expect(cut).toBe("😀".repeat(100));
    expect(cleanServerName(`x${"😀".repeat(150)}`)!.length).toBe(SERVER_NAME_MAX - 1);
    expect(WelcomeServer.safeParse({ id: "server-1", name: cut, state: "live", since: 0 }).success).toBe(true);
    expect(cleanServerName(undefined)).toBeNull();
  });

  it("chooseServerName keeps the name from the settings read at start; serverName() then answers it", () => {
    expect(chooseServerName({})).toBe(hostServerName());
    expect(chooseServerName({ serverName: "Lab\nbox" })).toBe("Lab\\u000abox");
    expect(serverName()).toBe("Lab\\u000abox");
    expect(chooseServerName({ serverName: null })).toBe(hostServerName());
    expect(serverName()).toBe(hostServerName());
  });
});
