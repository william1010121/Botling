// Light bot-list reads (`chat.snapshot` with `botsOnly: true`), in-flight coalescing + freshness on DaemonLink.bots(),
// compatibility with older botlingd builds (e.g. 1985d2a90), and CS-02 post-read revocation/scope checks in RemoteGateway.
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { Command, type BotView, type ResultOf } from "../../src/contract";
import { coreProcessOptions } from "../../src/core/core-process";
import { Core } from "../../src/core/server";
import { MemoryFeStorage, type Dial, type SocketHandlers } from "../../src/fe-link";
import { unixDial } from "../../src/fe-link/unix-dial";
import { WELCOME_BOTS_ONLY, WELCOME_UPLOADS } from "../../src/protocol";
import { DaemonLink } from "../../src/remote/daemon-port";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import type { RemoteBotList } from "../../src/remote/wire";
import { BotlingdProcess, mainBotOf, ScriptClient, testRoot } from "../botlingd-harness";
import { fakeCli, tempDir, until } from "../helpers";
import { FakeDaemon, fakeBot, gate, line } from "../remote-fakes";

const SERVER = "srv1";
const SRV = `srv:${SERVER}`;
const LOG = "logAAAAAAAA";
const SNAP_HASH = "a".repeat(64);
const hashOf = (n: number) => n.toString(16).padStart(64, "0");

type Frame = Record<string, unknown> & { t: string };
type ReqCmd = { type: string; botsOnly?: boolean; haveComponents?: string; botId?: string };

interface FakeBotsServer {
  dial: Dial;
  reqs: ReqCmd[];
  sent: Frame[];
  hellos: () => number;
  push: (frame: Frame) => void;
  drop: () => void;
  setViews: (views: Record<string, unknown>) => void;
  setHandler: (fn: (cmd: ReqCmd, req: string, send: (frame: Frame) => void) => void) => void;
}

/** A deterministic fake botlingd over DaemonLink's dial, with per-request control and event injection. */
function makeFakeServer(initialViews: Record<string, unknown>): FakeBotsServer {
  let views = initialViews;
  const reqs: ReqCmd[] = [];
  const sent: Frame[] = [];
  let hellos = 0;
  let current: SocketHandlers | null = null;
  let handler: (cmd: ReqCmd, req: string, send: (frame: Frame) => void) => void = (_cmd, req, send) => {
    send({ t: "res", req, ok: true, result: { bots: [] } });
  };
  const deliver = (handlers: SocketHandlers, frame: Frame) => queueMicrotask(() => {
    if (current === handlers) handlers.frame(JSON.stringify(frame));
  });
  const dial: Dial = (handlers) => {
    current = handlers;
    queueMicrotask(() => handlers.open());
    return {
      send(text: string) {
        const frame = JSON.parse(text) as Frame;
        sent.push(frame);
        if (frame.t === "hello") {
          hellos += 1;
          deliver(handlers, {
            t: "welcome", serverId: SERVER, protocol: { min: 1, max: 1 }, minFeVersion: "3.0.0", rosterDigest: null,
            servers: [{ id: SERVER, name: "Mac", state: "live", since: 1 }], next: {}, views,
          });
        } else if (frame.t === "sub" && frame.stream === SRV) {
          deliver(handlers, { t: "snap", stream: SRV, logId: LOG, seq: 1, hash: SNAP_HASH, view: {} });
        } else if (frame.t === "req") {
          const cmd = frame.cmd as ReqCmd;
          reqs.push(cmd);
          handler(cmd, String(frame.req), (out) => deliver(handlers, out));
        }
      },
      close() {
        if (current === handlers) {
          current = null;
          queueMicrotask(() => handlers.close("closed by the front end"));
        }
      },
    };
  };
  return {
    dial, reqs, sent,
    hellos: () => hellos,
    push: (frame) => { if (current) deliver(current, frame); },
    drop: () => { const h = current; current = null; if (h) queueMicrotask(() => h.close("server dropped")); },
    setViews: (next) => { views = next; },
    setHandler: (fn) => { handler = fn; },
  };
}

