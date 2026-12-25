// @vitest-environment jsdom
// What the Remote v1 page keeps for opening without a network (web-remote/src/offline.ts, sw.js, update.ts): kept bot
// lists and chats shown before the host answers and never over what it has said; nothing in them actionable; deleted on
// removal and revocation (not when merely offline), with a write on its way and across two tabs; bounded; broken or
// missing storage harmless; and the page's own files kept by version. Scripted host, in-memory storage, no real network
// (IndexedDB and the worker in a real browser: web-remote/measure).
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash, webcrypto } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { RemoteApp, type RemoteChat } from "../../web-remote/src/app";
import { HostConnection as LiveConnection, type CallResult, type ConnState, type HostConnection, type HostConnectionOptions, type Pairing } from "../../web-remote/src/client";
import { idbBackend, LIMITS, OfflineCache, type Backend, type Plan } from "../../web-remote/src/offline";
import { MemoryKeyValue, PageStore } from "../../web-remote/src/store";
import { keepPageCurrent } from "../../web-remote/src/update";

class Memory implements Backend {
  meta = new Map<string, unknown>();
  body = new Map<string, unknown>();
  writes = 0;
  broken = false;
  /** Held until resolved: a slow disk. */
  gate: Promise<void> | null = null;
  async transact(plan: (metas: Map<string, unknown>) => Plan): Promise<void> {
    if (this.broken) throw new Error("QuotaExceededError");
    const { put = [], remove = [] } = plan(new Map(this.meta));
    if (put.length || remove.length) this.writes++;
    for (const key of remove) { this.meta.delete(key); this.body.delete(key); }
    for (const item of put) { this.meta.set(item.key, item.meta); if (item.data !== undefined) this.body.set(item.key, item.data); }
  }
  async data(keys: string[]): Promise<Map<string, unknown>> {
    if (this.gate) await this.gate;
    if (this.broken) throw new Error("UnknownError");
    return new Map(keys.map((key) => [key, this.body.get(key)]));
  }
  /** What is kept, tombstones aside. */
  get kept(): string[] { return [...this.meta.keys()].filter((key) => !key.startsWith("X:")).sort(); }
}

class Scripted {
  sent: Array<{ op: string; args: Record<string, unknown> }> = [];
  features = 2;
  options!: HostConnectionOptions;
  constructor(private readonly answer: (op: string, args: Record<string, unknown>) => unknown, private readonly live: boolean, private readonly late: Promise<void> | null) {}
  /** As `HostConnection` on the host's `ready`. */
  start(): void {
    const ready = () => { this.options.onState?.("live"); this.options.onChanged?.(null); };
    if (!this.live) return;
    if (this.late) void this.late.then(ready); else ready();
  }
  stop(): void {}
  resume(): void {}
  call(op: string, args: Record<string, unknown> = {}): Promise<CallResult> {
    this.sent.push({ op, args });
    const result = this.live ? this.answer(op, args) : null;
    return result ? Promise.resolve({ ok: true, result }) : new Promise(() => undefined);
  }
}

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: 0 };
const owner = { hostId: "H1", deviceId: "d1" };
const bot = (id: string, over: Record<string, unknown> = {}) => ({ h: `bot-${id}`, id, name: `name-${id}`, role: "bot", avatar: "", parent: null, phase: "awake", working: true, unread: 0, approvals: 0, problem: null, job: null, doing: "digging", workers: [], ...over });
const choices = [{ label: "Fast", detail: null, recommended: false }, { label: "Slow", detail: null, recommended: false }];
const asked = { h: "wait-1", botId: "B1", messageId: "q1", text: "Which way?", question: "Which way?", choices, at: null, answerable: true };
const line = (id: string, text: string, over: Record<string, unknown> = {}) => ({ h: `h-${id}`, id, role: "bot", text, time: "", state: "done", cut: false, ...over });
const chat: RemoteChat = { botId: "B1", more: false, running: { turnId: "t1", replyId: "r1", steps: ["Reading"] }, lines: [line("q1", "Which way?", { choices, chosen: null, answerable: true }), line("r1", "half a rep", { state: "streaming" })] };
const hostSays = (lines: RemoteChat = chat, bots = [bot("B1")]) => (op: string) => op === "bots.list" ? { bots, waiting: [asked] } : op === "chat.read" ? lines : null;

