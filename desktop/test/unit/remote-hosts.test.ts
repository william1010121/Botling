// Remote v1 across two hosts on one personal relay, over real loopback WebSockets (relay/src, src/remote/host-link.ts,
// web-remote/src/client.ts): both hosts have a bot with the same id, and a device paired with both reads, sends and is
// notified per host, never across. Pairing codes are single use; revoking on one host ends that host's session at once
// (the other keeps working) and the token stays refused after that host reconnects. An action out when the connection
// dropped comes back `unconfirmed` and is answered by its receipt, not sent again. Robustness: a second agent with the
// same room key does not fight the first for the room (4401: the displaced one stops); a device over its share of calls
// is answered `busy`; a revocation still holds after the relay restarts on the same port; the agent and the page give up
// on a relay that went silent (half-open) or never said ready, and a page coming back probes its connection.
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { startRelay, type RelayServer } from "../../../relay/src/server";
import { acceptWebSocket, type WsConnection } from "../../../relay/src/ws-server";
import { DeviceStore, initHost, roomOfKey, sha256hex, type HostConfig } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { HostLink, MAX_CALLS_PER_PEER, type HostLinkOptions } from "../../src/remote/host-link";
import { Journal } from "../../src/remote/journal";
import type { ActionReceipt, RemoteChat } from "../../src/remote/wire";
import { HostConnection, pair, type ConnState, type PairLink } from "../../web-remote/src/client";
import { until } from "../helpers";
import { FakeDaemon, fakeBot, gate, line } from "../remote-fakes";

const cleanups: Array<() => void | Promise<void>> = [];
/** Every relay a test started, by its URL (a host's `config.relay`), so a test can wait on its allow list. */
const relays = new Map<string, RelayServer>();
async function startTestRelay(config: Parameters<typeof startRelay>[0]): Promise<RelayServer> {
  const relay = await startRelay(config);
  relays.set(`ws://127.0.0.1:${relay.port}/ws`, relay);
  return relay;
}
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

interface TestHost { config: HostConfig; devices: DeviceStore; daemon: FakeDaemon; link: HostLink; dir: string; restart(): Promise<void> }

function makeHost(name: string): { config: HostConfig; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), `remote-host-${name}-`));
  return { config: initHost(dir, { hostName: name, relay: "ws://127.0.0.1:1/ws" }), dir };
}

async function runHost(made: { config: HostConfig; dir: string }, url: string, chatText: string, extra: Partial<HostLinkOptions> = {}): Promise<TestHost> {
  const config = { ...made.config, relay: url };
  const devices = new DeviceStore(made.dir);
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("SAME-BOT", `bot on ${config.hostName}`)];
  daemon.chats.set("SAME-BOT", [line("l1", chatText)]);
  const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(made.dir), daemon });
  const host: TestHost = {
    config, devices, daemon, dir: made.dir,
    link: new HostLink({ config, devices, gateway, backoffMinMs: 100, backoffMaxMs: 200, ...extra }),
    async restart() { host.link.stop(); host.link = new HostLink({ config, devices, gateway, backoffMinMs: 100, backoffMaxMs: 200, ...extra }); host.link.start(); await host.link.whenReady(); },
  };
  host.link.start();
  cleanups.push(() => host.link.stop());
  await host.link.whenReady();
  return host;
}