function srvBatch(seq: number, prevHash: string): Frame {
  return {
    t: "batch", stream: SRV, logId: LOG, from: seq, to: seq, prevHash, more: false,
    entries: [{
      stream: SRV, logId: LOG, seq, hlc: { ms: seq, c: 0 }, kind: "turn.finished",
      body: { botId: "b1", turnId: `t${seq}`, messageId: `m${seq}`, status: "done", text: "ok" }, hash: hashOf(seq),
    }],
  };
}

// ------------------------------------------------------------------------------------------------
// 1. Core server: chat.snapshot with botsOnly: true truly skips unused work.

describe("core chat.snapshot botsOnly: true", () => {
  const cores: Core[] = [];
  afterEach(async () => { for (const core of cores.splice(0)) await core.shutdown(); });

  function makeCore(extra: Partial<ConstructorParameters<typeof Core>[0]> = {}) {
    const dir = tempDir("bots-only-core");
    const compDir = join(dir, "plugins", "ccb-components", "components", "probe-card");
    mkdirSync(compDir, { recursive: true });
    writeFileSync(join(compDir, "about.md"), "# Probe Card\nSizes: 1x1, 2x1\n");
    writeFileSync(join(compDir, "template.html"), "<div>probe-v1</div>");
    const base = coreProcessOptions({
      env: {
        BOTLING_AGENT: "fake", BOTLING_FAKE_CLI: fakeCli, BOTLING_COMPONENT_SCAN_MS: "0", BOTLING_WAITING_SCAN_MS: "0",
        BOTLING_ROUTINE_TICK_MS: "0", BOTLING_WATCH_MS: "0", BOTLING_QUIT_TIDY_MS: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      },
      dataDir: dir, outDir: join(dir, "unused-out"), emit: () => undefined, log: () => undefined, node: null, sealer: null, app: null,
    });
    const core = new Core({ ...base, plugins: null, ...extra });
    cores.push(core);
    return { core, dir, compDir };
  }

  it("skips assembling main chat, plugins, doctor, waiting and firstSnapshotDelayMs, while keeping bots and componentsStamp", async () => {
    const { core, compDir } = makeCore({ firstSnapshotDelayMs: 60_000 });
    const main = core.mainBot()!;
    const spyMainBot = vi.spyOn(core, "mainBot");
    const spyBotSnap = vi.spyOn(main, "snapshot");
    const spyPlugins = vi.spyOn(core.plugins, "view");
    const spyDecorations = vi.spyOn(core.plugins, "decorations");
    const spyChatData = vi.spyOn(core.plugins, "chatData");
    const spyDoctor = vi.spyOn(core.doctor, "view");
    const spyWaiting = vi.spyOn(core, "waiting");

    // Synchronous snapshot(undefined, undefined, true): proves no unused subsystem is even invoked.
    const first = core.snapshot(undefined, undefined, true);
    expect(spyMainBot).not.toHaveBeenCalled();
    expect(spyBotSnap).not.toHaveBeenCalled();
    expect(spyPlugins).not.toHaveBeenCalled();
    expect(spyDecorations).not.toHaveBeenCalled();
    expect(spyChatData).not.toHaveBeenCalled();
    expect(spyDoctor).not.toHaveBeenCalled();
    expect(spyWaiting).not.toHaveBeenCalled();

    expect(first.botsOnly).toBe(true);
    expect(first.bots.length).toBeGreaterThan(0);
    expect(first.chat).toBeNull();
    expect(first.imported).toBeNull();
    expect(first.plugins).toBeUndefined();
    expect(first.settings).toBeUndefined();
    expect(first.doctor).toBeUndefined();
    expect(first.waiting).toBeUndefined();
    expect(first.componentsStamp).toBeTruthy();
    expect(first.componentsUnchanged).toBeUndefined();
    expect(first.components["probe-card"]?.template).toBe("<div>probe-v1</div>");
    expect(first.components["probe-card"]?.sizes).toEqual(["1x1", "2x1"]);

    // handle() with botsOnly: true skips firstSnapshotDelayMs (60_000 ms) and returns immediately.
    const viaHandle = await core.handle({ type: "chat.snapshot", botsOnly: true }, new AbortController().signal) as ResultOf<"chat.snapshot">;
    expect(viaHandle.botsOnly).toBe(true);

    // Matching haveComponents skips component templates and returns componentsUnchanged: true.
    const warm = await core.handle({ type: "chat.snapshot", botsOnly: true, haveComponents: first.componentsStamp }, new AbortController().signal) as ResultOf<"chat.snapshot">;
    expect(warm.botsOnly).toBe(true);
    expect(warm.components).toEqual({});
    expect(warm.componentsUnchanged).toBe(true);
    expect(warm.componentsStamp).toBe(first.componentsStamp);

    // CS-19: changing the component library invalidates haveComponents and delivers updated template + stamp.
    const tpl = join(compDir, "template.html");
    const about = join(compDir, "about.md");
    writeFileSync(tpl, "<div>probe-v2</div>");
    writeFileSync(about, "# Probe Card\nSizes: 2x2\n");
    const later = new Date(Date.now() + 5_000);
    utimesSync(tpl, later, later);
    utimesSync(about, later, later);
    core.scanComponents();
    const updated = await core.handle({ type: "chat.snapshot", botsOnly: true, haveComponents: first.componentsStamp }, new AbortController().signal) as ResultOf<"chat.snapshot">;
    expect(updated.componentsUnchanged).toBeUndefined();
    expect(updated.componentsStamp).not.toBe(first.componentsStamp);
    expect(updated.components["probe-card"]?.template).toBe("<div>probe-v2</div>");
    expect(updated.components["probe-card"]?.sizes).toEqual(["2x2"]);
  });

  it("keeps full chat.snapshot unchanged when botsOnly is omitted and rejects invalid botsOnly values", async () => {
    const { core } = makeCore();
    const main = core.mainBot()!;
    const spyBotSnap = vi.spyOn(main, "snapshot");
    const spyPlugins = vi.spyOn(core.plugins, "view");
    const spyDoctor = vi.spyOn(core.doctor, "view");
    const spyWaiting = vi.spyOn(core, "waiting");
    const full = await core.handle({ type: "chat.snapshot" }, new AbortController().signal) as ResultOf<"chat.snapshot">;
    expect(spyBotSnap).toHaveBeenCalledTimes(1);
    expect(spyPlugins).toHaveBeenCalled();
    expect(spyDoctor).toHaveBeenCalledTimes(1);
    expect(spyWaiting).toHaveBeenCalledTimes(1);
    expect(full.botsOnly).toBeUndefined();
    expect(full.chat).not.toBeNull();
    expect(full.plugins).toBeDefined();
    expect(full.settings).toBeDefined();
    expect(full.doctor).toBeDefined();
    expect(full.waiting).toBeDefined();

    expect(Command.safeParse({ type: "chat.snapshot", botsOnly: true }).success).toBe(true);
    expect(Command.safeParse({ type: "chat.snapshot", botsOnly: false }).success).toBe(false);
    expect(Command.safeParse({ type: "chat.snapshot", botsOnly: "yes" }).success).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------
// 2. DaemonLink.bots(): in-flight sharing, freshness across changes, and older botlingd compatibility.

describe("DaemonLink.bots() coalescing, freshness and compatibility", () => {
  const links: DaemonLink[] = [];
  afterEach(async () => { for (const link of links.splice(0)) await link.close(); });

  async function openLink(server: FakeBotsServer): Promise<DaemonLink> {
    const link = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: server.dial, token: () => undefined });
    links.push(link);
    link.start();
    await until(() => link.state() === "live", { what: "link live" });
    return link;
  }

  it("shares one in-flight botsOnly request across concurrent callers and sends a fresh one after it settles", async () => {
    const server = makeFakeServer({ [WELCOME_UPLOADS]: 1, [WELCOME_BOTS_ONLY]: 1 });
    const held = gate();
    const botA = fakeBot("B1", "alpha");
    server.setHandler((cmd, req, send) => {
      void held.wait.then(() => {
        const unchanged = cmd.haveComponents === "e1:s1";
        send({
          t: "res", req, ok: true,
          result: {
            bots: [botA], botsOnly: true, componentsStamp: "e1:s1",
            components: unchanged ? {} : { cardA: { template: "<a/>", sizes: ["1x1", "bad", "2x1"] } },
            ...(unchanged ? { componentsUnchanged: true } : {}),
          },
        });
      });
    });

    const link = await openLink(server);
    const all = Promise.all([link.bots(), link.bots(), link.bots(), link.bots()]);
    await until(() => server.reqs.length === 1, { what: "single in-flight request" });
    expect(server.reqs).toEqual([{ type: "chat.snapshot", botsOnly: true }]);

    held.open();
    const [r1, r2, r3, r4] = await all;
    expect(r1).toEqual([botA]);
    expect(r2).toEqual([botA]);
    expect(r3).toEqual([botA]);
    expect(r4).toEqual([botA]);
    expect(link.component("cardA")).toBe("<a/>");
    expect(link.componentSizes("cardA")).toEqual(["1x1", "2x1"]);

    // No time-based cache: a subsequent call after settlement sends a fresh botsOnly request with haveComponents.
    await link.bots();
    expect(server.reqs).toHaveLength(2);
    expect(server.reqs[1]).toEqual({ type: "chat.snapshot", botsOnly: true, haveComponents: "e1:s1" });
    expect(link.component("cardA")).toBe("<a/>");
    expect(link.componentSizes("cardA")).toEqual(["1x1", "2x1"]);
  });

  it("never gives a caller a bot list read before a change event arrived, and ignores late stale component overwrites", async () => {
    const server = makeFakeServer({ [WELCOME_UPLOADS]: 1, [WELCOME_BOTS_ONLY]: 1 });
    const firstGate = gate();
    const secondGate = gate();
    const botA = fakeBot("B1", "alpha");
    const botB = fakeBot("B2", "beta");
    let call = 0;
    server.setHandler((_cmd, req, send) => {
      const n = ++call;
      const wait = n === 1 ? firstGate.wait : secondGate.wait;
      void wait.then(() => {
        send({
          t: "res", req, ok: true,
          result: n === 1
            ? { bots: [botA], componentsStamp: "e1:v1", components: { card: { template: "v1", sizes: ["1x1"] } } }
            : { bots: [botA, botB], componentsStamp: "e1:v2", components: { card: { template: "v2", sizes: ["2x2"] } } },
        });
      });
    });

    const link = await openLink(server);
    const p1 = link.bots();
    await until(() => server.reqs.length === 1, { what: "first read in flight" });

    // A stream change arrives while read #1 is still in flight.
    server.push(srvBatch(2, SNAP_HASH));
    await until(() => server.sent.some((f) => f.t === "ack" && f.stream === SRV && (f.cursor as { seq: number }).seq === 2), { what: "batch acked" });

    // A caller after the change must NOT join pre-change read #1.
    const p2 = link.bots();
    await until(() => server.reqs.length === 2, { what: "fresh post-change read started" });

    // Callers after that share read #2.
    const p3 = link.bots();

    // Even if read #2 finishes BEFORE stale read #1, read #1 finishing later must not roll back components or stamp.
    secondGate.open();
    expect(await p2).toEqual([botA, botB]);
    expect(await p3).toEqual([botA, botB]);
    expect(server.reqs).toHaveLength(2);
    expect(link.component("card")).toBe("v2");
    expect(link.componentSizes("card")).toEqual(["2x2"]);

    firstGate.open();
    expect(await p1).toEqual([botA]);
    expect(link.component("card")).toBe("v2");
    expect(link.componentSizes("card")).toEqual(["2x2"]);
  });

  it("invalidates in-flight bots() after markRead so a caller after markRead gets a fresh read", async () => {
    const server = makeFakeServer({ [WELCOME_UPLOADS]: 1, [WELCOME_BOTS_ONLY]: 1 });
    const snap1 = gate();
    let snaps = 0;
    server.setHandler((cmd, req, send) => {
      if (cmd.type === "chat.read") { send({ t: "res", req, ok: true, result: { read: true } }); return; }
      const n = ++snaps;
      const done = () => send({ t: "res", req, ok: true, result: { bots: [fakeBot("B1", "alpha", { unread: n === 1 ? 3 : 0 })] } });
      if (n === 1) void snap1.wait.then(done); else done();
    });

    const link = await openLink(server);
    const before = link.bots();
    await until(() => snaps === 1, { what: "first snapshot in flight" });
    await link.markRead("B1");
    const after = await link.bots();
    expect(snaps).toBe(2);
    expect(after[0]!.unread).toBe(0);
    snap1.open();
    expect((await before)[0]!.unread).toBe(3);
  });

  it("keeps sharing the newer read when an invalidated older one settles", async () => {
    const server = makeFakeServer({ [WELCOME_UPLOADS]: 1, [WELCOME_BOTS_ONLY]: 1 });
    const older = gate();
    const newer = gate();
    let snaps = 0;
    server.setHandler((cmd, req, send) => {
      if (cmd.type === "chat.read") { send({ t: "res", req, ok: true, result: { read: true } }); return; }
      const held = ++snaps === 1 ? older : newer;
      void held.wait.then(() => send({ t: "res", req, ok: true, result: { bots: [fakeBot("B1", "alpha")] } }));
    });

    const link = await openLink(server);
    const first = link.bots();
    await until(() => snaps === 1, { what: "older read in flight" });
    await link.markRead("B1");
    const second = link.bots();
    await until(() => snaps === 2, { what: "newer read in flight" });
    older.open();
    await first;
    const third = link.bots();
    expect(third).toBe(second);
    newer.open();
    await third;
    expect(snaps).toBe(2);
  });

  it("does not poison subsequent bots() calls when an in-flight read fails (CS-22)", async () => {
    const server = makeFakeServer({ [WELCOME_UPLOADS]: 1, [WELCOME_BOTS_ONLY]: 1 });
    const first = gate();
    let n = 0;
    server.setHandler((_cmd, req, send) => {
      const k = ++n;
      if (k === 1) void first.wait.then(() => send({ t: "res", req, ok: false, error: { code: "internal", message: "boom" } }));
      else send({ t: "res", req, ok: true, result: { bots: [fakeBot("B1", "alpha")] } });
    });

    const link = await openLink(server);
    const p1 = link.bots();
    const p2 = link.bots();
    await until(() => server.reqs.length === 1, { what: "first attempt" });
    first.open();
    await expect(p1).rejects.toThrow("boom");
    await expect(p2).rejects.toThrow("boom");

    await expect(link.bots()).resolves.toEqual([fakeBot("B1", "alpha")]);
    expect(server.reqs).toHaveLength(2);
  });

  it("falls back cleanly against an older botlingd (1985d2a90 shape: no welcome botsOnly, strict schema disconnects on botsOnly)", async () => {
    // Mimics build 1985d2a90: welcome.views has only { uploads: 1 }, and any unknown key on chat.snapshot triggers bye("malformed").
    const server = makeFakeServer({ [WELCOME_UPLOADS]: 1 });
    const held = gate();
    const botA = fakeBot("B1", "alpha");
    let snapCount = 0;
    server.setHandler((cmd, req, send) => {
      if ("botsOnly" in cmd) {
        send({ t: "bye", reason: "malformed", detail: "unrecognized key botsOnly" });
        server.drop();
        return;
      }
      snapCount += 1;
      const reply = () => {
        const unchanged = cmd.haveComponents === "old:1";
        send({
          t: "res", req, ok: true,
          result: {
            bots: [botA], componentsStamp: "old:1",
            components: unchanged ? {} : { oldCard: { template: "<old/>", sizes: ["1x1"] } },
            ...(unchanged ? { componentsUnchanged: true } : {}),
          },
        });
      };
      if (snapCount === 1) void held.wait.then(reply); else reply();
    });

    const link = await openLink(server);
    // Concurrent calls still coalesce even on an older botlingd.
    const both = Promise.all([link.bots(), link.bots()]);
    await until(() => server.reqs.length === 1, { what: "coalesced legacy snapshot" });
    held.open();
    const [a, b] = await both;
    expect(a).toEqual([botA]);
    expect(b).toEqual([botA]);
    expect(link.component("oldCard")).toBe("<old/>");
    expect(link.componentSizes("oldCard")).toEqual(["1x1"]);

    await link.bots();
    expect(server.hellos()).toBe(1);
    expect(server.sent.some((f) => f.t === "bye")).toBe(false);
    expect(server.reqs).toEqual([
      { type: "chat.snapshot" },
      { type: "chat.snapshot", haveComponents: "old:1" },
    ]);
  });
});

// ------------------------------------------------------------------------------------------------
// 3. RemoteGateway CS-02 security: concurrent devices + revocation / scope narrowing during slow reads.

describe("RemoteGateway CS-02 security with shared bots() reads", () => {
  function setupGateway(scopes: DeviceScope[]) {
    const dir = mkdtempSync(join(tmpdir(), "remote-bots-sec-"));
    const devices = new DeviceStore(dir);
    const paired = scopes.map((scope, i) => {
      const offer = devices.createOffer(scope);
      return devices.completePairing(sha256hex(offer.secret), `phone-${i}`, `tok-${i}-${"x".repeat(38)}`)!;
    });
    const daemon = new FakeDaemon();
    daemon.bots_ = [fakeBot("B1", "alpha"), fakeBot("B2", "beta", { folder: "/other/beta" })];
    daemon.chats.set("B1", [line("m1", "secret-alpha")]);
    daemon.chats.set("B2", [line("m2", "secret-beta")]);
    const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon });
    return { devices, paired, daemon, gateway };
  }

  it("isolates scopes when two devices share one in-flight bots() read", async () => {
    const { paired: [d1, d2], daemon, gateway } = setupGateway([
      { bots: ["B1"], project: null },
      { bots: ["B2"], project: null },
    ]);
    const held = gate();
    let inflight: Promise<BotView[]> | null = null;
    let calls = 0;
    daemon.bots = () => {
      if (inflight) return inflight.then((l) => l.slice());
      calls += 1;
      const p = held.wait.then(() => daemon.bots_);
      inflight = p;
      p.finally(() => { if (inflight === p) inflight = null; });
      return p.then((l) => l.slice());
    };

    const reqs = Promise.all([
      gateway.call(d1!.id, "bots.list", {}),
      gateway.call(d2!.id, "bots.list", {}),
      gateway.sees(d1!.id, "B2"),
      gateway.sees(d2!.id, "B1"),
    ]);
    await until(() => calls === 1, { what: "shared bots read started" });
    held.open();
    const [list1, list2, d1SeesB2, d2SeesB1] = await reqs;
    expect(calls).toBe(1);
    expect((list1 as { ok: true; result: RemoteBotList }).result.bots.map((b) => b.id)).toEqual(["B1"]);
    expect((list2 as { ok: true; result: RemoteBotList }).result.bots.map((b) => b.id)).toEqual(["B2"]);
    expect(d1SeesB2).toBe(false);
    expect(d2SeesB1).toBe(false);
  });

  it("refuses bots.list, chat.read, sees() and watch() when a device is revoked or narrowed during slow reads (CS-02)", async () => {
    // 1. bots.list revoked during bots() read
    {
      const { devices, paired: [dev], daemon, gateway } = setupGateway([{ bots: "*", project: null }]);
      const held = gate();
      daemon.readGate = held.wait;
      const pending = gateway.call(dev!.id, "bots.list", {});
      await until(() => daemon.gatedReads === 1, { what: "bots.list awaiting bots()" });
      devices.revoke(dev!.id);
      held.open();
      const res: CallResult = await pending;
      expect(res).toMatchObject({ ok: false, error: { code: "revoked" } });
      expect(JSON.stringify(res)).not.toContain("alpha");
    }

    // 2. bots.list scope narrowed during lastSaid() (after bots() already returned both bots)
    {
      const { devices, paired: [dev], daemon, gateway } = setupGateway([{ bots: ["B1", "B2"], project: null }]);
      daemon.bots_ = [
        fakeBot("B1", "alpha", { lastActivity: "2026-12-23T00:00:00.000Z" }),
        fakeBot("B2", "beta", { lastActivity: "2026-12-23T00:00:01.000Z" }),
      ];
      const held = gate();
      let askedSaid = false;
      daemon.lastSaid = async () => { askedSaid = true; await held.wait; return "hi"; };
      const pending = gateway.call(dev!.id, "bots.list", {});
      await until(() => askedSaid, { what: "bots.list awaiting lastSaid" });
      const cur = devices.current(dev!.id)!;
      devices.current = () => ({ ...cur, bots: ["B2"], project: null });
      held.open();
      const res = await pending;
      expect(res.ok).toBe(true);
      expect((res as { ok: true; result: RemoteBotList }).result.bots.map((b) => b.id)).toEqual(["B2"]);
    }

    // 2b. a waiting item of a bot taken out of scope during lastSaid() is not returned
    {
      const { devices, paired: [dev], daemon, gateway } = setupGateway([{ bots: ["B1", "B2"], project: null }]);
      daemon.bots_ = [
        fakeBot("B1", "alpha", { lastActivity: "2026-12-23T00:00:00.000Z" }),
        fakeBot("B2", "beta", { lastActivity: "2026-12-23T00:00:01.000Z" }),
      ];
      daemon.waiting_ = { items: [{ botId: "B1", messageId: null, text: "secret-question" }], doing: {} } as typeof daemon.waiting_;
      const held = gate();
      let askedSaid = false;
      daemon.lastSaid = async () => { askedSaid = true; await held.wait; return "hi"; };
      const pending = gateway.call(dev!.id, "bots.list", {});
      await until(() => askedSaid, { what: "bots.list with a waiting item awaiting lastSaid" });
      const cur = devices.current(dev!.id)!;
      devices.current = () => ({ ...cur, bots: ["B2"], project: null });
      held.open();
      const res = await pending;
      expect((res as { ok: true; result: RemoteBotList }).result.waiting).toEqual([]);
      expect(JSON.stringify(res)).not.toContain("secret-question");
    }

    // 3. chat.read revoked during bots() read: refused without even calling daemon.chat()
    {
      const { devices, paired: [dev], daemon, gateway } = setupGateway([{ bots: "*", project: null }]);
      const held = gate();
      let chatCalls = 0;
      const origChat = daemon.chat.bind(daemon);
      daemon.chat = async (id) => { chatCalls += 1; return origChat(id); };
      daemon.readGate = held.wait;
      const pending = gateway.call(dev!.id, "chat.read", { botId: "B1" });
      await until(() => daemon.gatedReads === 1, { what: "chat.read awaiting bots()" });
      devices.revoke(dev!.id);
      held.open();
      const res = await pending;
      expect(res).toMatchObject({ ok: false, error: { code: "revoked" } });
      expect(chatCalls).toBe(0);
    }

    // 4. chat.read revoked or narrowed during daemon.chat() read
    for (const change of ["revoked", "scope"] as const) {
      const { devices, paired: [dev], daemon, gateway } = setupGateway([{ bots: ["B1", "B2"], project: null }]);
      const held = gate();
      let inChat = false;
      const origChat = daemon.chat.bind(daemon);
      daemon.chat = async (id) => { inChat = true; await held.wait; return origChat(id); };
      const pending = gateway.call(dev!.id, "chat.read", { botId: "B1" });
      await until(() => inChat, { what: "chat.read awaiting daemon.chat()" });
      if (change === "revoked") devices.revoke(dev!.id);
      else { const cur = devices.current(dev!.id)!; devices.current = () => ({ ...cur, bots: ["B2"], project: null }); }
      held.open();
      const res = await pending;
      expect(res, change).toMatchObject({ ok: false, error: { code: change === "revoked" ? "revoked" : "not_found" } });
      expect(JSON.stringify(res)).not.toContain("secret-alpha");
    }

    // 5. sees() and watch() return false / do not follow when revoked or narrowed during bots()
    for (const change of ["revoked", "scope"] as const) {
      const { devices, paired: [dev], daemon, gateway } = setupGateway([{ bots: ["B1", "B2"], project: null }]);
      const held = gate();
      daemon.readGate = held.wait;
      const seeing = gateway.sees(dev!.id, "B1");
      const watching = gateway.watch(dev!.id, "B1");
      await until(() => daemon.gatedReads === 2, { what: "sees and watch awaiting bots()" });
      if (change === "revoked") devices.revoke(dev!.id);
      else { const cur = devices.current(dev!.id)!; devices.current = () => ({ ...cur, bots: ["B2"], project: null }); }
      held.open();
      expect(await seeing, change).toBe(false);
      await watching;
      expect(daemon.followed, change).toEqual([]);
    }
  });
});