const apps: RemoteApp[] = [];
function mount(backend: Backend | null, options: { live?: boolean; kv?: MemoryKeyValue; answer?: (op: string, args: Record<string, unknown>) => unknown; delayMs?: number; ready?: Promise<void>; pair?: () => Promise<Pairing> } = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const kv = options.kv ?? new MemoryKeyValue();
  const store = new PageStore(kv);
  if (!options.kv) store.savePairing(pairing);
  const offline = new OfflineCache(backend, { delayMs: options.delayMs ?? 60_000 });
  let conn!: Scripted;
  const app = new RemoteApp(root, {
    store, offline, url: "ws://relay.test/ws", pair: options.pair ?? (async () => pairing), takeFragment: () => "", listGapMs: 0, readGapMs: 0, viewport: null, visible: () => true,
    frame: (run) => run(),
    connect: (_pairing, connOptions) => { conn = new Scripted(options.answer ?? hostSays(), options.live !== false, options.ready ?? null); conn.options = connOptions; return conn as never; },
  });
  apps.push(app);
  return { app, root, store, kv, offline, conn: () => conn };
}
// CS-08: fixed delay kept — a zero timer only drains what is already queued (the scripted host answers at once).
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async (offline: OfflineCache) => { await flush(); await offline.flush(); };

/** A page that read the list and the chat, then closed. */
async function visited(backend: Memory, answer = hostSays()) {
  const first = mount(backend, { answer });
  await flush();
  first.app.openChat("B1");
  await flush();
  await settle(first.offline);
  first.app.pause();
  document.body.replaceChildren();
  return first.kv;
}

afterEach(() => { for (const app of apps.splice(0)) app.pause(); document.body.replaceChildren(); vi.useRealTimers(); });

