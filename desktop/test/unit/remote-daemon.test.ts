// Remote v1 end to end on a real botlingd (out/server/main.cjs, fake engine, temp data folder): the host agent's daemon
// link (src/remote/daemon-port.ts) over botlingd's local socket, its gateway and relay link, the personal relay on
// loopback, and the page's client (web-remote/src/client.ts) as a paired device. Nothing is mocked between the device
// and botlingd. Checked: pairing; the bot list with the main bot; a message sent from the device gets the bot's reply
// (read only when a change notice naming the bot came after the send, never by polling, the first read's own
// subscription notice waited out first); an ordinary choice is answered once (a repeated key gets the same receipt, another key
// is refused, botlingd shows one pick); revoking ends the device at once; botlingd never takes the agent for the window.
// Capability boundary, from the frames on the agent's own botlingd socket: its hello names device `remote-v1`; with only
// the agent attached an app op (a screenshot) is told no window is attached, and botlingd never sends the agent a
// `shell.*` (or `content.*`) frame; the agent only ever sends session frames (hello, sub, cmd, req, …) and only
// six reads (the bot list adds pins and colours, `settings.get`, and running workers' last steps, `subagent.view`; a
// chart a line names, `chat.htmlRender`)
// and four actions as commands; a device asking for `admin`, `content.*`, `shell.done`, raw `cmd`/`req` or
// `turn.start` gets `forbidden`, and one riding another op along in a read's or an action's arguments gets `bad_request`, with
// nothing going to botlingd.
// Then an agent stopped while an action is in flight (botlingd took it, its answer never came in): the restarted agent
// ties its journal to the stored outbox, botlingd applies the action once, the receipt turns done, a decision stays
// locked until then, and nothing is sent again.
// And an agent stopped after the journal had an action done but before the outbox item was released: the restarted
// agent releases it before it connects (no dial yet), the receipt is done, and the same key sends nothing again.
// And a device that sends to a bot no device has read (the agent follows no bot stream yet) still gets the change
// notice of the reply: the agent follows the bot an action is for once its checks pass.
// Charts: a chart the bot drew (html_render) is named by its line in `chat.read` and given by `render.get` as botlingd
// stored it (read by `chat.htmlRender`, by that line); an id no line names is refused with nothing read; after the
// revocation it is refused too.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { startRelay } from "../../../relay/src/server";
import { MemoryFeStorage, type Dial } from "../../src/fe-link";
import { unixDial } from "../../src/fe-link/unix-dial";
import { DaemonLink } from "../../src/remote/daemon-port";
import { DeviceStore, initHost, roomOfKey, sha256hex } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { HostLink } from "../../src/remote/host-link";
import { Journal } from "../../src/remote/journal";
import type { ActionReceipt, RemoteBot, RemoteBotList, RemoteBotSettings, RemoteChat, RemoteLine, RemoteOlder, RemoteFound, RemoteRenderDoc } from "../../src/remote/wire";
import { HostConnection, pair } from "../../web-remote/src/client";
import { Botlingd } from "../../src/server/botlingd";
import { NO_WINDOW_ERROR } from "../../src/server/shell-bridge";
import { BotlingdProcess, botlingdEnv, mainBotOf, ScriptClient, testRoot } from "../botlingd-harness";
import { desktop, until } from "../helpers";
import type { MessageOf } from "../../src/protocol";

const root = testRoot("remote-daemon");
const closers: Array<() => unknown> = [];
afterAll(async () => { for (const close of closers.reverse()) await close(); });

let shared: Promise<{ daemon: BotlingdProcess; MAIN: string }> | null = null;
/** One botlingd for the file (started once). */
function botlingd(): Promise<{ daemon: BotlingdProcess; MAIN: string }> {
  return shared ??= (async () => {
    const daemon = new BotlingdProcess(join(root, "data"), { FAKE_CLAUDE_INPUT: join(root, "engine-input.jsonl") });
    closers.push(() => daemon.stop("SIGKILL"));
    await daemon.ready();
    return { daemon, MAIN: mainBotOf(join(root, "data")) };
  })();
}

const text = (raw: string | Uint8Array): string => typeof raw === "string" ? raw : new TextDecoder().decode(raw);

/** What the fake engine read for the message carrying `probe` (null: it has not read it). */
function engineRead(probe: string): string | null {
  const file = join(root, "engine-input.jsonl");
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1) : [];
  return lines.map((line) => (JSON.parse(line) as { text: string }).text).find((said) => said.includes(probe)) ?? null;
}

/** The top-level `t` of a wire frame. */
function typeOf(raw: string | Uint8Array): string {
  const frame = text(raw);
  try { return String((JSON.parse(frame) as { t?: unknown }).t); } catch { return /"t":"([^"]+)"/.exec(frame)?.[1] ?? "?"; }
}

/** `req:<command>` / `cmd:<command>` for what the agent asks botlingd to read or do (null for other frames). */
function commandOfFrame(raw: string | Uint8Array): string | null {
  try {
    const frame = JSON.parse(text(raw)) as { t?: unknown; cmd?: { type?: unknown } };
    return frame.t === "req" || frame.t === "cmd" ? `${String(frame.t)}:${String(frame.cmd?.type)}` : null;
  } catch { return null; }
}

/** A dial to botlingd that records every frame's type both ways, the agent's commands, and its first frame as sent. */
function recordingDial(socketPath: string): { dial: Dial; inbound: string[]; outbound: string[]; commands: string[]; first: { raw: string | null } } {
  const inbound: string[] = [];
  const outbound: string[] = [];
  const commands: string[] = [];
  const first: { raw: string | null } = { raw: null };
  const dial: Dial = (handlers) => {
    const socket = unixDial({ path: socketPath })({ ...handlers, frame: (frame) => { inbound.push(typeOf(frame)); handlers.frame(frame); } });
    return {
      close: () => socket.close(),
      send: (frame) => {
        first.raw ??= text(frame);
        outbound.push(typeOf(frame));
        const command = commandOfFrame(frame);
        if (command) commands.push(command);
        socket.send(frame);
      },
    };
  };
  return { dial, inbound, outbound, commands, first };
}

/** The reads and actions the agent may ask botlingd for: nine reads, one mark (`chat.read`), four actions, three bot setting writes, nothing else. */
const AGENT_COMMANDS = new Set(["req:chat.snapshot", "req:waiting.list", "req:chat.open", "req:settings.get", "req:subagent.view", "req:waits.view", "req:chat.htmlRender", "req:chat.history", "req:chat.read", "req:chat.search", "req:bot.settings", "req:engine.models", "cmd:settings.set", "cmd:bot.configure", "cmd:heads.answerWith", "cmd:chat.send", "cmd:chat.choose", "cmd:chat.answer", "cmd:turn.stop"]);

/** What the agent may send botlingd: session frames only, never admin, content or shell answers. */
const AGENT_SENDS = new Set(["hello", "sub", "unsub", "ack", "history", "live.resync", "cmd", "cancel", "req", "ping", "bye"]);

/**
 * Reads only after a change notice naming `botId` came in past `from` (an index into `notices`), until `read` finds what
 * it waits for; never on a timer. The cursor moves before each read, so a notice that comes while a read is out starts
 * the next round. One deadline for the whole wait.
 */
async function readOnNotices<T>(notices: Array<string[] | null>, from: number, botId: string, read: () => Promise<T | null>, what: string, timeout = 60_000): Promise<T> {
  const deadline = Date.now() + timeout;
  let seen = from;
  for (;;) {
    await until(() => notices.slice(seen).some((bots) => bots?.includes(botId)), { timeout: Math.max(1, deadline - Date.now()), what: `a change notice naming ${botId} (${what})` });
    seen = notices.length;
    const found = await read();
    if (found) return found;
  }
}