// ------------------------------------------------------------------------------------------------
// 4. End-to-end against real botlingd: welcome.views advertises botsOnly, DaemonLink uses it, old client still gets full snapshot.

describe("real botlingd welcome.views and botsOnly end-to-end", () => {
  const root = testRoot("remote-bots-light");
  const closers: Array<() => unknown> = [];
  afterAll(async () => { for (const close of closers.reverse()) await close(); });

  it("advertises welcome.views.botsOnly=1, serves light bots() to DaemonLink and full snapshot to old clients", async () => {
    const dataDir = join(root, "data");
    const daemon = new BotlingdProcess(dataDir);
    closers.push(() => daemon.stop("SIGKILL"));
    await daemon.ready();
    const mainId = mainBotOf(dataDir);

    // 1. Verify welcome.views and old-agent full chat.snapshot via raw ScriptClient.
    const raw = new ScriptClient("old-remote");
    const welcome = await raw.connect(daemon.socket, daemon.token);
    closers.push(() => raw.close());
    expect(welcome.views).toMatchObject({ [WELCOME_UPLOADS]: 1, [WELCOME_BOTS_ONLY]: 1 });

    const oldSnapRes = await raw.req({ type: "chat.snapshot" });
    if (!oldSnapRes.ok) throw new Error("chat.snapshot failed");
    const oldSnap = oldSnapRes.result as ResultOf<"chat.snapshot">;
    expect(oldSnap.botsOnly).toBeUndefined();
    expect(oldSnap.chat?.botId).toBe(mainId);
    expect(oldSnap.plugins).toBeDefined();
    expect(oldSnap.waiting).toBeDefined();

    // 2. Verify DaemonLink sends botsOnly: true + haveComponents on subsequent calls.
    const sentReqs: ReqCmd[] = [];
    const dial: Dial = (handlers) => {
      const sock = unixDial({ path: daemon.socket })(handlers);
      return {
        close: () => sock.close(),
        send: (frame) => {
          try {
            const parsed = JSON.parse(frame) as { t?: string; cmd?: ReqCmd };
            if (parsed.t === "req" && parsed.cmd) sentReqs.push(parsed.cmd);
          } catch { /* ignore */ }
          sock.send(frame);
        },
      };
    };
    const link = await DaemonLink.open({ storage: new MemoryFeStorage(), dial, token: () => daemon.token });
    closers.push(() => link.close());
    link.start();
    await until(() => link.state() === "live", { timeout: 30_000, what: "daemon link live" });

    const first = await link.bots();
    expect(first.some((bot) => bot.id === mainId)).toBe(true);
    const second = await link.bots();
    expect(second.some((bot) => bot.id === mainId)).toBe(true);
    expect(sentReqs).toHaveLength(2);
    expect(sentReqs[0]).toEqual({ type: "chat.snapshot", botsOnly: true });
    expect(sentReqs[1]).toEqual({ type: "chat.snapshot", botsOnly: true, haveComponents: expect.any(String) });
  }, 60_000);
});