describe("remote v1 page: kept content", () => {
  it("shows the kept list and chat with no network, marked as earlier, with nothing to act on", async () => {
    const backend = new Memory();
    const kv = await visited(backend);
    const { app, root, conn, offline } = mount(backend, { live: false, kv });
    await settle(offline);
    expect(app.hosts.get("H1")!.bots.map((item) => item.name)).toEqual(["name-B1"]);
    // Nothing is shown as going on now.
    expect(app.hosts.get("H1")!.bots[0]).toMatchObject({ working: false, doing: null, workers: [] });
    expect(root.querySelector(".strip")?.textContent).toMatch(/\d/);
    app.openChat("B1");
    await flush();
    expect(root.querySelector(".lines")!.textContent).toContain("half a rep");
    expect(root.querySelector(".strip.kept")).not.toBeNull();
    expect(app.chat!.running).toBeNull();
    expect(root.querySelector(".other-input:not([disabled])")).toBeNull();
    expect([...root.querySelectorAll<HTMLButtonElement>(".lines .choice")].map((button) => button.disabled)).toEqual([true, true]);
    await app.choose(app.chat!.lines[0]!, 0);
    await app.stop();
    expect(conn().sent.filter((item) => item.op !== "chat.read")).toEqual([]);
  });

  it("catches up by hash once the host answers, and only then lets the question be answered", async () => {
    const backend = new Memory();
    const kv = await visited(backend);
    const again = mount(backend, { live: false, kv });
    await settle(again.offline);
    again.app.openChat("B1");
    await flush();
    expect(again.conn().sent.find((item) => item.op === "chat.read")!.args).toMatchObject({ limit: 60, have: ["h-q1"] });
    document.body.replaceChildren();
    let ready!: () => void;
    const has = (args: Record<string, unknown>, hash: string) => (args.have as string[]).includes(hash);
    const live = mount(backend, { kv, ready: new Promise((resolve) => { ready = resolve; }), answer: (op, args) => {
      if (op === "bots.list") return { bots: [has(args, "bot-B1") ? { h: "bot-B1", same: true } : bot("B1")], waiting: [has(args, "wait-1") ? { h: "wait-1", same: true } : asked] };
      return op === "chat.read" ? { ...chat, lines: [has(args, "h-q1") ? { h: "h-q1", same: true } : chat.lines[0]] } : null;
    } });
    await settle(live.offline);
    ready();
    await flush();
    expect(live.conn().sent[0]).toMatchObject({ op: "bots.list", args: { have: ["bot-B1", "wait-1"] } });
    live.app.openChat("B1");
    await flush();
    expect(live.root.querySelector(".strip")).toBeNull();
    expect([...live.root.querySelectorAll<HTMLButtonElement>(".lines .choice")].map((button) => button.disabled)).toEqual([false, false]);
  });

  it("never puts kept content over what the host has already said", async () => {
    const backend = new Memory();
    const kv = await visited(backend);
    let release!: () => void;
    backend.gate = new Promise((resolve) => { release = resolve; });
    const newer: RemoteChat = { botId: "B1", more: false, running: null, lines: [line("n1", "newer words")] };
    const { app, root, offline } = mount(backend, { kv, answer: hostSays(newer, [bot("B1", { name: "renamed" })]) });
    app.openChat("B1");
    await flush();
    release();
    await settle(offline);
    expect(root.querySelector(".lines")!.textContent).toContain("newer words");
    expect(root.querySelector(".lines")!.textContent).not.toContain("half a rep");
    // Nor is the chat already read taken for the kept one (marked as earlier, its question dead).
    expect(root.querySelector(".strip")).toBeNull();
    app.openChat("B1");
    await flush();
    expect(root.querySelector(".lines")!.textContent).not.toContain("half a rep");
    expect(app.hosts.get("H1")!.bots[0]!.name).toBe("renamed");
    expect(app.hosts.get("H1")!.stored).toBe(false);
  });

  it("writes a growing reply once a window, not once a piece, and keeps no running reply or chart document", async () => {
    vi.useFakeTimers();
    const backend = new Memory();
    const offline = new OfflineCache(backend);
    for (let i = 0; i < 50; i++) offline.chat(owner, { ...chat, lines: [line("r1", "x".repeat(i), { state: "streaming", renders: [{ id: "c1", title: "Chart", height: 100 }] })] }, i);
    expect(backend.writes).toBe(0);
    await vi.advanceTimersByTimeAsync(LIMITS.delayMs);
    expect(backend.writes).toBe(1);
    const stored = JSON.parse(String(backend.body.get("C:H1/B1")));
    expect(stored.running).toBeNull();
    expect(stored.lines).toEqual([{ id: "r1", role: "bot", text: "x".repeat(49), time: "", state: null, cut: false, renders: [{ id: "c1", title: "Chart", height: 100 }] }]);
  });

  it("shows a place holder for a kept chat's chart with no network, asking for nothing", async () => {
    const backend = new Memory();
    const charted: RemoteChat = { botId: "B1", more: false, running: null, lines: [line("c", "see", { renders: [{ id: "c1", title: "Chart", height: 100 }] })] };
    const kv = await visited(backend, hostSays(charted));
    const { app, root, conn, offline } = mount(backend, { live: false, kv });
    await settle(offline);
    app.openChat("B1");
    await flush();
    expect(root.querySelector(".render-note")?.textContent).toMatch(/once connected/);
    expect(root.querySelector("iframe")).toBeNull();
    expect(conn().sent.map((item) => item.op)).not.toContain("render.get");
  });
});

