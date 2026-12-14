// Remote v1 end to end on a real botlingd (out/server/main.cjs, fake engine, temp data folder): the host agent's daemon
// link (src/remote/daemon-port.ts) over botlingd's local socket, its gateway and relay link, the personal relay on
// loopback, and the page's client (web-remote/src/client.ts) as a paired device. Nothing is mocked between the device
// and botlingd. Checked: pairing; the bot list with the main bot; a message sent from the device gets the bot's reply
// (a change notice, then a read); an ordinary choice is answered once (a repeated key gets the same receipt, another key
// is refused, botlingd shows one pick); revoking ends the device at once; botlingd never takes the agent for the window.
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { startRelay } from "../../../relay/src/server";
import { MemoryFeStorage } from "../../src/fe-link";
import { unixDial } from "../../src/fe-link/unix-dial";
import { DaemonLink } from "../../src/remote/daemon-port";
import { DeviceStore, initHost, roomOfKey } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { HostLink } from "../../src/remote/host-link";
import { Journal } from "../../src/remote/journal";
import type { ActionReceipt, RemoteBot, RemoteChat } from "../../src/remote/wire";
import { HostConnection, pair } from "../../web-remote/src/client";
import { BotlingdProcess, mainBotOf, testRoot } from "../botlingd-harness";
import { until } from "../helpers";

const root = testRoot("remote-daemon");
const closers: Array<() => unknown> = [];
afterAll(async () => { for (const close of closers.reverse()) await close(); });

describe("remote v1 on a real botlingd", () => {
  it("pairs, lists bots, sends and gets the reply, answers a choice once, and revokes", async () => {
    const daemon = new BotlingdProcess(join(root, "data"));
    closers.push(() => daemon.stop("SIGKILL"));
    await daemon.ready();
    const MAIN = mainBotOf(join(root, "data"));

    const stateDir = join(root, "remote");
    const made = initHost(stateDir, { hostName: "test-mac", relay: "ws://127.0.0.1:1/ws" });
    const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.roomKey)] });
    closers.push(() => relay.close());
    const url = `ws://127.0.0.1:${relay.port}/ws`;
    const config = { ...made, relay: url };

    const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: unixDial({ path: daemon.socket }), token: () => daemon.token, outcomeWaitMs: 30_000 });
    closers.push(() => port.close());
    await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
    const devices = new DeviceStore(stateDir);
    const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(stateDir), daemon: port });
    const host = new HostLink({ config, devices, gateway });
    closers.push(() => host.stop());
    host.start();
    await host.whenReady();

    const { secret } = devices.createOffer({ bots: "*", project: null });
    host.syncAllow();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const pairing = await pair(url, { v: 1, relayRoom: roomOfKey(config.roomKey), hostId: config.hostId, hostName: config.hostName, secret }, "phone");
    const notices: Array<string[] | null> = [];
    const conn = new HostConnection(pairing, { url, onChanged: (bots) => notices.push(bots) });
    closers.push(() => conn.stop());
    conn.start();
    await until(() => conn.connState === "live", { timeout: 10_000, what: "device live" });

    const list = await conn.call<{ bots: RemoteBot[] }>("bots.list");
    expect(list.ok, JSON.stringify(list)).toBe(true);
    expect(list.ok && list.result.bots.map((bot) => bot.id)).toContain(MAIN);
    expect(JSON.stringify(list)).not.toMatch(/"folder"|botlingd\.token/);

    // Send, then the reply arrives: a notice, and a read shows it.
    const sent = await conn.call<ActionReceipt>("chat.send", { botId: MAIN, text: "/say hello from the phone", key: "e2e-send-0001" });
    expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true, result: { state: "done" } });
    const replyId = sent.ok ? sent.result.messageId : undefined;
    expect(replyId).toBeTruthy();
    const chat = await until(async () => {
      const read = await conn.call<RemoteChat>("chat.read", { botId: MAIN });
      return read.ok && read.result.lines.some((l) => l.id === replyId && l.text.includes("hello from the phone") && l.state === "done") ? read.result : null;
    }, { timeout: 60_000, every: 300, what: "the reply" });
    expect(chat.lines.filter((l) => l.role === "user" && l.text === "/say hello from the phone")).toHaveLength(1);
    expect(notices.some((bots) => bots?.includes(MAIN))).toBe(true);

    // An ordinary choice, answered once.
    expect(await conn.call<ActionReceipt>("chat.send", { botId: MAIN, text: "/choices", key: "e2e-send-0002" })).toMatchObject({ ok: true, result: { state: "done" } });
    const question = await until(async () => {
      const read = await conn.call<RemoteChat>("chat.read", { botId: MAIN });
      return read.ok ? read.result.lines.find((l) => l.answerable && l.choices?.length) ?? null : null;
    }, { timeout: 60_000, every: 300, what: "the choice" });
    const chosen = await conn.call<ActionReceipt>("chat.choose", { botId: MAIN, messageId: question.id, index: 0, key: "e2e-choose-01" });
    expect(chosen, JSON.stringify(chosen)).toMatchObject({ ok: true, result: { state: "done" } });
    expect(await conn.call("chat.choose", { botId: MAIN, messageId: question.id, index: 0, key: "e2e-choose-01" })).toMatchObject({ ok: true, result: { state: "done" } });
    expect(await conn.call("chat.choose", { botId: MAIN, messageId: question.id, index: 1, key: "e2e-choose-02" })).toMatchObject({ ok: false, error: { code: "already_answered" } });
    const after = await until(async () => {
      const read = await conn.call<RemoteChat>("chat.read", { botId: MAIN });
      const found = read.ok ? read.result.lines.find((l) => l.id === question.id) : undefined;
      return found && found.chosen === 0 ? found : null;
    }, { timeout: 30_000, every: 300, what: "the pick shown" });
    expect(after.answerable).toBe(false);

    // Not the window: botlingd never sent the agent a shell ask, and the agent's hello was not "desktop".
    expect(daemon.log).not.toMatch(/cannot send/);

    // Revoke (as the CLI does, from another store): the device ends at once.
    new DeviceStore(stateDir).revoke(pairing.deviceId);
    await until(() => conn.connState === "revoked", { timeout: 10_000, what: "revoked" });
    expect(await conn.call("bots.list")).toMatchObject({ ok: false, error: { code: "revoked" } });
  }, 180_000);
});