async function linkFor(host: TestHost): Promise<PairLink> {
  const { secret } = host.devices.createOffer({ bots: "*", project: null });
  host.link.syncAllow();
  // Until the relay has the code in the room's allow list (the agent's queue may be slow).
  const relay = relays.get(host.config.relay)!;
  await until(() => relay.relay.allows(roomOfKey(host.config.roomKey), secret), { what: "the pairing code in the relay's allow list" });
  return { v: 1, relayRoom: roomOfKey(host.config.roomKey), hostId: host.config.hostId, hostName: host.config.hostName, secret };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A relay that answers hellos as `answer` says and otherwise stays silent (a half-open or stuck relay). */
async function stuckRelay(answer: (msg: { t?: string; peer?: string }, conn: WsConnection) => void): Promise<{ url: string; hellos: Array<{ t?: string }> }> {
  const sockets = new Set<Socket>();
  const server: Server = createServer();
  const hellos: Array<{ t?: string }> = [];
  server.on("upgrade", (req, socket, head) => {
    sockets.add(socket as Socket);
    acceptWebSocket(req, socket, head, { maxMessage: 1 << 20, pingMs: 600_000, idleMs: 600_000, maxBuffered: 1 << 20 }, (conn) => ({
      message: (text) => { const msg = JSON.parse(text) as { t?: string; peer?: string }; if (msg.t === "desk" || msg.t === "join") hellos.push(msg); answer(msg, conn); },
      closed: () => undefined,
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => new Promise<void>((done) => { for (const socket of sockets) socket.destroy(); server.close(() => done()); }));
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, hellos };
}

/** A host agent with slow pacing and small queue bounds (frames wait in its queue), and a way to pair devices with it. */
async function slowHost(name: string, limits: NonNullable<HostLinkOptions["limits"]>, logs: string[]) {
  const made = makeHost(name);
  const relay = await startTestRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.config.roomKey)] });
  cleanups.push(() => relay.close());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  // A chat answer is ~750 bytes: two are well over a 1 200-byte device bound, one well under it.
  // No pings meanwhile (a ping is a room frame: the queue holds only what the test put there).
  const host = await runHost(made, url, "q".repeat(600), { checkMs: 50, pingMs: 600_000, log: (text) => logs.push(text), limits });
  const device = async (label: string) => {
    const link = await linkFor(host);
    const pairing = await pair(url, link, label);
    const states: ConnState[] = [];
    // A long backoff: a device closed for flooding does not come straight back while the test looks.
    const conn = new HostConnection(pairing, { url, backoffMs: [5_000], onState: (state) => states.push(state) });
    cleanups.push(() => conn.stop());
    conn.start();
    await until(() => conn.connState === "live", { timeout: 10_000, what: `${label} live` });
    return { conn, pairing, states };
  };
  return { host, device, relay };
}

/** Until nothing at all waits in the agent's queue. */
const drained = (host: TestHost) => until(() => host.link.queueStats().frames === 0, { what: "the queue drained" });