describe("remote v1 page: deleting what was kept", () => {
  it("removing a host deletes its chats, also with a write still waiting, and the next open finds nothing", async () => {
    const backend = new Memory();
    const kv = await visited(backend);
    expect(backend.kept).toEqual(["C:H1/B1", "L:H1"]);
    const { app, offline, root } = mount(backend, { kv });
    await flush();
    app.openChat("B1");
    await flush();
    app.removeHost("H1");
    await settle(offline);
    expect(backend.kept).toEqual([]);
    expect(root.querySelector(".lines")!.textContent).toBe("");
  });

  it("a revocation deletes; connecting and offline delete nothing", async () => {
    const backend = new Memory();
    const kv = await visited(backend);
    const { conn, offline, app } = mount(backend, { live: false, kv });
    await settle(offline);
    for (const state of ["connecting", "offline", "connecting"] as ConnState[]) conn().options.onState?.(state);
    await settle(offline);
    expect(backend.kept).toEqual(["C:H1/B1", "L:H1"]);
    conn().options.onState?.("revoked");
    await settle(offline);
    expect(backend.kept).toEqual([]);
    expect(app.hosts.get("H1")!.bots).toEqual([]);
  });

  it("the connection: refusals revoke only while it is refused; no network and an offline host never do", () => {
    vi.useFakeTimers();
    const made: Array<{ emit(type: string, data?: string): void }> = [];
    vi.stubGlobal("WebSocket", class {
      private readonly on = new Map<string, (event: { data?: string }) => void>();
      constructor() { made.push(this as never); }
      addEventListener(type: string, listener: () => void) { this.on.set(type, listener); }
      emit(type: string, data?: string) { this.on.get(type)?.({ data }); }
      send() {} close() {}
    });
    const conn = new LiveConnection(pairing, { url: "ws://relay/ws", backoffMs: [100] });
    const attempt = (code?: string) => {
      const socket = made.at(-1)!;
      if (code) socket.emit("message", JSON.stringify({ t: "error", code }));
      socket.emit("close");
      vi.advanceTimersByTime(100);
    };
    try {
      conn.start();
      for (let i = 0; i < 3; i++) attempt("denied");
      vi.advanceTimersByTime(20_000);
      // The network is gone, then the host is: neither is a refusal, however long after three of them.
      for (let i = 0; i < 5; i++) attempt();
      for (let i = 0; i < 5; i++) attempt("desk_offline");
      expect(conn.connState).not.toBe("revoked");
      attempt("denied");
      expect(conn.connState).toBe("revoked");
    } finally {
      conn.stop();
      vi.unstubAllGlobals();
    }
  });

  it("two tabs: a removal in one refuses the other's write, waiting or later", async () => {
    const backend = new Memory();
    const a = new OfflineCache(backend), b = new OfflineCache(backend);
    a.list(owner, [bot("B1")], [], false, 1);
    a.chat(owner, chat, 1);
    await a.flush();
    a.chat(owner, chat, 2); // waiting in tab A
    await b.purge(owner, "removed");
    await a.flush();
    a.list(owner, [bot("B1")], [], false, 3);
    await a.flush();
    expect(backend.kept).toEqual([]);
    await a.revive(owner); // a late `ready`: a removal is for good
    a.chat(owner, chat, 4);
    await a.flush();
    expect(backend.kept).toEqual([]);
    // Paired again: a new device, kept as usual.
    a.chat({ hostId: "H1", deviceId: "d2" }, chat, 5);
    await a.flush();
    expect(backend.kept).toEqual(["C:H1/B1"]);
  });

  it("a revoked pairing is kept again only once the host takes it", async () => {
    const backend = new Memory();
    const a = new OfflineCache(backend);
    await a.purge(owner, "revoked");
    a.chat(owner, chat, 1);
    await a.flush();
    expect(backend.kept).toEqual([]);
    await a.revive(owner);
    a.chat(owner, chat, 2);
    await a.flush();
    expect(backend.kept).toEqual(["C:H1/B1"]);
  });

  it("a bot out of scope loses its chat at the next list read; a cut list takes nothing", async () => {
    const backend = new Memory();
    const kv = await visited(backend);
    const cut = mount(backend, { kv, answer: (op) => op === "bots.list" ? { bots: [], waiting: [], cut: true } : null });
    await settle(cut.offline);
    expect(backend.kept).toContain("C:H1/B1");
    document.body.replaceChildren();
    const gone = mount(backend, { kv, answer: (op) => op === "bots.list" ? { bots: [bot("B2")], waiting: [] } : null });
    await settle(gone.offline);
    expect(backend.kept).toEqual(["L:H1"]);
    gone.app.openChat("B1");
    await flush();
    expect(gone.app.chat).toBeNull();
  });

  it("a read asked before the bot left the scope brings nothing back, in this tab or another", async () => {
    const backend = new Memory();
    const a = new OfflineCache(backend), b = new OfflineCache(backend);
    a.list(owner, [bot("B1")], [], false, 10);
    a.chat(owner, chat, 11); // both waiting in tab A
    b.list(owner, [bot("B2")], [], false, 20);
    await b.flush();
    await a.flush();
    expect(backend.kept).toEqual(["L:H1"]);
    expect(JSON.parse(String(backend.body.get("L:H1"))).bots.map((item: { id: string }) => item.id)).toEqual(["B2"]);
  });

  it("an older read never replaces a newer chat", async () => {
    const backend = new Memory();
    const a = new OfflineCache(backend), b = new OfflineCache(backend);
    a.chat(owner, { ...chat, lines: [line("l", "older")] }, 10);
    b.chat(owner, { ...chat, lines: [line("l", "newer")] }, 20);
    await b.flush();
    await a.flush();
    expect(String(backend.body.get("C:H1/B1"))).toContain("newer");
  });

  it("pairing the same host again deletes what the earlier pairing kept", async () => {
    const backend = new Memory();
    const kv = await visited(backend);
    const { app, offline } = mount(backend, { kv, live: false, pair: async () => ({ ...pairing, deviceId: "d2" }) });
    await settle(offline);
    app.pairLink = { v: 1, relayRoom: pairing.room, hostId: "H1", hostName: "Studio", secret: "s".repeat(43) };
    await app.pairNow("phone");
    await settle(offline);
    expect(backend.kept).toEqual([]);
    expect(app.chat).toBeNull();
  });

  it("acts on nothing kept while the host is connected but has not been read", async () => {
    const backend = new Memory();
    const kv = await visited(backend);
    const { app, root, conn, offline } = mount(backend, { kv, answer: () => null });
    await settle(offline);
    app.openChat("B1");
    await flush();
    expect(app.hosts.get("H1")!.state).toBe("live");
    expect(root.querySelector(".other-input:not([disabled])")).toBeNull();
    await app.choose(app.chat!.lines[0]!, 0);
    expect(conn().sent.map((item) => item.op).filter((op) => op !== "bots.list" && op !== "chat.read")).toEqual([]);
  });

  it("opening drops what belongs to no pairing (a removal the page closed on)", async () => {
    const backend = new Memory();
    const a = new OfflineCache(backend);
    a.chat(owner, chat, 1);
    a.chat({ hostId: "H9", deviceId: "d9" }, chat, 1);
    a.chat({ hostId: "H1", deviceId: "d0" }, { ...chat, botId: "old-pairing" }, 1);
    await a.flush();
    await new OfflineCache(backend).load([owner]);
    expect(backend.kept).toEqual(["C:H1/B1"]);
  });
});