describe("remote v1 on a real botlingd", () => {
  // In-process, so the server's shell bridge can be asked what the core would ask it.
  it("is not the window: with only the phone's agent attached, an app op finds no window and no shell.* reaches the agent", async () => {
    const dataDir = join(root, "no-window");
    mkdirSync(dataDir, { recursive: true });
    const server = await Botlingd.start({
      env: botlingdEnv(dataDir, { BOTLING_SERVER_PORT: "off", BOTLING_SERVER_BACKUP_CHECK_MS: "0" }),
      outDir: join(desktop, "out"), log: () => {}, stopSelf: () => {},
    });
    closers.push(() => server.stop());
    const wire = recordingDial(join(dataDir, "botlingd.sock"));
    const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: wire.dial, token: () => server.token, outcomeWaitMs: 30_000 });
    closers.push(() => port.close());
    port.start();
    await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
    expect(JSON.parse(wire.first.raw!)).toMatchObject({ t: "hello", deviceId: "remote-v1" });
    expect(server.shell.hasWindow).toBe(false);
    await expect(server.shell.appBridge().request("screenshot")).resolves.toEqual({ ok: false, error: NO_WINDOW_ERROR });
    expect(wire.inbound.filter((type) => type.startsWith("shell."))).toEqual([]);
  }, 60_000);

  it("pairs, lists bots, sends and gets the reply, answers a choice once, and revokes", async () => {
    const { daemon, MAIN } = await botlingd();

    const stateDir = join(root, "remote");
    const made = initHost(stateDir, { hostName: "test-mac", relay: "ws://127.0.0.1:1/ws" });
    const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.roomKey)] });
    closers.push(() => relay.close());
    const url = `ws://127.0.0.1:${relay.port}/ws`;
    const config = { ...made, relay: url };

    const wire = recordingDial(daemon.socket);
    const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: wire.dial, token: () => daemon.token, outcomeWaitMs: 30_000 });
    closers.push(() => port.close());
    const devices = new DeviceStore(stateDir);
    const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(stateDir), daemon: port });
    port.start();
    await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
    const host = new HostLink({ config, devices, gateway });
    closers.push(() => host.stop());
    host.start();
    await host.whenReady();

    const { secret } = devices.createOffer({ bots: "*", project: null });
    host.syncAllow();
    await until(() => relay.relay.allows(roomOfKey(config.roomKey), secret), { what: "the pairing code in the relay's allow list" });
    const pairing = await pair(url, { v: 1, relayRoom: roomOfKey(config.roomKey), hostId: config.hostId, hostName: config.hostName, secret }, "phone");
    const notices: Array<string[] | null> = [];
    let lastNoticeAt = 0;
    const conn = new HostConnection(pairing, { url, onChanged: (bots) => { notices.push(bots); lastNoticeAt = Date.now(); } });
    closers.push(() => conn.stop());
    conn.start();
    await until(() => conn.connState === "live", { timeout: 10_000, what: "device live" });
    expect(conn.answerWith).toBe(true);

    const list = await conn.call<{ bots: RemoteBot[] }>("bots.list");
    expect(list.ok, JSON.stringify(list)).toBe(true);
    expect(list.ok && list.result.bots.map((bot) => bot.id)).toContain(MAIN);
    expect(JSON.stringify(list)).not.toMatch(/"folder"|botlingd\.token/);

    // Open the chat first: the agent follows MAIN's stream from this read on, and that first subscription's snapshot
    // brings a notice of its own (gathered for 500 ms). Wait for it and for the notices to go quiet (none for a
    // second), so it cannot stand in for the reply's notice below.
    const opened = await conn.call<RemoteChat>("chat.read", { botId: MAIN });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    await until(() => notices.some((bots) => bots?.includes(MAIN)), { timeout: 10_000, what: "the first read's subscription notice" });
    await until(() => Date.now() - lastNoticeAt >= 1_000, { timeout: 15_000, what: "no notice for a second" });

    // Send, then the reply arrives: only a notice naming MAIN after the send leads to a read, until one shows it done.
    const fromSend = notices.length;
    const sent = await conn.call<ActionReceipt>("chat.send", { botId: MAIN, text: "/say hello from the phone", key: "e2e-send-0001" });
    expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true, result: { state: "done" } });
    const replyId = sent.ok ? sent.result.messageId : undefined;
    expect(replyId).toBeTruthy();
    const chat = await readOnNotices(notices, fromSend, MAIN, async () => {
      const read = await conn.call<RemoteChat>("chat.read", { botId: MAIN });
      return read.ok && read.result.lines.some((l) => l.id === replyId && l.text.includes("hello from the phone") && l.state === "done") ? read.result : null;
    }, "the reply");
    expect(chat.lines.filter((l) => l.role === "user" && l.text === "/say hello from the phone")).toHaveLength(1);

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

    // The agent's hello names device `remote-v1` (that it is not taken for the window: the next test).
    expect(JSON.parse(wire.first.raw!)).toMatchObject({ t: "hello", deviceId: "remote-v1" });
    expect(daemon.log).not.toMatch(/cannot send/);
    // The device asks for what the remote channel does not carry: refused at the gateway, nothing reaches botlingd.
    const cmdsBefore = wire.outbound.filter((type) => type === "cmd").length;
    for (const op of ["admin", "content.find", "content.open", "shell.done", "shell.attach", "cmd", "req", "turn.start", "component.approve", "settings.set", "files.add", "plugins.install"]) {
      expect(await conn.call(op, { botId: MAIN, req: "r1", ok: true, op: "pair", args: {} }), op).toMatchObject({ ok: false, error: { code: "forbidden" } });
    }
    // Nor through a read or an action: another op, command or shell answer riding along in their arguments is refused
    // before anything goes to botlingd (every op's arguments are a strict shape).
    const smuggled: Array<[string, Record<string, unknown>]> = [
      ["chat.read", { botId: MAIN, op: "admin" }],
      ["chat.read", { botId: MAIN, cmd: { type: "turn.stop", botId: MAIN } }],
      ["bots.list", { t: "req", cmd: { type: "settings.set" } }],
      ["receipt", { key: "e2e-send-0001", op: "shell.done", req: "r1", ok: true }],
      ["render.get", { botId: MAIN, id: "a".repeat(64), messageId: question.id }],
      ["render.get", { botId: MAIN, id: "a".repeat(64), file: "/etc/hosts" }],
      ["chat.send", { botId: MAIN, text: "x", key: "e2e-smuggle-1", type: "turn.stop" }],
      ["chat.choose", { botId: MAIN, messageId: question.id, index: 0, key: "e2e-smuggle-2", cmd: { type: "component.approve" } }],
      ["chat.answer", { botId: MAIN, messageId: question.id, picks: [0], key: "e2e-smuggle-3", via: "desktop" }],
    ];
    for (const [op, args] of smuggled) expect(await conn.call(op, args), `${op} ${JSON.stringify(args)}`).toMatchObject({ ok: false, error: { code: "bad_request" } });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // No command went out for any of them (reads may, for change notices; actions are the only commands).
    expect(wire.outbound.filter((type) => type === "cmd").length).toBe(cmdsBefore);
    expect(wire.inbound.length).toBeGreaterThan(0);
    expect(wire.inbound.filter((type) => type.startsWith("shell.") || type.startsWith("content."))).toEqual([]);
    expect(wire.outbound.filter((type) => !AGENT_SENDS.has(type))).toEqual([]);
    expect(wire.outbound[0]).toBe("hello");
    // A chart the bot drew: its line names it, and the device gets the document botlingd stored, by that line.
    const chartArgs = { requestId: "phone-chart", title: "Phone chart", height: 220, html: "<svg viewBox='0 0 120 60'><text x='4' y='18'>phone-chart-probe</text></svg>" };
    expect(await conn.call<ActionReceipt>("chat.send", { botId: MAIN, text: `/apptool html_render ${JSON.stringify(chartArgs)}`, key: "e2e-send-0004" })).toMatchObject({ ok: true, result: { state: "done" } });
    const charted = await until(async () => {
      const read = await conn.call<RemoteChat>("chat.read", { botId: MAIN });
      return read.ok ? read.result.lines.find((l) => l.role === "bot" && l.renders?.length && l.state === "done") ?? null : null;
    }, { timeout: 60_000, every: 300, what: "the chart's line" });
    expect(charted.renders).toEqual([{ id: expect.stringMatching(/^[a-f0-9]{64}$/), title: "Phone chart", height: 220 }]);
    const chartId = charted.renders![0]!.id;
    const htmlReadsBefore = wire.commands.filter((command) => command === "req:chat.htmlRender").length;
    const chart = await conn.call<RemoteRenderDoc>("render.get", { botId: MAIN, id: chartId });
    expect(chart.ok, JSON.stringify(chart).slice(0, 300)).toBe(true);
    expect(chart.ok && chart.result.html).toContain("phone-chart-probe");
    expect(chart.ok && chart.result.html).toMatch(/^<!doctype html><html><head><meta charset="utf-8">\n<meta name="viewport"[^>]*>\n<meta http-equiv="Content-Security-Policy" content="default-src 'none';/);
    expect(wire.commands.filter((command) => command === "req:chat.htmlRender").length).toBe(htmlReadsBefore + 1);
    expect(await conn.call("render.get", { botId: MAIN, id: "f".repeat(64) })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await conn.call("render.get", { botId: MAIN, id: "../chat.json" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(wire.commands.filter((command) => command === "req:chat.htmlRender").length).toBe(htmlReadsBefore + 1);

    // Older lines: botlingd's own `chat.history` before a line a read gave; a line it does not have is `not_found`.
    const newest = await conn.call<RemoteChat>("chat.read", { botId: MAIN });
    const ids = newest.ok ? newest.result.lines.map((l) => l.id) : [];
    expect(newest.ok && newest.result.from).toBe(ids[0]);
    const older = await conn.call<RemoteOlder>("chat.older", { botId: MAIN, before: ids.at(-1)! });
    expect(older.ok, JSON.stringify(older).slice(0, 300)).toBe(true);
    expect(older.ok && older.result.lines.map((l) => l.id)).toEqual(ids.slice(0, -1));
    expect(older.ok && older.result.more).toBe(false);
    expect(await conn.call("chat.older", { botId: MAIN, before: "no-such-line" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(wire.commands).toContain("req:chat.history");

    // Searching the chats is botlingd's own read-only scan, over the bots the agent names.
    const words = older.ok ? older.result.lines.find((l) => l.role === "user" && l.text.length > 4)! : null;
    const found = await conn.call<RemoteFound>("chat.search", { query: words!.text.slice(0, 40) });
    expect(found.ok && found.result.hits.map((hit) => [hit.botId, hit.id])).toContainEqual([MAIN, words!.id]);

    // A reply's steps, from the same reads: nothing new is asked of botlingd (the command set below).
    const replied = newest.ok ? newest.result.lines.filter((l) => l.role === "bot").at(-1)! : null;
    expect(await conn.call("work.read", { botId: MAIN, messageId: replied!.id })).toMatchObject({ ok: true, result: { botId: MAIN, running: false } });
    expect(await conn.call("work.read", { botId: MAIN, workerId: "no-such-worker" })).toMatchObject({ ok: false, error: { code: "not_found" } });

    // Marking the chat read is botlingd's own `chat.read`: the bot's unread count is 0 afterwards.
    const seen = await conn.call<RemoteChat>("chat.read", { botId: MAIN });
    expect(await conn.call("chat.markRead", { botId: MAIN, through: seen.ok && seen.result.lines.at(-1)!.id })).toEqual({ ok: true, result: { botId: MAIN } });
    expect(wire.commands.filter((command) => command === "req:chat.read")).toHaveLength(1);
    await until(async () => {
      const listed = await conn.call<{ bots: Array<{ id: string; unread: number }> }>("bots.list");
      return listed.ok && listed.result.bots.find((b) => b.id === MAIN)?.unread === 0;
    }, { timeout: 30_000, every: 300, what: "the chat marked read" });

    // Every read and action the agent asked botlingd for, the whole run: only the allowed reads and the actions the device sent.
    expect(wire.commands.filter((command) => !AGENT_COMMANDS.has(command))).toEqual([]);
    expect([...new Set(wire.commands.filter((command) => command.startsWith("cmd:")))].sort()).toEqual(["cmd:chat.choose", "cmd:chat.send"]);

    // Revoke (as the CLI does, from another store): the device ends at once.
    new DeviceStore(stateDir).revoke(pairing.deviceId);
    await until(() => conn.connState === "revoked", { timeout: 10_000, what: "revoked" });
    expect(await conn.call("bots.list")).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(await gateway.call(pairing.deviceId, "render.get", { botId: MAIN, id: chartId })).toMatchObject({ ok: false, error: { code: "revoked" } });
  }, 180_000);

  it("delivers an action in flight when the agent stopped once after a restart, and keeps its decision locked until then", async () => {
    const { daemon, MAIN } = await botlingd();
    const stateDir = join(root, "restart");
    initHost(stateDir, { hostName: "restart-mac", relay: "ws://127.0.0.1:1/ws" });
    const devices = new DeviceStore(stateDir);
    const offer = devices.createOffer({ bots: "*", project: null });
    const device = devices.completePairing(sha256hex(offer.secret), "phone", "p".repeat(43))!;
    // The outbox survives the agent (its storage), the journal is its file; botlingd's answers can be cut off.
    const storage = new MemoryFeStorage();
    // Armed, the dial stops passing botlingd's frames in from the moment a command goes out (the "crash" window).
    const frozen = { armed: false, on: false };
    const dial: Dial = (handlers) => {
      const socket = unixDial({ path: daemon.socket })({ ...handlers, frame: (frame) => { if (!frozen.on) handlers.frame(frame); } });
      return { close: () => socket.close(), send: (frame) => { if (frozen.armed && frame.includes('"t":"cmd"')) frozen.on = true; socket.send(frame); } };
    };
    const agent = async (freezeAtDispatch: boolean) => {
      frozen.armed = freezeAtDispatch;
      frozen.on = false;
      const port = await DaemonLink.open({ storage, dial, token: () => daemon.token, outcomeWaitMs: 1_500 });
      const gateway = new RemoteGateway({ hostId: "HR", hostName: "restart-mac", devices, journal: new Journal(stateDir), daemon: port });
      port.start();
      await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
      return { port, gateway };
    };
    const receiptOf = async (gateway: RemoteGateway, key: string) => {
      const answer = await gateway.call(device.id, "receipt", { key });
      return answer.ok ? answer.result as ActionReceipt : null;
    };
    const readChat = async (gateway: RemoteGateway) => {
      const read = await gateway.call(device.id, "chat.read", { botId: MAIN, limit: 80 });
      return read.ok ? read.result as RemoteChat : null;
    };

    // A message: botlingd takes it, the agent stops before the answer comes in.
    const first = await agent(true);
    expect(await first.gateway.call(device.id, "chat.send", { botId: MAIN, text: "/say once across a restart", key: "restart-send-1" })).toMatchObject({ ok: true, result: { state: "pending" } });
    expect(frozen.on).toBe(true);
    await first.port.close();
    const second = await agent(false);
    closers.push(() => second.port.close());
    await until(async () => (await receiptOf(second.gateway, "restart-send-1"))?.state === "done" || null, { timeout: 30_000, every: 200, what: "the send's receipt" });
    expect(await second.gateway.call(device.id, "chat.send", { botId: MAIN, text: "/say once across a restart", key: "restart-send-1" })).toMatchObject({ ok: true, result: { state: "done" } });
    const said = await until(async () => {
      const chat = await readChat(second.gateway);
      return chat && chat.lines.some((l) => l.role === "bot" && l.text.includes("once across a restart") && l.state === "done") ? chat : null;
    }, { timeout: 60_000, every: 300, what: "the reply" });
    expect(said.lines.filter((l) => l.role === "user" && l.text === "/say once across a restart")).toHaveLength(1);

    // A decision: taken by botlingd, agent stopped; after the restart it stays locked until its outcome comes.
    expect(await second.gateway.call(device.id, "chat.send", { botId: MAIN, text: "/choices", key: "restart-send-2" })).toMatchObject({ ok: true, result: { state: "done" } });
    const question = await until(async () => (await readChat(second.gateway))?.lines.find((l) => l.answerable && l.choices?.length) ?? null, { timeout: 60_000, every: 300, what: "the choice" });
    await second.port.close();
    const third = await agent(true);
    expect(await third.gateway.call(device.id, "chat.choose", { botId: MAIN, messageId: question.id, index: 0, key: "restart-pick-1" })).toMatchObject({ ok: true, result: { state: "pending" } });
    expect(frozen.on).toBe(true);
    await third.port.close();
    const fourth = await agent(false);
    closers.push(() => fourth.port.close());
    const other = await fourth.gateway.call(device.id, "chat.choose", { botId: MAIN, messageId: question.id, index: 1, key: "restart-pick-2" });
    expect(other).toMatchObject({ ok: false, error: { code: "already_answered" } });
    await until(async () => (await receiptOf(fourth.gateway, "restart-pick-1"))?.state === "done" || null, { timeout: 30_000, every: 200, what: "the pick's receipt" });
    const picked = await until(async () => (await readChat(fourth.gateway))?.lines.find((l) => l.id === question.id && l.chosen === 0) ?? null, { timeout: 30_000, every: 300, what: "the pick shown" });
    expect(picked.answerable).toBe(false);
  }, 180_000);
  it("answers a real tool approval from a device; an answer botlingd never got is not sent later; the computer's answer first wins", async () => {
    const { daemon, MAIN } = await botlingd();
    const stateDir = join(root, "approval");
    initHost(stateDir, { hostName: "approval-mac", relay: "ws://127.0.0.1:1/ws" });
    const devices = new DeviceStore(stateDir);
    const offer = devices.createOffer({ bots: "*", project: null });
    const device = devices.completePairing(sha256hex(offer.secret), "phone", "p".repeat(43))!;
    const storage = new MemoryFeStorage();
    // `drop`: the agent's commands never reach botlingd (it is down, as far as they know). `keep`: they are held here.
    const net: { dials: number; drop: boolean; keep: boolean; held: string | null; send: ((frame: string | Uint8Array) => void) | null; sent: string[] } = { dials: 0, drop: false, keep: false, held: null, send: null, sent: [] };
    const dial: Dial = (handlers) => {
      net.dials += 1;
      const socket = unixDial({ path: daemon.socket })(handlers);
      return {
        close: () => socket.close(),
        send: (frame) => {
          const command = commandOfFrame(frame);
          if (command?.startsWith("cmd:")) {
            if (net.drop) return;
            if (net.keep) { net.held = text(frame); net.send = (late) => socket.send(late as string); return; }
            net.sent.push(command);
          }
          socket.send(frame);
        },
      };
    };
    const agent = async (outcomeWaitMs: number) => {
      const port = await DaemonLink.open({ storage, dial, token: () => daemon.token, outcomeWaitMs });
      const gateway = new RemoteGateway({ hostId: "HA", hostName: "approval-mac", devices, journal: new Journal(stateDir), daemon: port });
      port.start();
      closers.push(() => port.close());
      await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
      return { port, gateway };
    };
    const chatOf = async (gateway: RemoteGateway) => {
      const answer = await gateway.call(device.id, "chat.read", { botId: MAIN, limit: 80 });
      return answer.ok ? answer.result as RemoteChat : null;
    };
    /** Asks the bot to run `command` and waits for the approval card it raises. */
    const ask = async (gateway: RemoteGateway, command: string, key: string) => {
      expect(await gateway.call(device.id, "chat.send", { botId: MAIN, text: `/tool ${command}`, key })).toMatchObject({ ok: true, result: { state: "done" } });
      return until(async () => (await chatOf(gateway))?.lines.find((l) => l.answerable && l.approval?.command.includes(command)) ?? null, { timeout: 60_000, every: 300, what: `the approval of ${command}` });
    };
    const allow = (gateway: RemoteGateway, view: RemoteLine, key: string) => {
      const index = view.approval!.buttons.findIndex((button) => button.action === "allowOnce");
      return gateway.call(device.id, "approval.answer", { botId: MAIN, messageId: view.id, index, action: "allowOnce", hash: view.approval!.hash, key });
    };
    const said = (gateway: RemoteGateway, words: string) => until(async () => (await chatOf(gateway))?.lines.find((l) => l.role === "bot" && l.text.includes(words) && l.state === "done") ?? null,
      { timeout: 60_000, every: 300, what: words });

    const first = await agent(30_000);
    const allowed = await ask(first.gateway, "echo phone-allowed", "approval-send-1");
    expect(await allow(first.gateway, allowed, "approval-yes-01")).toMatchObject({ ok: true, result: { state: "done" } });
    await said(first.gateway, "Allowed: ran echo phone-allowed");

    // botlingd never gets it: given up after its short life, and not sent once commands go through again.
    const lost = await ask(first.gateway, "echo phone-lost", "approval-send-2");
    // Not allowed any more at the moment it would go into the outbox: it never does.
    const before = net.sent.length;
    let kept = false;
    expect(await first.port.act({ op: "chat.choose", botId: MAIN, messageId: lost.id, index: 0 }, () => { kept = true; }, { lifeMs: 5_000, allowed: () => false }))
      .toMatchObject({ state: "failed", error: { code: "revoked" } });
    expect([kept, net.sent.length]).toEqual([false, before]);
    net.drop = true;
    expect(await allow(first.gateway, lost, "approval-yes-02")).toMatchObject({ ok: true, result: { state: "failed", error: { code: "unavailable" } } });
    await first.port.close();
    net.drop = false;
    net.sent.length = 0;
    const second = await agent(500);
    // Stopped while an answer still waits (inside its life): the restarted agent gives it up before connecting.
    net.drop = true;
    expect(await allow(second.gateway, lost, "approval-yes-03")).toMatchObject({ ok: true, result: { state: "pending" } });
    await second.port.close();
    net.drop = false;
    // Nothing is dialled before the giving up is stored: held back here, the restarted agent must not have connected.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let writing = false;
    storage.gate = () => { writing = true; return held; };
    const dials = net.dials;
    const restarting = agent(30_000);
    await until(() => writing, { timeout: 10_000, what: "the giving up being stored" });
    expect(net.dials).toBe(dials);
    storage.gate = null;
    release();
    const third = await restarting;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(net.sent).toEqual([]);
    expect((await chatOf(third.gateway))!.lines.find((l) => l.id === lost.id)).toMatchObject({ answerable: true });

    // The computer answers while the device's answer is on its way: the first one wins.
    net.keep = true;
    const late = allow(third.gateway, lost, "approval-yes-04");
    await until(() => net.held, { timeout: 10_000, what: "the device's command" });
    const frame = JSON.parse(net.held!) as { slot: object; floor: number; cmd: { index: number } };
    const mac = new ScriptClient("desktop");
    await mac.connect(daemon.socket, daemon.token);
    closers.push(() => mac.close());
    const deny = lost.approval!.buttons.findIndex((button) => button.action === "deny");
    mac.send({ ...frame, slot: { ...frame.slot, origin: mac.deviceId, originEpoch: mac.originEpoch, n: 1 }, floor: 1, cmd: { ...frame.cmd, index: deny } } as never);
    await said(third.gateway, "Denied: ");
    net.keep = false;
    net.send!(net.held!);
    expect(await late).toMatchObject({ ok: true, result: { state: "failed", error: { code: "already_answered" } } });
  }, 180_000);

  it("on restart releases an item the journal has done but whose first release never happened: before connecting, and nothing is sent again", async () => {
    const { daemon, MAIN } = await botlingd();
    const stateDir = join(root, "late-release");
    initHost(stateDir, { hostName: "late-release-mac", relay: "ws://127.0.0.1:1/ws" });
    const devices = new DeviceStore(stateDir);
    const offer = devices.createOffer({ bots: "*", project: null });
    const device = devices.completePairing(sha256hex(offer.secret), "phone", "r".repeat(43))!;
    const storage = new MemoryFeStorage();
    // Counts dials and commands; armed, drops botlingd's stream frames (the outcome still comes in), so the delivered
    // item stays in the outbox: its entry never shows in the followed stream.
    const wire = { dials: 0, cmds: 0, dropStreams: false };
    const dial: Dial = (handlers) => {
      wire.dials++;
      const socket = unixDial({ path: daemon.socket })({ ...handlers, frame: (frame) => {
        if (wire.dropStreams && ["batch", "snap", "live", "reset"].includes(typeOf(frame))) return;
        handlers.frame(frame);
      } });
      return { close: () => socket.close(), send: (frame) => { if (typeOf(frame) === "cmd") wire.cmds++; socket.send(frame); } };
    };
    const text = "/say released once after a restart";

    // First agent: follows the chat, sends; the journal has it done, but its release is held back (the agent stops first).
    const first = await DaemonLink.open({ storage, dial, token: () => daemon.token, outcomeWaitMs: 30_000 });
    const held: string[] = [];
    first.release = (slot: string) => { held.push(slot); };
    const gatewayA = new RemoteGateway({ hostId: "HL", hostName: "late-release-mac", devices, journal: new Journal(stateDir), daemon: first });
    first.start();
    await until(() => first.state() === "live", { timeout: 30_000, what: "daemon link live" });
    expect(await gatewayA.call(device.id, "chat.read", { botId: MAIN })).toMatchObject({ ok: true });
    wire.dropStreams = true;
    expect(await gatewayA.call(device.id, "chat.send", { botId: MAIN, text, key: "late-release-1" })).toMatchObject({ ok: true, result: { state: "done" } });
    expect(held.length).toBeGreaterThan(0);
    const slot = held[0]!;
    expect(first.holds(slot)).toBe(true);
    await first.close();
    wire.dropStreams = false;

    // Second agent on the same storage: before it connects, the kept item is released and the receipt is done.
    const dialsBefore = wire.dials;
    const cmdsBefore = wire.cmds;
    const second = await DaemonLink.open({ storage, dial, token: () => daemon.token, outcomeWaitMs: 30_000 });
    closers.push(() => second.close());
    expect(second.restored().find((record) => record.slot === slot)?.outcome).toBeTruthy();
    const gatewayB = new RemoteGateway({ hostId: "HL", hostName: "late-release-mac", devices, journal: new Journal(stateDir), daemon: second });
    await until(() => !second.holds(slot), { timeout: 10_000, what: "the kept item released" });
    expect(await gatewayB.call(device.id, "receipt", { key: "late-release-1" })).toMatchObject({ ok: true, result: { state: "done" } });
    expect(wire.dials).toBe(dialsBefore);

    // Connected: the same key again is the same receipt, no command goes out, and the chat has the message once.
    second.start();
    await until(() => second.state() === "live", { timeout: 30_000, what: "daemon link live again" });
    expect(await gatewayB.call(device.id, "chat.send", { botId: MAIN, text, key: "late-release-1" })).toMatchObject({ ok: true, result: { state: "done" } });
    const chat = await until(async () => {
      const read = await gatewayB.call(device.id, "chat.read", { botId: MAIN, limit: 80 });
      const result = read.ok ? read.result as RemoteChat : null;
      return result && result.lines.some((l) => l.role === "bot" && l.text.includes("released once after a restart") && l.state === "done") ? result : null;
    }, { timeout: 60_000, every: 300, what: "the reply" });
    expect(chat.lines.filter((l) => l.role === "user" && l.text === text)).toHaveLength(1);
    expect(wire.cmds).toBe(cmdsBefore);
    expect(second.holds(slot)).toBe(false);
  }, 120_000);

  it("follows the bot a device sends to without reading it first: the reply's change notice comes from an agent that followed nothing", async () => {
    const { daemon, MAIN } = await botlingd();
    const stateDir = join(root, "send-follow");
    initHost(stateDir, { hostName: "send-mac", relay: "ws://127.0.0.1:1/ws" });
    const devices = new DeviceStore(stateDir);
    const offer = devices.createOffer({ bots: "*", project: null });
    const device = devices.completePairing(sha256hex(offer.secret), "phone", "f".repeat(43))!;
    // A fresh agent (its own botlingd session): no bot stream followed.
    const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: unixDial({ path: daemon.socket }), token: () => daemon.token, outcomeWaitMs: 30_000 });
    closers.push(() => port.close());
    const gateway = new RemoteGateway({ hostId: "HF", hostName: "send-mac", devices, journal: new Journal(stateDir), daemon: port });
    const notices: Array<string[] | null> = [];
    gateway.onChange((_rev, bots) => notices.push(bots));
    port.start();
    await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
    // The bot list only (it follows no stream), then a message: no read of the chat before the send.
    expect(await gateway.call(device.id, "bots.list", {})).toMatchObject({ ok: true });
    const fromSend = notices.length;
    const text = "/say sent before any read";
    const sent = await gateway.call(device.id, "chat.send", { botId: MAIN, text, key: "e2e-follow-0001" });
    expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true, result: { state: "done" } });
    const replyId = sent.ok ? (sent.result as ActionReceipt).messageId : undefined;
    expect(replyId).toBeTruthy();
    const chat = await readOnNotices(notices, fromSend, MAIN, async () => {
      const read = await gateway.call(device.id, "chat.read", { botId: MAIN, limit: 80 });
      const result = read.ok ? read.result as RemoteChat : null;
      return result && result.lines.some((l) => l.id === replyId && l.text.includes("sent before any read") && l.state === "done") ? result : null;
    }, "the reply to a send with no read before it");
    expect(chat.lines.filter((l) => l.role === "user" && l.text === text)).toHaveLength(1);
  }, 120_000);

  it("sends the watched chat's running reply as it is written, and reads again only what changed", async () => {
    const { daemon, MAIN } = await botlingd();
    const stateDir = join(root, "watch");
    const made = initHost(stateDir, { hostName: "watch-mac", relay: "ws://127.0.0.1:1/ws" });
    const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.roomKey)] });
    closers.push(() => relay.close());
    const url = `ws://127.0.0.1:${relay.port}/ws`;
    const config = { ...made, relay: url };
    const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: unixDial({ path: daemon.socket }), token: () => daemon.token, outcomeWaitMs: 30_000 });
    closers.push(() => port.close());
    const devices = new DeviceStore(stateDir);
    const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(stateDir), daemon: port });
    port.start();
    await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
    const host = new HostLink({ config, devices, gateway });
    closers.push(() => host.stop());
    host.start();
    await host.whenReady();
    const { secret } = devices.createOffer({ bots: "*", project: null });
    host.syncAllow();
    await until(() => relay.relay.allows(roomOfKey(config.roomKey), secret), { what: "the pairing code in the relay's allow list" });
    const pairing = await pair(url, { v: 1, relayRoom: roomOfKey(config.roomKey), hostId: config.hostId, hostName: config.hostName, secret }, "phone");
    const live: Array<{ messageId: string; at: number; text: string }> = [];
    const conn = new HostConnection(pairing, { url, onLive: (frame) => live.push(frame) });
    closers.push(() => conn.stop());
    conn.start();
    await until(() => conn.connState === "live", { timeout: 10_000, what: "device live" });
    expect(conn.features).toBe(2);

    const first = await conn.call<RemoteChat>("chat.read", { botId: MAIN, have: [] });
    expect(first.ok, JSON.stringify(first)).toBe(true);
    conn.watch(MAIN);
    expect(await conn.call("chat.send", { botId: MAIN, text: "/slow go", key: "e2e-watch-0001" })).toMatchObject({ ok: true });
    await until(() => live.length >= 3, { timeout: 60_000, what: "three live frames" });
    // Each frame continues the line it names from `at`.
    let text = "";
    for (const frame of live.filter((item) => item.messageId === live[0]!.messageId)) {
      expect(frame.at).toBeLessThanOrEqual(text.length);
      text = text.slice(0, frame.at) + frame.text;
    }
    expect(text).toContain("word");

    // Stop by the turn the page was told: an earlier turn's id stops nothing, the running one's stops it.
    const busy = await conn.call<RemoteChat>("chat.read", { botId: MAIN, limit: 1 });
    const turnId = busy.ok ? busy.result.running!.turnId : "";
    expect(await conn.call("turn.stop", { botId: MAIN, turnId: "turn-gone", key: "e2e-stop-0001" })).toMatchObject({ ok: false, error: { code: "finished" } });
    expect(await conn.call("turn.stop", { botId: MAIN, turnId, key: "e2e-stop-0002" })).toMatchObject({ ok: true });
    await until(async () => { const read = await conn.call<RemoteChat>("chat.read", { botId: MAIN, limit: 1 }); return read.ok && read.result.running?.turnId !== turnId; }, { timeout: 30_000, every: 200, what: "the stopped turn over" });

    // A line the page holds comes back as its hash alone; without `have` (the old page) nothing changes shape.
    type Sent = { h?: string; same?: true; id?: string; state?: string | null };
    const full = await conn.call<{ lines: Sent[] }>("chat.read", { botId: MAIN, have: [] });
    const held = full.ok ? full.result.lines.filter((l) => l.state !== "streaming").map((l) => l.h!) : [];
    expect(held.length).toBeGreaterThan(0);
    const again = await conn.call<{ lines: Sent[] }>("chat.read", { botId: MAIN, have: held });
    expect(again.ok && again.result.lines.filter((l) => l.same).map((l) => l.h)).toEqual(held);
    expect(again.ok && again.result.lines.filter((l) => l.same).every((l) => l.id === undefined)).toBe(true);
    const old = await conn.call<{ lines: Sent[] }>("chat.read", { botId: MAIN });
    expect(old.ok && old.result.lines.every((l) => l.h === undefined && l.same === undefined && typeof l.id === "string")).toBe(true);

    expect(await conn.call("chat.send", { botId: MAIN, text: "stop", key: "e2e-watch-0002" })).toMatchObject({ ok: true });
    await until(async () => { const read = await conn.call<RemoteChat>("chat.read", { botId: MAIN, limit: 1 }); return read.ok && !read.result.running; }, { timeout: 60_000, every: 200, what: "the slow turn over" });
  }, 120_000);

  it("chooses who a bot's messages go to, as the computer's pick does", async () => {
    const { daemon, MAIN } = await botlingd();
    const observer = new ScriptClient("computer");
    closers.push(() => observer.close());
    await observer.connect(daemon.socket, daemon.token);
    await observer.sub(observer.srv);
    await until(() => observer.logIdOf(observer.srv), { what: "the srv stream" });
    observer.cmd({ origin: "computer", originEpoch: observer.originEpoch, target: observer.srv, n: 1 }, { type: "bots.create", name: "Duo", job: "Two heads" }, observer.logIdOf(observer.srv)!);
    const made = await observer.wait((m): m is MessageOf<"cmd.result"> => m.t === "cmd.result" && m.slot.origin === "computer", "bots.create");
    const botId = (made.outcome as { result: { botId: string } }).result.botId;
    expect(botId).not.toBe(MAIN);
    const stream = `bot:${botId}` as const;
    observer.cmd({ origin: "computer", originEpoch: observer.originEpoch, target: stream, n: 1 }, { type: "heads.set", botId, engines: ["claude", "codex"] }, observer.logIdOf(observer.srv)!);
    const set = await observer.wait((m): m is MessageOf<"cmd.result"> => m.t === "cmd.result" && m.slot.target === stream, "heads.set");
    expect(set.outcome, JSON.stringify(set.outcome)).toMatchObject({ kind: "applied" });
    const read = async (command: Record<string, unknown>) => ((await observer.req(command)) as { result: unknown }).result;

    const stateDir = join(root, "engines");
    initHost(stateDir, { hostName: "engine-mac", relay: "ws://127.0.0.1:1/ws" });
    const devices = new DeviceStore(stateDir);
    const device = devices.completePairing(sha256hex(devices.createOffer({ bots: "*", project: null }).secret), "phone", "q".repeat(43))!;
    const wire = recordingDial(daemon.socket);
    const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: wire.dial, token: () => daemon.token, outcomeWaitMs: 30_000, prefsLifeMs: 30_000 });
    closers.push(() => port.close());
    const gateway = new RemoteGateway({ hostId: "HE", hostName: "engine-mac", devices, journal: new Journal(stateDir), daemon: port });
    port.start();
    await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
    const call = (op: string, args: unknown) => gateway.call(device.id, op, args);
    const answer = async () => (await call("chat.read", { botId }) as { result: RemoteChat }).result.answer;

    expect(await answer()).toEqual({ engines: ["claude", "codex"], to: "claude" });
    expect(await call("bot.answer", { botId, engine: "codex", was: "claude" })).toMatchObject({ ok: true });
    expect(await read({ type: "bot.settings", botId })).toMatchObject({ primaryEffective: "codex" });
    // The computer's open window learns of it from the bot's stream; the phone reads it at once.
    expect((await read({ type: "chat.open", botId }) as { heads: { answerWith: string } }).heads.answerWith).toBe("codex");
    expect(await answer()).toEqual({ engines: ["claude", "codex"], to: "codex" });

    // A message written for Claude goes there though the bot's pick is Codex now.
    expect(await call("chat.send", { botId, text: "/say probe-for-claude", key: "e2e-engine-0001", to: "claude" })).toMatchObject({ ok: true, result: { state: "done" } });
    await until(() => engineRead("probe-for-claude"), { timeout: 60_000, every: 300, what: "Claude reading it" });
    expect(await read({ type: "bot.settings", botId })).toMatchObject({ primaryEffective: "codex" });
    expect(wire.commands.filter((command) => !AGENT_COMMANDS.has(command))).toEqual([]);
  }, 120_000);

  it("reads and changes one bot's settings: pin, Idle and effort, as this botlingd then holds them", async () => {
    const { daemon, MAIN } = await botlingd();
    const observer = new ScriptClient("observer");
    closers.push(() => observer.close());
    await observer.connect(daemon.socket, daemon.token);
    await observer.sub(observer.srv);
    await until(() => observer.logIdOf(observer.srv), { what: "the srv stream" });
    observer.cmd({ origin: "observer", originEpoch: observer.originEpoch, target: observer.srv, n: 1 }, { type: "bots.create", name: "Scout", job: "Look around" }, observer.logIdOf(observer.srv)!);
    const made = await observer.wait((m): m is MessageOf<"cmd.result"> => m.t === "cmd.result" && m.slot.origin === "observer", "bots.create");
    expect(made.outcome.kind).toBe("applied");
    const botId = (made.outcome as { result: { botId: string } }).result.botId;
    const read = async (command: Record<string, unknown>) => ((await observer.req(command)) as { result: unknown }).result;

    const stateDir = join(root, "prefs");
    initHost(stateDir, { hostName: "prefs-mac", relay: "ws://127.0.0.1:1/ws" });
    const devices = new DeviceStore(stateDir);
    const device = devices.completePairing(sha256hex(devices.createOffer({ bots: "*", project: null }).secret), "phone", "p".repeat(43))!;
    const wire = recordingDial(daemon.socket);
    const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: wire.dial, token: () => daemon.token, outcomeWaitMs: 30_000, prefsLifeMs: 30_000 });
    closers.push(() => port.close());
    const gateway = new RemoteGateway({ hostId: "HP", hostName: "prefs-mac", devices, journal: new Journal(stateDir), daemon: port });
    port.start();
    await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
    const call = (op: string, args: unknown) => gateway.call(device.id, op, args);
    const shown = async () => (await call("bot.settings", { botId }) as { result: RemoteBotSettings }).result;

    const before = await shown();
    expect(before.list, JSON.stringify(before)).toEqual({ pinned: false, idle: false });
    const engine = before.engines[0]!;
    expect(await call("bot.pin", { botId, value: true, was: false })).toMatchObject({ ok: true });
    expect(await call("bot.idle", { botId, value: true, was: false })).toMatchObject({ ok: true });
    const settings = await read({ type: "settings.get" }) as { pinnedBots: string[]; idleBots: string[] };
    expect([settings.pinnedBots, settings.idleBots].map((ids) => ids.map((id) => id.toLowerCase()))).toEqual([[botId.toLowerCase()], [botId.toLowerCase()]]);

    const level = engine.effort.levels[0]!;
    expect(await call("bot.configure", { botId, engine: engine.engine, field: "effort", value: level, was: engine.effort.value })).toMatchObject({ ok: true });
    const view = await read({ type: "bot.settings", botId }) as { efforts: Record<string, string | null> };
    expect(view.efforts[engine.engine]).toBe(level);
    expect((await shown()).engines[0]!.effort.value).toBe(level);
    expect(await call("bot.configure", { botId, engine: engine.engine, field: "effort", value: null, was: "xhigh" })).toMatchObject({ ok: false, error: { code: "changed" } });
    expect((await shown()).list).toEqual({ pinned: true, idle: true });
    expect(settings.pinnedBots.map((id) => id.toLowerCase())).not.toContain(MAIN.toLowerCase());

    // Visual replies: the phone's change lands in botlingd, comes back in the phone's list and goes with the next turn;
    // one made on the computer comes to the phone's list.
    const turn = async (probe: string, key: string) => {
      expect(await call("chat.send", { botId, text: `/say ${probe}`, key })).toMatchObject({ ok: true });
      await until(async () => {
        const chat = await call("chat.read", { botId }) as { result: RemoteChat };
        return chat.result.lines.some((line) => line.role === "bot" && line.text === probe && line.state === "done");
      }, { timeout: 60_000, every: 300, what: `the reply to ${probe}` });
      return engineRead(probe)!;
    };
    const graphic = async () => ((await call("bots.list", {})) as { result: RemoteBotList }).result.bots.find((bot) => bot.id === botId)!.graphic;
    expect(await graphic()).toEqual({ on: false });
    expect(await turn("probe-while-off", "e2e-graphic-off")).not.toContain("turned on visual replies");
    expect(await call("bot.graphic", { botId, field: "graphicMode", value: true, was: false })).toMatchObject({ ok: true });
    expect(await call("bot.graphic", { botId, field: "polishedMode", value: true, was: false })).toMatchObject({ ok: true });
    expect(await read({ type: "bot.settings", botId })).toMatchObject({ graphicMode: true, polishedMode: true });
    expect(await graphic()).toEqual({ on: true, polished: true });
    expect(await turn("probe-while-on", "e2e-graphic-on1")).toMatch(/turned on visual replies[\s\S]*turned on polished pictures/);

    // On the computer: the command's `inc` is the server's incarnation (the srv: stream's logId), not the bot stream's;
    // with another one botlingd answers `cmd.retry` and there is no result.
    const notices: Array<string[] | null> = [];
    port.onChange((bots) => notices.push(bots));
    const stream = `bot:${botId}` as const;
    observer.cmd({ origin: "observer", originEpoch: observer.originEpoch, target: stream, n: 1 }, { type: "bot.configure", botId, slidesMode: true }, observer.logIdOf(observer.srv)!);
    const switched = await observer.wait((m): m is MessageOf<"cmd.result"> => m.t === "cmd.result" && m.slot.target === stream, "the computer's switch");
    expect(switched.outcome, JSON.stringify(switched.outcome)).toMatchObject({ kind: "applied" });
    await until(() => notices.some((bots) => bots === null || bots.includes(botId)), { timeout: 60_000, what: "a change notice after the computer's switch" });
    expect(await graphic()).toEqual({ on: true, polished: true, slides: true });
    expect(wire.commands.filter((command) => !AGENT_COMMANDS.has(command))).toEqual([]);
  }, 120_000);

  it("reads a chat ahead without subscribing to its stream; a read of the chat does", async () => {
    const { daemon, MAIN } = await botlingd();
    const subs: string[] = [];
    const dial: Dial = (handlers) => {
      const socket = unixDial({ path: daemon.socket })(handlers);
      return {
        close: () => socket.close(),
        send: (frame) => {
          if (typeOf(frame) === "sub" && text(frame).includes(`bot:${MAIN}`)) subs.push(text(frame));
          socket.send(frame);
        },
      };
    };
    const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial, token: () => daemon.token, outcomeWaitMs: 30_000 });
    closers.push(() => port.close());
    port.start();
    await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
    await port.peek(MAIN);
    expect(subs).toEqual([]);
    // A follow's subscription goes out as the call is made: the one for the read is there when it answers.
    await port.chat(MAIN);
    expect(subs).toHaveLength(1);
  }, 120_000);

  // Last in the file: the worker it starts keeps working (it waits for words that never come) until botlingd stops.
  it("reads a running worker's last step with subagent.view only, one of the agent's allowed reads", async () => {
    const { daemon, MAIN } = await botlingd();
    const stateDir = join(root, "worker-step");
    initHost(stateDir, { hostName: "worker-mac", relay: "ws://127.0.0.1:1/ws" });
    const devices = new DeviceStore(stateDir);
    const offer = devices.createOffer({ bots: "*", project: null });
    const device = devices.completePairing(sha256hex(offer.secret), "phone", "w".repeat(43))!;
    const wire = recordingDial(daemon.socket);
    const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: wire.dial, token: () => daemon.token, outcomeWaitMs: 30_000 });
    closers.push(() => port.close());
    const gateway = new RemoteGateway({ hostId: "HW", hostName: "worker-mac", devices, journal: new Journal(stateDir), daemon: port });
    port.start();
    await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
    const sent = await gateway.call(device.id, "chat.send", { botId: MAIN, text: "/worker /notify:report remote step check", key: "e2e-worker-0001" });
    expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true, result: { state: "done" } });
    const worker = await until(async () => {
      const list = await gateway.call(device.id, "bots.list", {});
      const bots = list.ok ? (list.result as { bots: RemoteBot[] }).bots : [];
      return bots.find((bot) => bot.id === MAIN)?.workers.find((row) => row.status === "running") ?? null;
    }, { timeout: 60_000, every: 300, what: "a running worker in the bot list" });
    // The list asked botlingd for that worker's last step, and botlingd answers the agent's read of it.
    expect(wire.commands).toContain("req:subagent.view");
    await expect(port.lastStep(MAIN, worker.id)).resolves.not.toBeUndefined();
    // The open chat asks for that worker's progress, and botlingd answers that read too.
    expect(await gateway.call(device.id, "chat.read", { botId: MAIN })).toMatchObject({ ok: true });
    expect(wire.commands).toContain("req:waits.view");
    await expect(port.waitRows(MAIN)).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ id: worker.id, kind: "worker" })]));
    expect(wire.commands.filter((command) => !AGENT_COMMANDS.has(command))).toEqual([]);
  }, 120_000);

  it("stays up when botlingd goes away under a change notice, and tells the device to read again once it is back", async () => {
    const { daemon, MAIN } = await botlingd();
    const stateDir = join(root, "away");
    const made = initHost(stateDir, { hostName: "away-mac", relay: "ws://127.0.0.1:1/ws" });
    const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.roomKey)] });
    closers.push(() => relay.close());
    const url = `ws://127.0.0.1:${relay.port}/ws`;
    const config = { ...made, relay: url };
    // The agent's own socket to botlingd: `deaf` loses the answers to its reads, `down` refuses new connections.
    const net = { deaf: false, down: false, asked: 0, cut: () => {} };
    const dial: Dial = (handlers) => {
      const socket = unixDial({ path: net.down ? join(stateDir, "no.sock") : daemon.socket })({ ...handlers, frame: (frame) => {
        if (!(net.deaf && typeOf(frame) === "res")) handlers.frame(frame);
      } });
      net.cut = () => socket.close();
      return { close: () => socket.close(), send: (frame) => { if (commandOfFrame(frame) === "req:chat.snapshot") net.asked++; socket.send(frame); } };
    };
    // Nothing kept: a notice's visibility check reads, which is what has to fail under it here.
    const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial, token: () => daemon.token, outcomeWaitMs: 30_000, keptMs: 0 });
    closers.push(() => port.close());
    const devices = new DeviceStore(stateDir);
    const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(stateDir), daemon: port });
    port.start();
    await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
    const logs: string[] = [];
    const host = new HostLink({ config, devices, gateway, log: (line) => logs.push(line) });
    closers.push(() => host.stop());
    host.start();
    await host.whenReady();
    const { secret } = devices.createOffer({ bots: "*", project: null });
    host.syncAllow();
    await until(() => relay.relay.allows(roomOfKey(config.roomKey), secret), { what: "the pairing code in the relay's allow list" });
    const pairing = await pair(url, { v: 1, relayRoom: roomOfKey(config.roomKey), hostId: config.hostId, hostName: config.hostName, secret }, "phone");
    const changed: Array<string[] | null> = [];
    let lastChangedAt = 0;
    const conn = new HostConnection(pairing, { url, onChanged: (bots) => { changed.push(bots); lastChangedAt = Date.now(); } });
    closers.push(() => conn.stop());
    conn.start();
    await until(() => conn.connState === "live", { timeout: 10_000, what: "device live" });
    expect([conn.prefs, conn.graphic]).toEqual([true, true]);
    expect(await conn.call("chat.read", { botId: MAIN })).toMatchObject({ ok: true });

    // A change in the followed chat: the agent asks botlingd which bots the device sees, and the session ends under it.
    const observer = new ScriptClient("observer");
    closers.push(() => observer.close());
    await observer.connect(daemon.socket, daemon.token);
    await observer.sub(observer.srv);
    await observer.sub(`bot:${MAIN}`);
    await until(() => observer.logIdOf(observer.srv) && observer.logIdOf(`bot:${MAIN}`), { what: "the streams" });
    // The first read's own subscription notice reads too: waited out, so the read below is the message's.
    await until(() => changed.some((bots) => bots?.includes(MAIN)), { timeout: 10_000, what: "the first read's subscription notice" });
    await until(() => Date.now() - lastChangedAt >= 1_000, { timeout: 15_000, what: "no notice for a second" });
    net.deaf = true;
    const asked = net.asked;
    observer.cmd({ origin: "observer", originEpoch: observer.originEpoch, target: `bot:${MAIN}`, n: 1 }, { type: "chat.send", botId: MAIN, text: "/say while the agent asks" }, observer.logIdOf(observer.srv)!);
    // Sent at all: botlingd answers a command under another stream's log id with `cmd.retry` and runs nothing.
    await observer.wait((m): m is MessageOf<"cmd.result"> => m.t === "cmd.result" && m.slot.target === `bot:${MAIN}`, "chat.send");
    await until(() => net.asked > asked, { timeout: 30_000, what: "the agent's read for the notice" });
    net.down = true;
    net.cut();
    await until(() => logs.some((line) => line.includes("change notice failed")), { timeout: 30_000, what: "the failed notice logged" });
    await until(() => changed.includes(null), { timeout: 10_000, what: "the notice of the lost session" });
    // Made while the agent is away: only the reattach can tell the device.
    observer.cmd({ origin: "observer", originEpoch: observer.originEpoch, target: observer.srv, n: 1 }, { type: "bots.create", name: "Missed", job: "Made while away" }, observer.logIdOf(observer.srv)!);
    await observer.wait((m): m is MessageOf<"cmd.result"> => m.t === "cmd.result" && m.slot.target === observer.srv, "bots.create");
    let seen = changed.length;
    net.deaf = false;
    net.down = false;
    // As the page does: it reads when told. A notice from while the agent was away may still arrive and its read fails.
    await until(async () => {
      const fresh = changed.slice(seen);
      seen += fresh.length;
      if (!fresh.includes(null)) return false;
      const list = await conn.call<{ bots: Array<{ name: string }> }>("bots.list", {});
      return list.ok && list.result.bots.some((bot) => bot.name === "Missed");
    }, { timeout: 30_000, what: "a whole-list notice after the reattach, and the list it leads to" });
  }, 120_000);
});