describe("remote v1 across two hosts", () => {
  it("tells a device to read again, naming no bot, when it cannot be read which bots it sees", async () => {
    const made = makeHost("unread");
    const relay = await startTestRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.config.roomKey)] });
    cleanups.push(() => relay.close());
    const url = `ws://127.0.0.1:${relay.port}/ws`;
    const logs: string[] = [];
    const host = await runHost(made, url, "hi", { log: (text) => logs.push(text) });
    const paired = await pair(url, await linkFor(host), "phone");
    const noticed: Array<string[] | null> = [];
    const conn = new HostConnection(paired, { url, onChanged: (bots) => noticed.push(bots) });
    cleanups.push(() => conn.stop());
    conn.start();
    await until(() => conn.connState === "live", { timeout: 10_000, what: "device live" });
    await conn.call("host.info");
    const before = noticed.length;
    host.daemon.bots = async () => { throw new Error("botlingd did not answer"); };
    host.daemon.changed(["SAME-BOT"]);
    await until(() => noticed.length > before, { what: "a notice" });
    expect(noticed.slice(before)).toEqual([null]);
    expect(logs.some((text) => text.includes("change notice failed"))).toBe(true);
  });

  it("keeps the same bot id apart per host; revocation ends one host only and survives that host's reconnect", async () => {
    const madeA = makeHost("mac");
    const madeB = makeHost("linux");
    const relay: RelayServer = await startTestRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(madeA.config.roomKey), roomOfKey(madeB.config.roomKey)] });
    cleanups.push(() => relay.close());
    const url = `ws://127.0.0.1:${relay.port}/ws`;
    const hostA = await runHost(madeA, url, "chat on mac");
    const hostB = await runHost(madeB, url, "chat on linux");

    // Pair with both. A spent code does not pair twice.
    const linkA = await linkFor(hostA);
    const pairingA = await pair(url, linkA, "phone");
    const pairingB = await pair(url, await linkFor(hostB), "phone");
    expect(pairingA.hostId).not.toBe(pairingB.hostId);
    await expect(pair(url, linkA, "again")).rejects.toThrow();

    const states: Record<string, ConnState[]> = { a: [], b: [] };
    const changed: Record<string, Array<string[] | null>> = { a: [], b: [] };
    const a = new HostConnection(pairingA, { url, onState: (s) => states.a!.push(s), onChanged: (bots) => changed.a!.push(bots), backoffMs: [100, 200] });
    const b = new HostConnection(pairingB, { url, onState: (s) => states.b!.push(s), onChanged: (bots) => changed.b!.push(bots), backoffMs: [100, 200] });
    cleanups.push(() => a.stop(), () => b.stop());
    a.start(); b.start();
    await until(() => a.connState === "live" && b.connState === "live", { timeout: 10_000, what: "both live" });

    // Same bot id, two hosts, two chats.
    const chatA = await a.call<RemoteChat>("chat.read", { botId: "SAME-BOT" });
    const chatB = await b.call<RemoteChat>("chat.read", { botId: "SAME-BOT" });
    expect(chatA.ok && chatA.result.lines.map((l) => l.text)).toEqual(["chat on mac"]);
    expect(chatB.ok && chatB.result.lines.map((l) => l.text)).toEqual(["chat on linux"]);

    // A send on A reaches A's botlingd only; a change notice on A reaches only A's connection.
    const sent = await a.call<ActionReceipt>("chat.send", { botId: "SAME-BOT", text: "only mac", key: "host-a-key-1" });
    expect(sent).toMatchObject({ ok: true, result: { state: "done" } });
    expect(hostA.daemon.actions).toHaveLength(1);
    expect(hostB.daemon.actions).toHaveLength(0);
    changed.a!.length = 0; changed.b!.length = 0;
    hostA.daemon.changed(["SAME-BOT"]);
    await until(() => changed.a!.length > 0, { timeout: 5_000, what: "notice on A" });
    expect(changed.a).toEqual([["SAME-BOT"]]);
    expect(changed.b).toEqual([]);

    // Revoke on A (another process: a second store on the same folder). A ends; B keeps working.
    new DeviceStore(hostA.dir).revoke(pairingA.deviceId);
    await until(() => a.connState === "revoked", { timeout: 10_000, what: "A revoked" });
    expect(await a.call("bots.list")).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(await b.call("bots.list")).toMatchObject({ ok: true });

    // A reconnects to the relay: the revoked token is still refused.
    await hostA.restart();
    const again = new HostConnection(pairingA, { url, backoffMs: [50, 50, 50, 50], liveness: { deniedMs: 300 } });
    cleanups.push(() => again.stop());
    again.start();
    await until(() => again.connState === "revoked", { timeout: 10_000, what: "revoked after reconnect" });
    expect(hostA.daemon.actions).toHaveLength(1);
  }, 60_000);

  it("settles an action that was out when the connection dropped as unconfirmed, and its receipt tells what happened", async () => {
    const made = makeHost("mini");
    const relay = await startTestRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.config.roomKey)] });
    cleanups.push(() => relay.close());
    const url = `ws://127.0.0.1:${relay.port}/ws`;
    const host = await runHost(made, url, "hello");
    const pairing = await pair(url, await linkFor(host), "phone");
    const conn = new HostConnection(pairing, { url, backoffMs: [100, 100] });
    cleanups.push(() => conn.stop());
    conn.start();
    await until(() => conn.connState === "live", { timeout: 10_000, what: "live" });

    // Hold the outcome, drop the host's relay connection while the action is out.
    host.daemon.hold = true;
    const out = conn.call<ActionReceipt>("chat.send", { botId: "SAME-BOT", text: "while dropping", key: "drop-key-001" });
    await until(() => host.daemon.actions.length === 1, { timeout: 5_000, what: "action reached the host" });
    void host.restart();
    const settled = await out;
    // Either the pending receipt arrived before the drop, or the drop settled it unconfirmed: never "failed", never resent.
    expect(settled.ok ? (settled.result as ActionReceipt).state : (settled as { error: { code: string } }).error.code).toMatch(/^(pending|unconfirmed)$/);
    // Offline: an action is not sent at all.
    await until(() => conn.connState === "live", { timeout: 10_000, what: "live again" });
    host.daemon.deliver();
    const checked = await conn.call<ActionReceipt>("receipt", { key: "drop-key-001" });
    expect(checked).toMatchObject({ ok: true, result: { state: "done" } });
    expect(host.daemon.actions).toHaveLength(1);
    conn.stop();
    expect(await conn.call("chat.send", { botId: "SAME-BOT", text: "x", key: "after-stop-1" })).toMatchObject({ ok: false, error: { code: "offline" } });
  }, 60_000);

  it("lets a second agent with the same room key keep the room: the displaced one stops instead of taking it back", async () => {
    const made = makeHost("twin");
    const relay = await startTestRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.config.roomKey)] });
    cleanups.push(() => relay.close());
    const url = `ws://127.0.0.1:${relay.port}/ws`;
    const logs: string[] = [];
    const first = await runHost(made, url, "first", { log: (text) => logs.push(text) });
    const second = await runHost(made, url, "second");
    await until(() => first.link.displaced, { timeout: 5_000, what: "first displaced" });
    // Several backoff steps later: no fight (the first never came back to throw the second out).
    await sleep(800);
    expect([first.link.connected, second.link.connected, second.link.displaced]).toEqual([false, true, false]);
    expect(relay.relay.stats()).toMatchObject({ connections: 1, rooms: 1 });
    expect(logs.filter((text) => text.includes("took the relay room"))).toHaveLength(1);
  }, 30_000);

  it("answers a device's calls over its share busy at once, and a revocation ends the calls still out", async () => {
    const made = makeHost("busy");
    const relay = await startTestRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.config.roomKey)] });
    cleanups.push(() => relay.close());
    const url = `ws://127.0.0.1:${relay.port}/ws`;
    const host = await runHost(made, url, "slow");
    const pairing = await pair(url, await linkFor(host), "phone");
    const conn = new HostConnection(pairing, { url, backoffMs: [100] });
    cleanups.push(() => conn.stop());
    conn.start();
    await until(() => conn.connState === "live", { timeout: 10_000, what: "live" });
    const slow = gate();
    host.daemon.readGate = slow.wait;
    const calls = Array.from({ length: MAX_CALLS_PER_PEER + 1 }, () => conn.call("chat.read", { botId: "SAME-BOT" }));
    expect(await calls[MAX_CALLS_PER_PEER]).toMatchObject({ ok: false, error: { code: "busy" } });
    // Revoked while four calls wait at the gateway: the device is told and closed first; nothing it asked comes after.
    new DeviceStore(host.dir).revoke(pairing.deviceId);
    await until(() => conn.connState === "revoked", { timeout: 10_000, what: "revoked" });
    for (const call of calls.slice(0, MAX_CALLS_PER_PEER)) expect(await call).toMatchObject({ ok: false, error: { code: "revoked" } });
    slow.open();
    await sleep(100);
    expect(host.daemon.actions).toEqual([]);
  }, 30_000);

  it("keeps a revoked device out after the relay restarts on the same port; others come back", async () => {
    const made = makeHost("restart");
    const rooms = [roomOfKey(made.config.roomKey)];
    const first = await startTestRelay({ ...DEFAULT_CONFIG, port: 0, rooms });
    const port = first.port;
    const url = `ws://127.0.0.1:${port}/ws`;
    const host = await runHost(made, url, "chat");
    const keep = await pair(url, await linkFor(host), "kept");
    const gone = await pair(url, await linkFor(host), "gone");
    new DeviceStore(host.dir).revoke(gone.deviceId);
    host.link.syncAllow();
    await first.close();
    // Nothing of the old relay survives (allow lists are in memory only); the agent sends its list again on `ready`.
    const second = await startTestRelay({ ...DEFAULT_CONFIG, port, rooms });
    cleanups.push(() => second.close());
    await until(() => host.link.connected && second.relay.stats().rooms === 1, { timeout: 10_000, what: "agent back on the new relay" });
    const revoked = new HostConnection(gone, { url, backoffMs: [50, 50, 50, 50], liveness: { deniedMs: 300 } });
    const kept = new HostConnection(keep, { url, backoffMs: [100] });
    cleanups.push(() => revoked.stop(), () => kept.stop());
    revoked.start(); kept.start();
    await until(() => revoked.connState === "revoked" && kept.connState === "live", { timeout: 10_000, what: "revoked stays out, kept is back" });
    expect(await kept.call("bots.list")).toMatchObject({ ok: true });
  }, 30_000);

  it("the agent gives up on a relay that went silent or never said ready, and connects again", async () => {
    const made = makeHost("silent");
    const silent = await stuckRelay((msg, conn) => { if (msg.t === "desk") conn.send(JSON.stringify({ t: "ready", room: "r" })); });
    const logs: string[] = [];
    await runHost(made, silent.url, "x", { pingMs: 100, idleMs: 400, checkMs: 50, log: (text) => logs.push(text) });
    await until(() => silent.hellos.length >= 2, { timeout: 5_000, what: "a second hello after the relay went silent" });
    expect(logs.some((text) => text.includes("relay silent"))).toBe(true);
    const never = await stuckRelay(() => undefined);
    const config = { ...makeHost("never").config, relay: never.url };
    const devices = new DeviceStore(mkdtempSync(join(tmpdir(), "remote-never-")));
    const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(null), daemon: new FakeDaemon() });
    const lonely: string[] = [];
    const link = new HostLink({ config, devices, gateway, backoffMinMs: 50, backoffMaxMs: 100, idleMs: 300, checkMs: 50, log: (text) => lonely.push(text) });
    cleanups.push(() => link.stop());
    link.start();
    await until(() => never.hellos.length >= 2, { timeout: 5_000, what: "a second hello after no ready" });
    expect(lonely.some((text) => text.includes("no ready"))).toBe(true);
  }, 30_000);

  it("the page gives up on a silent relay (an action out becomes unconfirmed), on one that never says ready, and probes when it comes back", async () => {
    const pairing = { hostId: "H", hostName: "h", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d", expiresAt: 0 };
    const ready = (msg: { t?: string }, conn: WsConnection) => {
      if (msg.t !== "join") return;
      conn.send(JSON.stringify({ t: "joined", peer: "p" }));
      conn.send(JSON.stringify({ t: "d", d: JSON.stringify({ t: "ready", hostId: "H", hostName: "h", deviceId: "d", expiresAt: 0 }) }));
    };
    const silent = await stuckRelay(ready);
    const states: ConnState[] = [];
    const idle = new HostConnection(pairing, { url: silent.url, backoffMs: [100], onState: (state) => states.push(state), liveness: { pingMs: 100, idleMs: 500, tickMs: 50 } });
    cleanups.push(() => idle.stop());
    idle.start();
    await until(() => idle.connState === "live", { timeout: 5_000, what: "live" });
    const out = await idle.call("chat.send", { botId: "B", text: "into the void", key: "void-key-0001" });
    expect(out).toMatchObject({ ok: false, error: { code: "unconfirmed" } });
    await until(() => silent.hellos.length >= 2, { timeout: 5_000, what: "joined again" });
    expect(states.slice(0, 2)).toEqual(["live", "connecting"]);

    const never = await stuckRelay((msg, conn) => { if (msg.t === "join") conn.send(JSON.stringify({ t: "joined", peer: "p" })); });
    const waiting = new HostConnection(pairing, { url: never.url, backoffMs: [100], liveness: { readyMs: 300, tickMs: 50 } });
    cleanups.push(() => waiting.stop());
    waiting.start();
    await until(() => never.hellos.length >= 2, { timeout: 5_000, what: "joined again after no ready" });
    expect(waiting.connState).not.toBe("live");

    const probe = await stuckRelay(ready);
    const back = new HostConnection(pairing, { url: probe.url, backoffMs: [100], liveness: { pingMs: 60_000, idleMs: 60_000, probeMs: 300, tickMs: 50 } });
    cleanups.push(() => back.stop());
    back.start();
    await until(() => back.connState === "live", { timeout: 5_000, what: "live" });
    await sleep(400);
    expect(probe.hellos).toHaveLength(1); // nothing to give up on while nobody asks
    back.resume(); // the page came back: the relay does not answer the probe
    await until(() => probe.hellos.length >= 2, { timeout: 5_000, what: "joined again after the probe" });
  }, 30_000);

  it("the page opens a second connection beside one that stopped answering, keeps the first if it answers after all, and asks a read again on the one that took over", async () => {
    const pairing = { hostId: "H", hostName: "h", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d", expiresAt: 0 };
    const conns: WsConnection[] = [];
    let slow = 0;
    const relay = await stuckRelay((msg, conn) => {
      const d = (msg as { t?: string; d?: string }).d;
      if (msg.t === "join") {
        conns.push(conn);
        conn.send(JSON.stringify({ t: "joined", peer: "p" }));
        conn.send(JSON.stringify({ t: "d", d: JSON.stringify({ t: "ready", hostId: "H", hostName: "h", deviceId: "d", expiresAt: 0 }) }));
      } else if (msg.t === "d" && d) {
        const call = JSON.parse(d) as { t: string; id: string };
        if (call.t !== "call") return;
        const answer = () => conn.send(JSON.stringify({ t: "d", d: JSON.stringify({ t: "res", id: call.id, ok: true, result: { from: conns.indexOf(conn) } }) }));
        // The first connection: slow for its first call (longer than `stallMs`, the second one not yet in), then dead.
        if (conns.indexOf(conn) > 0) answer();
        else if (slow++ === 0) setTimeout(answer, 400);
      }
    });
    const conn = new HostConnection(pairing, { url: relay.url, backoffMs: [100], liveness: { pingMs: 60_000, idleMs: 60_000, stallMs: 1_000, tickMs: 50 } });
    cleanups.push(() => conn.stop());
    conn.start();
    await until(() => conn.connState === "live", { timeout: 5_000, what: "live" });
    // Slow but alive: answered before anything is replaced.
    expect(await conn.call("bots.list")).toMatchObject({ ok: true, result: { from: 0 } });
    expect(relay.hellos).toHaveLength(1);
    // Now silent: the second connection takes over and the read is asked again there.
    expect(await conn.call("bots.list")).toMatchObject({ ok: true, result: { from: 1 } });
    expect(relay.hellos).toHaveLength(2);
    expect(conn.connState).toBe("live");
  }, 30_000);

  it("sends running text only for a bot the device sees at that moment, and nothing once it is revoked", async () => {
    const made = makeHost("watch");
    const relay = await startTestRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.config.roomKey)] });
    cleanups.push(() => relay.close());
    const url = `ws://127.0.0.1:${relay.port}/ws`;
    const config = { ...made.config, relay: url };
    const devices = new DeviceStore(made.dir);
    const daemon = new FakeDaemon();
    daemon.bots_ = [fakeBot("SEEN", "seen"), fakeBot("OTHER", "other")];
    let text = "hello";
    let grow: (botId: string) => void = () => undefined;
    const reads: string[] = [];
    Object.assign(daemon, {
      onLive: (listener: (botId: string) => void) => { grow = listener; return () => undefined; },
      liveText: (botId: string) => ({ turnId: `turn-${botId}`, seg: 0, text }),
      chat: async (botId: string) => { reads.push(botId); return { messages: [], running: { turnId: `turn-${botId}`, messageId: `reply-${botId}` }, live: [] }; },
    });
    const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(made.dir), daemon });
    // The scope checks, counted as they answer (after the first notices below, each one is for a running-text frame).
    const sees = gateway.sees.bind(gateway);
    let asked = 0;
    let onAsked: (deviceId: string) => void = () => undefined;
    gateway.sees = async (deviceId, botId) => { const ok = await sees(deviceId, botId); asked++; onAsked(deviceId); return ok; };
    const link = new HostLink({ config, devices, gateway });
    cleanups.push(() => link.stop());
    link.start();
    await link.whenReady();
    const { secret } = devices.createOffer({ bots: ["SEEN"], project: null });
    link.syncAllow();
    await until(() => relay.relay.allows(roomOfKey(config.roomKey), secret), { what: "the pairing code in the relay's allow list" });
    const paired = await pair(url, { v: 1, relayRoom: roomOfKey(config.roomKey), hostId: config.hostId, hostName: config.hostName, secret }, "phone");
    const got: string[] = [];
    const noticed: string[][] = [];
    const conn = new HostConnection(paired, { url, onLive: (live) => got.push(`${live.botId}:${live.text}`), onChanged: (bots) => { if (bots) noticed.push(bots); } });
    cleanups.push(() => conn.stop());
    conn.start();
    await until(() => conn.connState === "live", { timeout: 10_000, what: "device live" });
    // A change notice names only bots the device sees.
    daemon.changed(["OTHER"]);
    daemon.changed(["SEEN"]);
    await until(() => noticed.length > 0, { what: "a change notice" });
    await conn.call("host.info");
    expect(noticed).toEqual([["SEEN"]]);
    // Each step: the text grows, then an answer to a later call shows everything sent before it has arrived.
    const step = async (botId: string) => {
      await conn.call("host.info"); // the host has the watch
      const before = asked;
      text += "!";
      grow(botId);
      await until(() => asked > before, { what: "the scope check" });
      await conn.call("host.info");
    };
    conn.watch("OTHER");
    await step("OTHER");
    expect([got, daemon.followed, reads]).toEqual([[], [], []]);
    conn.watch("SEEN");
    await until(() => got.length > 0, { what: "running text" });
    expect(daemon.followed).toEqual(["SEEN"]);
    // It leaves what the device sees: nothing more.
    daemon.bots_ = [fakeBot("OTHER", "other")];
    const before = got.length;
    await step("SEEN");
    expect(got).toHaveLength(before);
    daemon.bots_ = [fakeBot("SEEN", "seen")];
    await step("SEEN");
    await until(() => got.length > before, { what: "running text again" });
    // Revoked between the scope check and the frame.
    const after = got.length;
    let revoked = false;
    onAsked = (deviceId) => { devices.revoke(deviceId); revoked = true; };
    text += " secret";
    grow("SEEN");
    await until(() => revoked && conn.connState === "revoked", { timeout: 10_000, what: "revoked" });
    expect(got).toHaveLength(after);
  }, 30_000);

  it("closes a device with too much waiting for it, and leaves the others alone", async () => {
    const logs: string[] = [];
    const { device } = await slowHost("peer-cap", { pacePerSecond: 2, paceBurst: 1, peerQueueBytes: 1_200 }, logs);
    const flood = await device("flood");
    const calm = await device("calm");
    // Four chat reads of ~750 bytes each wait for the flooding device at 2 frames/s: two are already over its 1 200 bytes.
    for (let i = 0; i < MAX_CALLS_PER_PEER; i++) void flood.conn.call("chat.read", { botId: "SAME-BOT" });
    await until(() => flood.states.includes("connecting"), { timeout: 10_000, what: "flooding device closed" });
    flood.conn.stop();
    expect(logs.some((text) => text.includes("not keeping up"))).toBe(true);
    expect(calm.conn.connState).toBe("live");
    expect(await calm.conn.call("host.info")).toMatchObject({ ok: true });
  }, 60_000);

  it("over the whole queue's bound closes the device with the most waiting, not the others", async () => {
    const logs: string[] = [];
    const { host, device } = await slowHost("all-cap", { pacePerSecond: 2, paceBurst: 1, queueFrames: 5 }, logs);
    const big = await device("big");
    const small = await device("small");
    await drained(host);
    // The big device's four reads are held at botlingd; the small one's answers (few bytes) wait in the queue; then the
    // big one's four answers come in on top of them all at once: over the bound of 5 device frames.
    const slow = gate();
    host.daemon.readGate = slow.wait;
    for (let i = 0; i < MAX_CALLS_PER_PEER; i++) void big.conn.call("chat.read", { botId: "SAME-BOT" });
    await until(() => host.daemon.gatedReads >= MAX_CALLS_PER_PEER, { what: "the big device's reads held" });
    const smallCalls = Array.from({ length: MAX_CALLS_PER_PEER }, () => small.conn.call("host.info"));
    await until(() => { const stats = host.link.queueStats(); return Object.keys(stats.peers).length === 1 && stats.frames >= 2; }, { every: 5, what: "two of the small device's answers waiting" });
    slow.open(); // in the same turn as the check above
    await until(() => big.states.includes("connecting"), { timeout: 10_000, what: "the biggest device closed" });
    big.conn.stop();
    expect(logs.some((text) => text.includes("queue is full"))).toBe(true);
    for (const call of smallCalls) expect(await call).toMatchObject({ ok: true });
    expect(small.conn.connState).toBe("live");
  }, 60_000);

  it("puts a revocation ahead of everything waiting: the device gets none of its queued answers", async () => {
    const logs: string[] = [];
    const { host, device, relay } = await slowHost("revoke-first", { pacePerSecond: 2, paceBurst: 1 }, logs);
    const target = await device("target");
    await drained(host);
    const slow = gate();
    host.daemon.readGate = slow.wait;
    const calls = Array.from({ length: MAX_CALLS_PER_PEER }, () => target.conn.call("chat.read", { botId: "SAME-BOT" }));
    await until(() => host.daemon.gatedReads >= MAX_CALLS_PER_PEER, { what: "four reads held at botlingd" });
    slow.open(); // four answers go into the queue at once; at 2 frames/s draining them would take 2 s
    await until(() => host.link.queueStats().frames >= MAX_CALLS_PER_PEER - 1, { what: "the answers waiting" });
    const revokedAt = Date.now();
    new DeviceStore(host.dir).revoke(target.pairing.deviceId);
    // Right after the revocation, while its notice and kick still wait (two room frames: the kick has not gone out, the
    // relay still has the device): nothing else waits, the device's answers were dropped from the queue.
    const after = await until(() => { const stats = host.link.queueStats(); return stats.controlFrames >= 2 ? stats : null; }, { every: 5, what: "the revocation queued" });
    expect(after.peers).toEqual({});
    expect(after.frames).toBe(after.controlFrames);
    expect(relay.relay.stats().peers).toBe(1);
    await until(() => target.conn.connState === "revoked", { timeout: 10_000, what: "revoked" });
    expect(Date.now() - revokedAt).toBeLessThan(1_500);
    expect(host.link.queueStats().peers).toEqual({});
    const results = await Promise.all(calls);
    // At most the one answer that had already gone out before the revocation; the rest were dropped from the queue.
    expect(results.filter((result) => result.ok).length).toBeLessThanOrEqual(1);
    expect(results.filter((result) => !result.ok && result.error.code === "revoked").length).toBeGreaterThanOrEqual(MAX_CALLS_PER_PEER - 1);
  }, 60_000);
  it("never closes a device because room frames pile up: kicks are queued once each, and past their bound the agent reconnects", async () => {
    // A stand-in relay that takes the agent's frames but opens connections as the test says (no real relay paces this).
    const seen: Array<{ t?: string; peer?: string }> = [];
    let relayConn: WsConnection | null = null;
    const relay = await stuckRelay((msg, conn) => {
      seen.push(msg);
      if (msg.t === "desk") { relayConn = conn; conn.send(JSON.stringify({ t: "ready", room: "r" })); }
    });
    const made = makeHost("control");
    const logs: string[] = [];
    const host = await runHost(made, relay.url, "chat", {
      log: (text) => logs.push(text), checkMs: 60_000, pingMs: 600_000, idleMs: 600_000,
      // One frame every 2 s: what is queued in this test stays queued while it looks.
      limits: { pacePerSecond: 0.5, paceBurst: 1, queueFrames: 3, controlFrames: 6 },
    });
    await until(() => seen.some((msg) => msg.t === "allow"), { what: "the first allow list out" });
    const open = (peer: string, h: string) => relayConn!.send(JSON.stringify({ t: "open", peer, h }));

    // A paired device whose `ready` waits in the queue.
    const { secret } = host.devices.createOffer({ bots: "*", project: null });
    const token = "device-token-".padEnd(43, "x");
    expect(host.devices.completePairing(sha256hex(secret), "kept", token)).not.toBeNull();
    open("kept", sha256hex(token));
    await until(() => (host.link.queueStats().peers.kept ?? 0) > 0, { what: "the device's ready waiting" });

    // Strangers: each is kicked; the same one again is not queued twice. Five kicks and the device's frame: more frames
    // than the devices' bound of 3, yet only room frames, so the device is not closed for them.
    const stranger = "0".repeat(64);
    open("x1", stranger);
    await until(() => host.link.queueStats().controlFrames === 1, { what: "one kick waiting" });
    open("x1", stranger);
    for (const peer of ["x2", "x3", "x4", "x5"]) open(peer, stranger);
    await until(() => host.link.queueStats().controlFrames === 5, { what: "five kicks waiting" });
    expect(host.link.queueStats()).toMatchObject({ frames: 6, controlFrames: 5 });
    expect(host.link.queueStats().peers.kept).toBeGreaterThan(0);
    expect(logs.some((text) => text.includes("queue is full"))).toBe(false);

    // Past the room frames' own bound: the agent drops this relay connection and connects again (every device joins
    // again), and it never sent a kick for the device.
    for (const peer of ["x6", "x7"]) open(peer, stranger);
    await until(() => relay.hellos.filter((msg) => msg.t === "desk").length >= 2, { what: "the agent connected again" });
    expect(logs.some((text) => text.includes("not taking frames"))).toBe(true);
    expect(seen.some((msg) => msg.t === "kick" && msg.peer === "kept")).toBe(false);
    expect(host.link.queueStats().controlFrames).toBeLessThanOrEqual(1);
  }, 30_000);
});