describe("remote v1 page: the bounds and broken storage", () => {
  const named = (id: string, text = "hi"): RemoteChat => ({ botId: id, more: false, running: null, lines: [line("l", text)] });

  it("keeps 20 chats, the one looked at longest ago going first", async () => {
    const backend = new Memory();
    const cache = new OfflineCache(backend);
    for (let i = 0; i < LIMITS.chats; i++) cache.chat(owner, named(`B${i}`), i);
    await cache.flush();
    cache.viewed(owner, "B0", 100);
    cache.chat(owner, named("new"), 101);
    await cache.flush();
    expect(backend.kept).toHaveLength(LIMITS.chats);
    expect(backend.kept).toContain("C:H1/B0");
    expect(backend.kept).not.toContain("C:H1/B1");
  });

  it("bounds the lines and bytes of a chat and of all of them, counted as UTF-8", async () => {
    const backend = new Memory();
    const cache = new OfflineCache(backend);
    cache.chat(owner, { ...named("many"), lines: Array.from({ length: 80 }, (_, i) => line(`l${i}`, "短")) }, 1);
    cache.chat(owner, { ...named("wide"), lines: Array.from({ length: 40 }, (_, i) => line(`w${i}`, "語".repeat(4_000))) }, 2);
    await cache.flush();
    const many = JSON.parse(String(backend.body.get("C:H1/many")));
    expect([many.lines.length, many.lines[0].id, many.more]).toEqual([LIMITS.lines, "l40", true]);
    const wide = String(backend.body.get("C:H1/wide"));
    expect(Buffer.byteLength(wide)).toBeLessThanOrEqual(LIMITS.chatBytes);
    expect(JSON.parse(wide).lines.at(-1).id).toBe("w39");
    for (let i = 0; i < 12; i++) cache.chat(owner, { ...named(`big${i}`), lines: [line("l", "a".repeat(200 * 1024))] }, 10 + i);
    await cache.flush();
    const total = [...backend.body.values()].reduce<number>((sum, text) => sum + Buffer.byteLength(String(text)), 0);
    expect(total).toBeLessThanOrEqual(LIMITS.bytes);
    expect(backend.kept).toContain("C:H1/big11");
    expect(backend.kept).not.toContain("C:H1/big0");
  });

  it("drops what it cannot read and shows the rest", async () => {
    const backend = new Memory();
    const cache = new OfflineCache(backend);
    cache.list(owner, [bot("B1")], [], false, 1);
    for (const id of ["B1", "bad-json", "bad-shape", "gone"]) cache.chat(owner, named(id), 2);
    cache.list(owner, [bot("B1"), bot("bad-json"), bot("bad-shape"), bot("gone")], [], false, 1);
    await cache.flush();
    backend.body.set("C:H1/bad-json", "{");
    backend.body.set("C:H1/bad-shape", JSON.stringify({ botId: "bad-shape", lines: [{ id: 3 }] }));
    backend.body.delete("C:H1/gone");
    backend.meta.set("junk", "not a record");
    const stored = (await new OfflineCache(backend).load([owner])).get("H1")!;
    expect(stored.chats.map((item) => item.botId)).toEqual(["B1"]);
    expect(backend.kept).toEqual(["C:H1/B1", "L:H1"]);
  });

  it("works as without it when storage is missing, full or will not open", async () => {
    const full = new Memory();
    full.broken = true;
    const refusing = idbBackend({ open: () => { const request = {} as IDBOpenDBRequest; queueMicrotask(() => request.onerror?.(new Event("error"))); return request; }, deleteDatabase: () => undefined } as never);
    for (const backend of [null, full, refusing]) {
      const { app, root, offline, store } = mount(backend);
      await flush();
      app.openChat("B1");
      await flush();
      await settle(offline);
      expect(root.querySelector(".lines")!.textContent).toContain("Which way?");
      app.removeHost("H1");
      await settle(offline);
      expect(store.pairings()).toEqual([]);
      app.pause();
      document.body.replaceChildren();
    }
  });
});

