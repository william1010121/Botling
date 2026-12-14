// Remote v1 across two hosts on one personal relay, over real loopback WebSockets (relay/src, src/remote/host-link.ts,
// web-remote/src/client.ts): both hosts have a bot with the same id, and a device paired with both reads, sends and is
// notified per host, never across. Pairing codes are single use; revoking on one host ends that host's session at once
// (the other keeps working) and the token stays refused after that host reconnects. An action out when the connection
// dropped comes back `unconfirmed` and is answered by its receipt, not sent again.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { startRelay, type RelayServer } from "../../../relay/src/server";
import { DeviceStore, initHost, roomOfKey, type HostConfig } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { HostLink } from "../../src/remote/host-link";
import { Journal } from "../../src/remote/journal";
import type { ActionReceipt, RemoteChat } from "../../src/remote/wire";
import { HostConnection, pair, type ConnState, type PairLink } from "../../web-remote/src/client";
import { until } from "../helpers";
import { FakeDaemon, fakeBot, line } from "../remote-fakes";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

interface TestHost { config: HostConfig; devices: DeviceStore; daemon: FakeDaemon; link: HostLink; dir: string; restart(): Promise<void> }

function makeHost(name: string): { config: HostConfig; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), `remote-host-${name}-`));
  return { config: initHost(dir, { hostName: name, relay: "ws://127.0.0.1:1/ws" }), dir };
}

async function runHost(made: { config: HostConfig; dir: string }, url: string, chatText: string): Promise<TestHost> {
  const config = { ...made.config, relay: url };
  const devices = new DeviceStore(made.dir);
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("SAME-BOT", `bot on ${config.hostName}`)];
  daemon.chats.set("SAME-BOT", [line("l1", chatText)]);
  const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(made.dir), daemon });
  const host: TestHost = {
    config, devices, daemon, dir: made.dir,
    link: new HostLink({ config, devices, gateway, backoffMinMs: 100, backoffMaxMs: 200 }),
    async restart() { host.link.stop(); host.link = new HostLink({ config, devices, gateway, backoffMinMs: 100, backoffMaxMs: 200 }); host.link.start(); await host.link.whenReady(); },
  };
  host.link.start();
  cleanups.push(() => host.link.stop());
  await host.link.whenReady();
  return host;
}

async function linkFor(host: TestHost): Promise<PairLink> {
  const { secret } = host.devices.createOffer({ bots: "*", project: null });
  host.link.syncAllow();
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { v: 1, relayRoom: roomOfKey(host.config.roomKey), hostId: host.config.hostId, hostName: host.config.hostName, secret };
}

describe("remote v1 across two hosts", () => {
  it("keeps the same bot id apart per host; revocation ends one host only and survives that host's reconnect", async () => {
    const madeA = makeHost("mac");
    const madeB = makeHost("linux");
    const relay: RelayServer = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(madeA.config.roomKey), roomOfKey(madeB.config.roomKey)] });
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
    const again = new HostConnection(pairingA, { url, backoffMs: [50, 50, 50, 50] });
    cleanups.push(() => again.stop());
    again.start();
    await until(() => again.connState === "revoked", { timeout: 10_000, what: "revoked after reconnect" });
    expect(hostA.daemon.actions).toHaveLength(1);
  }, 60_000);

  it("settles an action that was out when the connection dropped as unconfirmed, and its receipt tells what happened", async () => {
    const made = makeHost("mini");
    const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.config.roomKey)] });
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
    host.daemon.release();
    const checked = await conn.call<ActionReceipt>("receipt", { key: "drop-key-001" });
    expect(checked).toMatchObject({ ok: true, result: { state: "done" } });
    expect(host.daemon.actions).toHaveLength(1);
    conn.stop();
    expect(await conn.call("chat.send", { botId: "SAME-BOT", text: "x", key: "after-stop-1" })).toMatchObject({ ok: false, error: { code: "offline" } });
  }, 60_000);
});