describe("remote v1 page: its own files kept (sw.js)", () => {
  const source = readFileSync(join(__dirname, "../../web-remote/sw.js"), "utf8");
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");

  /** The worker in a bare context: a server answering from `server`, caches in memory. */
  function worker(version: string, files: Record<string, string>, server: Map<string, string>, stores: Map<string, Map<string, Response>>, later: Record<string, string> = {}, broken: { fetch?: string; put?: boolean; open?: boolean } = {}) {
    const listeners = new Map<string, (event: unknown) => void>();
    const fetched: string[] = [];
    const caches = {
      open: async (name: string) => {
        if (broken.open) throw new Error("UnknownError");
        const map = stores.get(name) ?? new Map<string, Response>();
        stores.set(name, map);
        return { put: async (key: string, value: Response) => { if (broken.put) throw new Error("QuotaExceededError"); map.set(key, value); }, match: async (key: string) => map.get(key)?.clone() };
      },
      keys: async () => [...stores.keys()],
      match: async (key: string) => [...stores.values()].find((map) => map.has(key))?.get(key)?.clone(),
      delete: async (name: string) => stores.delete(name),
    };
    const fetch = async (input: string | { url: string }) => {
      const path = typeof input === "string" ? input : new URL(input.url).pathname;
      fetched.push(path);
      if (path === broken.fetch) throw new TypeError("Failed to fetch");
      return new Response(server.get(path) ?? "missing", { status: server.has(path) ? 200 : 404, headers: { "content-security-policy": path === "/card.html" ? "sandbox allow-scripts" : "default-src 'none'" } });
    };
    const self = { location: { origin: "https://relay.test" }, skipWaiting: vi.fn(async () => undefined), clients: { claim: async () => undefined }, addEventListener: (type: string, run: (event: unknown) => void) => listeners.set(type, run) };
    const hashes = Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha(text)]));
    const lazy = Object.fromEntries(Object.entries(later).map(([name, text]) => [name, sha(text)]));
    runInNewContext(`const VERSION = ${JSON.stringify(version)};\nconst FILES = ${JSON.stringify(hashes)};\nconst LAZY = ${JSON.stringify(lazy)};\n${source}`, { self, caches, fetch, crypto: webcrypto, URL, Response });
    const event = (type: string) => {
      let done: Promise<unknown> = Promise.resolve();
      listeners.get(type)!({ waitUntil: (promise: Promise<unknown>) => { done = promise; } });
      return done;
    };
    const ask = (url: string, method = "GET"): Promise<Response> | null => {
      let answer: Promise<Response> | null = null;
      listeners.get("fetch")!({ request: { url, method }, respondWith: (promise: Promise<Response>) => { answer = promise; } });
      return answer;
    };
    return { self, fetched, ask, install: () => event("install"), activate: () => event("activate") };
  }

  const v1 = { "index.html": "page 1", "app.js": "app 1", "card.html": "card" };
  const serve = (files: Record<string, string>) => new Map(Object.entries(files).map(([name, text]) => [`/${name}`, text]));

  it("answers only its own files from the cache, with their headers; a new version replaces the old as a whole", async () => {
    const stores = new Map<string, Map<string, Response>>();
    const first = worker("one", v1, serve(v1), stores);
    await first.install();
    await first.activate();
    expect(await (await first.ask("https://relay.test/")!).text()).toBe("page 1");
    const card = await first.ask("https://relay.test/card.html")!;
    expect(card.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
    for (const url of ["https://relay.test/ws", "https://relay.test/healthz", "https://relay.test/sw.js", "https://other.test/app.js"]) expect(first.ask(url), url).toBeNull();
    expect(first.ask("https://relay.test/app.js", "POST")).toBeNull();

    // Half a deployment: the server still has an old file beside a new one. Nothing of it is taken.
    const v2 = { ...v1, "index.html": "page 2", "app.js": "app 2" };
    const half = worker("two", v2, serve({ ...v2, "app.js": "app 1" }), stores);
    await expect(half.install()).rejects.toThrow(/not this version/);
    expect(half.self.skipWaiting).not.toHaveBeenCalled();
    expect(await (await first.ask("https://relay.test/app.js")!).text()).toBe("app 1");

    const second = worker("two", v2, serve(v2), stores);
    await second.install();
    await second.activate();
    expect([...stores.keys()]).toEqual(["botling-page-two"]);
    expect(await (await second.ask("https://relay.test/app.js")!).text()).toBe("app 2");
    expect(await (await second.ask("https://relay.test/")!).text()).toBe("page 2");
  });

  it("keeps a formula file once it is used, and takes it along to the next version", async () => {
    const stores = new Map<string, Map<string, Response>>();
    const math = { "katex.js": "katex 1", "fonts/KaTeX_Main-Regular.woff2": "font", "katex.css": "sheet" };
    const first = worker("one", v1, serve({ ...v1, ...math }), stores, math);
    await first.install();
    await first.activate();
    expect(first.fetched.filter((path) => path.includes("atex") || path.includes("KaTeX"))).toEqual([]);
    for (const [name, text] of [["katex.js", "katex 1"], ["fonts/KaTeX_Main-Regular.woff2", "font"]]) expect(await (await first.ask(`https://relay.test/${name}?try=2`)!).text()).toBe(text);
    expect([...stores.get("botling-page-one")!.keys()].filter((key) => key.includes("atex") || key.includes("KaTeX"))).toEqual(["/katex.js", "/fonts/KaTeX_Main-Regular.woff2"]);
    // One the server has another of is passed on, not kept.
    const wrong = worker("one", v1, serve({ ...v1, "katex.css": "other" }), stores, math);
    expect(await (await wrong.ask("https://relay.test/katex.css")!).text()).toBe("other");
    expect(stores.get("botling-page-one")!.has("/katex.css")).toBe(false);

    const next = { ...math, "katex.js": "katex 2" };
    const second = worker("two", v1, serve({ ...v1, ...next }), stores, next);
    await second.install();
    await second.activate();
    const kept = stores.get("botling-page-two")!;
    expect(await kept.get("/katex.js")!.clone().text()).toBe("katex 2");
    expect(await kept.get("/fonts/KaTeX_Main-Regular.woff2")!.clone().text()).toBe("font");
    expect(kept.has("/katex.css")).toBe(false);
    expect(second.fetched).not.toContain("/fonts/KaTeX_Main-Regular.woff2");
  });

  it("installs though a formula file to take along cannot be fetched", async () => {
    const stores = new Map<string, Map<string, Response>>();
    const math = { "katex.js": "katex 1" };
    const first = worker("one", v1, serve({ ...v1, ...math }), stores, math);
    await first.install();
    await first.ask("https://relay.test/katex.js");
    const next = { "katex.js": "katex 2" };
    const second = worker("two", v1, serve({ ...v1, ...next }), stores, next, { fetch: "/katex.js" });
    await second.install();
    expect(second.fetched).toContain("/katex.js");
    expect(second.self.skipWaiting).toHaveBeenCalled();
    expect(stores.get("botling-page-two")!.has("/katex.js")).toBe(false);
  });

  it("gives the page a formula file it cannot keep", async () => {
    const math = { "katex.js": "katex 1" };
    for (const broken of [{ put: true }, { open: true }]) {
      const made = worker("one", v1, serve({ ...v1, ...math }), new Map(), math, broken);
      expect(await (await made.ask("https://relay.test/katex.js")!).text(), JSON.stringify(broken)).toBe("katex 1");
    }
  });

  it("the build writes a new version when any file changes", async () => {
    const { writeServiceWorker } = await import("../../web-remote/sw-build.mjs");
    const dir = mkdtempSync(join(tmpdir(), "remote-sw-"));
    mkdirSync(dir, { recursive: true });
    for (const name of ["index.html", "app.js", "remote.css", "manifest.webmanifest", "card.html"]) writeFileSync(join(dir, name), name);
    const version = () => { writeServiceWorker(dir); return /const VERSION = "([0-9a-f]+)"/.exec(readFileSync(join(dir, "sw.js"), "utf8"))![1]; };
    const before = version();
    expect(version()).toBe(before);
    writeFileSync(join(dir, "remote.css"), "changed");
    expect(version()).not.toBe(before);
  });

  it("drops the worker and its files only when the relay no longer has sw.js, not when it cannot be reached", async () => {
    const registration = { update: vi.fn(async () => { throw new TypeError("update failed"); }), unregister: vi.fn(async () => true) };
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { controller: {}, register: async () => registration, addEventListener: () => undefined } });
    const names = new Set(["botling-page-one", "someone-else"]);
    vi.stubGlobal("caches", { keys: async () => [...names], delete: async (name: string) => names.delete(name) });
    let answer = async (): Promise<{ status: number }> => { throw new TypeError("no network"); };
    const fetch = vi.fn(() => answer());
    vi.stubGlobal("fetch", fetch);
    try {
      for (const next of [answer, async () => ({ status: 200 }), async () => ({ status: 502 })]) {
        answer = next;
        keepPageCurrent(() => false, () => undefined);
        await flush();
      }
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(registration.unregister).not.toHaveBeenCalled();
      expect(names.size).toBe(2);
      answer = async () => ({ status: 404 });
      keepPageCurrent(() => false, () => undefined);
      await flush();
      expect(fetch).toHaveBeenLastCalledWith("/sw.js", { cache: "no-store" });
      expect(registration.unregister).toHaveBeenCalledTimes(1);
      expect([...names]).toEqual(["someone-else"]);
    } finally {
      Reflect.deleteProperty(navigator, "serviceWorker");
      vi.unstubAllGlobals();
    }
  });

  it("holds the reload back while words live only in memory", async () => {
    const asked: RemoteChat = { botId: "B1", more: false, running: null, lines: [line("q1", "Which way?", { choices, chosen: null, answerable: true })] };
    const { app, root } = mount(null, { answer: hostSays(asked) });
    await flush();
    app.openChat("B1");
    await flush();
    expect(app.unsaved).toBe(false);
    const other = root.querySelector<HTMLInputElement>(".other-input")!;
    other.value = "neither";
    other.dispatchEvent(new Event("input"));
    expect(app.unsaved).toBe(true);
    // Still held with the chat left.
    app.openChat("B2");
    await flush();
    expect(app.unsaved).toBe(true);
  });

  it("loads the new version once the page is hidden, never on the first worker or while busy", async () => {
    const listeners: Array<() => void> = [];
    const registration = { update: vi.fn(async () => undefined), unregister: vi.fn(async () => true) };
    const container = { controller: null as unknown, register: vi.fn(async () => registration), addEventListener: (_type: string, run: () => void) => listeners.push(run) };
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
    let state = "visible", busy = false;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    const turn = (to: string) => { state = to; document.dispatchEvent(new Event("visibilitychange")); };
    const reload = vi.fn();
    try {
      keepPageCurrent(() => busy, reload);
      await flush();
      listeners[0]!(); // the first worker takes over
      turn("hidden");
      expect(reload).not.toHaveBeenCalled();
      turn("visible");
      expect(registration.update).toHaveBeenCalledTimes(2);
      listeners[0]!(); // a newer one
      busy = true;
      turn("hidden");
      expect(reload).not.toHaveBeenCalled();
      busy = false;
      turn("hidden");
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(navigator, "serviceWorker");
      Reflect.deleteProperty(document, "visibilityState");
    }
  });
});
