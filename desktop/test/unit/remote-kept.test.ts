// Kept reads (docs/remote-v1.md): what the agent has read is used again until botlingd says it changed, only new chat
// lines are sent to an agent that holds the rest, and what acts on a bot is still read at that moment.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BotView, MessageView, ResultOf } from "../../src/contract";
import { lineKey, withoutHeld } from "../../src/core/server/held-lines";
import { MemoryFeStorage, type Dial, type SocketHandlers } from "../../src/fe-link";
import { WELCOME_BOTS_ONLY, WELCOME_HELD_LINES } from "../../src/protocol";
import { DaemonLink, type DaemonLinkOptions } from "../../src/remote/daemon-port";
import { DeviceStore, sha256hex } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { Kept } from "../../src/remote/kept";
import { setListed, type PrefsHost } from "../../src/remote/prefs";
import { until } from "../helpers";
import { FakeDaemon, fakeBot, line } from "../remote-fakes";

type Frame = Record<string, unknown> & { t: string };
type Cmd = { type: string; botId?: string; have?: string[] };
const hashOf = (n: number) => n.toString(16).padStart(64, "0");

/** A botlingd that answers the agent's reads from fields a test changes, and sends stream entries when told. */
function server(views: Record<string, unknown> = { [WELCOME_BOTS_ONLY]: 1, [WELCOME_HELD_LINES]: 1 }) {
  const state = {
    bots: [fakeBot("B1", "alpha"), fakeBot("B2", "beta")],
    lines: [line("m1", "one"), line("m2", "two")] as MessageView[],
    reqs: [] as Cmd[],
    /** Changes (`cmd` frames) that reached botlingd; none is answered. */
    cmds: [] as unknown[],
    /** Answer the next `chat.open` with a key nobody holds. */
    badKey: false,
    /** What `bot.settings` adds (the visual switches). */
    settings: {} as Record<string, unknown>,
    /** Lines sent by each `chat.open`, by id. */
    sent: [] as string[][],
  };
  const seqs = new Map<string, number>();
  let current: SocketHandlers | null = null;
  const deliver = (handlers: SocketHandlers, frame: Frame) => queueMicrotask(() => { if (current === handlers) handlers.frame(JSON.stringify(frame)); });
  const answer = (cmd: Cmd): unknown => {
    if (cmd.type === "chat.snapshot") return { bots: state.bots };
    if (cmd.type === "waiting.list") return { items: [], doing: {} };
    if (cmd.type === "bot.settings") return { botId: cmd.botId, engines: ["claude"], ...state.settings };
    if (cmd.type === "settings.get") return { pinnedBots: [], botColors: {} };
    if (cmd.type === "chat.open") {
      const chat = { botId: cmd.botId!, messages: state.lines, running: null, live: [], runs: [], heads: null } as ResultOf<"chat.open">;
      const out = cmd.have ? withoutHeld(chat, cmd.have) : chat;
      state.sent.push(out.messages.map((message) => message.id));
      if (state.badKey && cmd.have?.length) { state.badKey = false; return { ...out, lineKeys: [...out.lineKeys!, "nobody-holds-it"] }; }
      return out;
    }
    return {};
  };
  const dial: Dial = (handlers) => {
    current = handlers;
    queueMicrotask(() => handlers.open());
    return {
      send(text: string) {
        const frame = JSON.parse(text) as Frame;
        if (frame.t === "hello") {
          deliver(handlers, {
            t: "welcome", serverId: "srv1", protocol: { min: 1, max: 1 }, minFeVersion: "3.0.0", rosterDigest: null,
            servers: [{ id: "srv1", name: "Mac", state: "live", since: 1 }], next: {}, views,
          });
        } else if (frame.t === "sub") {
          const stream = String(frame.stream);
          // As botlingd does for a stream the link holds a cursor of: nothing more, when nothing came in between.
          if (!seqs.has(stream)) {
            seqs.set(stream, 1);
            deliver(handlers, { t: "snap", stream, logId: "logAAAAAAAA", seq: 1, hash: hashOf(1), view: {} });
          }
        } else if (frame.t === "cmd") {
          state.cmds.push(frame.cmd);
        } else if (frame.t === "req") {
          const cmd = frame.cmd as Cmd;
          state.reqs.push(cmd);
          deliver(handlers, { t: "res", req: frame.req, ok: true, result: answer(cmd) });
        }
      },
      close() {
        if (current === handlers) { current = null; queueMicrotask(() => handlers.close("closed by the front end")); }
      },
    };
  };
  const push = (stream: string, kind: string, body: Record<string, unknown>) => {
    const before = seqs.get(stream) ?? 1;
    const seq = before + 1;
    seqs.set(stream, seq);
    if (current) deliver(current, {
      t: "batch", stream, logId: "logAAAAAAAA", from: seq, to: seq, prevHash: hashOf(before), more: false,
      entries: [{ stream, logId: "logAAAAAAAA", seq, hlc: { ms: seq, c: 0 }, kind, body, hash: hashOf(seq) }],
    });
  };
  const drop = () => { const handlers = current; current = null; if (handlers) queueMicrotask(() => handlers.close("server dropped")); };
  return { state, dial, push, drop, count: (type: string) => state.reqs.filter((cmd) => cmd.type === type).length };
}

const ports: DaemonLink[] = [];
afterEach(async () => { for (const port of ports.splice(0)) await port.close(); });

async function link(host: ReturnType<typeof server>, extra: Partial<DaemonLinkOptions> = {}) {
  const notices: Array<string[] | null> = [];
  const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: host.dial, token: () => "t".repeat(43), ...extra });
  ports.push(port);
  port.onChange((bots) => notices.push(bots));
  port.start();
  await until(() => port.state() === "live", { what: "live" });
  // The server's own stream answers: from here the list is told of its changes (`told`).
  await until(async () => { await port.listed(); const n = host.count("chat.snapshot"); await port.listed(); return host.count("chat.snapshot") === n; }, { what: "a kept list" });
  // The connection's own notices go out together: past them, so a test sees only what it causes.
  await until(() => notices.length > 0, { what: "the notice of the connection" });
  return { port, notices };
}

/** Waits for the notice that follows what was pushed. */
async function noticed(notices: Array<string[] | null>, from: number, match: (bots: string[] | null) => boolean) {
  await until(() => notices.slice(from).some(match), { what: "a change notice" });
}

describe("kept reads on the daemon link", () => {
  it("reads the list, the waiting list and the settings once while nothing is said, and `bots()` every time", async () => {
    const host = server();
    const { port } = await link(host);
    const lists = host.count("chat.snapshot");
    await port.listed(); await port.listed();
    await port.waiting(); await port.waiting();
    await port.look(); await port.look();
    expect([host.count("chat.snapshot") - lists, host.count("waiting.list"), host.count("settings.get")]).toEqual([0, 1, 1]);
    await port.bots();
    expect(host.count("chat.snapshot") - lists).toBe(1);
  });

  it("puts a bot's new view in the kept list without a read, keeps the others as they were, and names only that bot", async () => {
    const host = server();
    const { port, notices } = await link(host);
    const before = await port.listed();
    const lists = host.count("chat.snapshot");
    const from = notices.length;
    host.push("srv:srv1", "bot.updated", { bot: fakeBot("B2", "beta", { working: true }) });
    await noticed(notices, from, (bots) => !!bots?.includes("B2"));
    const after = await port.listed();
    expect(after.map((bot) => [bot.id, bot.working])).toEqual([["B1", false], ["B2", true]]);
    expect(after[0]).toBe(before[0]);
    expect(host.count("chat.snapshot")).toBe(lists);
    expect(notices.slice(from)).not.toContain(null);
  });

  it.each([
    ["a bot it does not have", "bot.updated", { bot: fakeBot("B3", "gamma") }],
    ["a removal", "bot.removed", { botId: "B2" }],
    ["a view without what the agent reads", "bot.updated", { bot: { id: "B2", name: "beta" } }],
    ["new component templates", "components.updated", { components: {} }],
  ])("reads the list again after %s", async (_what, kind, body) => {
    const host = server();
    const { port, notices } = await link(host);
    const lists = host.count("chat.snapshot");
    const from = notices.length;
    host.state.bots = [fakeBot("B1", "alpha")];
    host.push("srv:srv1", kind, body);
    await noticed(notices, from, () => true);
    expect((await port.listed()).map((bot) => bot.id)).toEqual(["B1"]);
    expect(host.count("chat.snapshot")).toBe(lists + 1);
  });

  it("reads the waiting list and the settings again only for their own news", async () => {
    const host = server();
    const { port, notices } = await link(host);
    await port.waiting(); await port.look();
    let from = notices.length;
    host.push("srv:srv1", "waiting.updated", { waiting: { items: [], doing: {} } });
    await noticed(notices, from, (bots) => bots === null);
    await port.waiting(); await port.look();
    expect([host.count("waiting.list"), host.count("settings.get")]).toEqual([2, 1]);
    from = notices.length;
    host.push("srv:srv1", "settings.updated", { settings: {} });
    await noticed(notices, from, (bots) => bots === null);
    await port.waiting(); await port.look();
    expect([host.count("waiting.list"), host.count("settings.get")]).toEqual([2, 2]);
  });

  it("reads again after a new session, and once a kept answer is old", async () => {
    const host = server();
    const { port } = await link(host);
    let lists = host.count("chat.snapshot");
    host.drop();
    await until(() => port.state() !== "live", { what: "dropped" });
    await until(() => port.state() === "live", { what: "back" });
    await port.listed();
    expect(host.count("chat.snapshot")).toBeGreaterThan(lists);

    const brief = server();
    const second = await link(brief, { keptMs: 40 });
    lists = brief.count("chat.snapshot");
    await until(async () => { await second.port.listed(); return brief.count("chat.snapshot") > lists; }, { what: "the old list read again" });
  });

  it("shows a marked chat read in the kept list", async () => {
    const host = server();
    host.state.bots = [fakeBot("B1", "alpha", { unread: 3 })];
    const { port } = await link(host);
    await port.markRead("B1");
    expect((await port.listed())[0]!.unread).toBe(0);
  });

  it("does not read a followed chat its stream says nothing of, and then takes only the new lines", async () => {
    const host = server();
    const { port, notices } = await link(host);
    port.follow("B1");
    await until(async () => { await port.chat("B1"); const n = host.count("chat.open"); await port.chat("B1"); return host.count("chat.open") === n; }, { what: "a kept chat" });
    const opens = host.count("chat.open");
    expect((await port.chat("B1")).messages.map((m) => m.text)).toEqual(["one", "two"]);
    expect(await port.lastSaid("B1")).toBe("two");
    expect(host.count("chat.open")).toBe(opens);

    const from = notices.length;
    host.state.lines = [line("m1", "one"), line("m2", "two, edited"), line("m3", "three")];
    host.push("bot:B1", "message.added", { botId: "B1", message: line("m3", "three") });
    await noticed(notices, from, (bots) => !!bots?.includes("B1"));
    expect((await port.chat("B1")).messages.map((m) => m.text)).toEqual(["one", "two, edited", "three"]);
    expect(host.state.sent.at(-1)).toEqual(["m2", "m3"]);
  });

  it("reads a followed chat at once for what acts on it, and the whole page when a key stands for no held line", async () => {
    const host = server();
    const { port } = await link(host);
    port.follow("B1");
    await until(async () => { await port.chat("B1"); const n = host.count("chat.open"); await port.chat("B1"); return host.count("chat.open") === n; }, { what: "a kept chat" });
    let opens = host.count("chat.open");
    host.state.lines = [line("m9", "nothing was said of this")];
    expect((await port.lines("B1")).map((m) => m.id)).toEqual(["m9"]);
    expect((await port.chat("B1", true)).messages.map((m) => m.id)).toEqual(["m9"]);
    expect(host.count("chat.open")).toBe(opens + 2);
    opens = host.count("chat.open");
    host.state.badKey = true;
    expect((await port.chat("B1", true)).messages.map((m) => m.id)).toEqual(["m9"]);
    expect(host.count("chat.open")).toBe(opens + 2);
    expect(host.state.reqs.at(-1)!.have).toEqual([]);
  });

  it("sends no more line keys than `chat.open` takes, the newest of them", async () => {
    const host = server();
    // Lines of the fewest bytes: the fake answers in one frame, which real ones of this number would not fit.
    host.state.lines = Array.from({ length: 5_001 }, (_, i) => ({ id: `m${i}` }) as MessageView);
    const { port } = await link(host);
    port.follow("B1");
    await port.chat("B1", true);
    expect((await port.chat("B1", true)).messages).toHaveLength(5_001);
    expect(host.state.reqs.at(-1)!.have).toHaveLength(5_000);
    expect(host.state.sent.at(-1)).toEqual(["m0"]);
  });

  it("reads the settings at that moment when asked for now", async () => {
    const host = server();
    const { port } = await link(host);
    await port.look(); await port.look();
    await port.look(true);
    expect(host.count("settings.get")).toBe(2);
  });

  it("asks an older botlingd for chats the way it knows", async () => {
    const host = server({ [WELCOME_BOTS_ONLY]: 1 });
    const { port } = await link(host);
    port.follow("B1");
    await port.chat("B1", true);
    await port.lines("B2");
    expect(host.state.reqs.filter((cmd) => cmd.type === "chat.open").some((cmd) => "have" in cmd)).toBe(false);
  });
});

describe("a kept answer", () => {
  it("does not keep a read that a change overtook", () => {
    const kept = new Kept<string>(60_000);
    const since = kept.mark();
    kept.drop();
    kept.put("from before the change", since);
    expect(kept.get()).toBeUndefined();
    kept.put("read after it", kept.mark());
    expect(kept.get()).toBe("read after it");
  });
});

describe("held lines", () => {
  it("sends every line's key in order and only the lines not held", () => {
    const messages = [line("m1", "one"), line("m2", "two")];
    const chat = { botId: "B1", messages } as ResultOf<"chat.open">;
    const out = withoutHeld(chat, [lineKey(messages[0])]);
    expect(out.lineKeys).toEqual(messages.map(lineKey));
    expect(out.messages).toEqual([messages[1]]);
    expect(lineKey(line("m1", "one!"))).not.toBe(lineKey(messages[0]));
  });
});

describe("the gateway and a kept list", () => {
  /** `listed()` still has a bot `bots()` no longer does (the news has not arrived). */
  class Behind extends FakeDaemon {
    kept: BotView[] = [];
    lists = 0;
    nows: boolean[] = [];
    async listed() { this.lists++; return this.kept; }
    override async chat(botId: string, now?: boolean) { this.nows.push(now === true); return super.chat(botId); }
  }

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "remote-kept-"));
    const devices = new DeviceStore(dir);
    const offer = devices.createOffer({ bots: "*", project: null });
    const device = devices.completePairing(sha256hex(offer.secret), "phone", `tok-${"x".repeat(40)}`)!;
    const daemon = new Behind();
    daemon.bots_ = [fakeBot("B1", "alpha")];
    daemon.kept = [fakeBot("B1", "alpha"), fakeBot("B2", "beta")];
    daemon.chats.set("B1", [line("m1", "one")]);
    daemon.chats.set("B2", [line("m2", "two")]);
    const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon });
    return { devices, device, daemon, gateway };
  }

  it("shows and notifies from the kept list, and acts only on a list and a chat read now", async () => {
    const { device, daemon, gateway } = setup();
    expect(await gateway.sees(device.id, "B2")).toBe(true);
    expect((await gateway.call(device.id, "chat.read", { botId: "B2" })).ok).toBe(true);
    expect(await gateway.call(device.id, "chat.send", { botId: "B2", text: "hi", key: "kept-send-0001" }))
      .toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(daemon.actions).toEqual([]);
    daemon.nows = [];
    await gateway.call(device.id, "turn.stop", { botId: "B1", turnId: "t1", key: "kept-stop-0001" });
    expect(daemon.nows).toEqual([true]);
  });

  it("marks read and refreshes a widget only on what it reads now", async () => {
    const { device, daemon, gateway } = setup();
    expect(await gateway.call(device.id, "chat.markRead", { botId: "B2", through: "m2" }))
      .toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(daemon.marked).toEqual([]);
    daemon.nows = [];
    await gateway.call(device.id, "widgets.refresh", { botId: "B2" });
    expect(daemon.nows).toEqual([]);
    await gateway.call(device.id, "widgets.refresh", { botId: "B1" });
    expect(daemon.nows).toEqual([true]);
  });

  it("writes the pinned list back from the settings as they are now", async () => {
    const written: unknown[] = [];
    const host = {
      daemon: {
        look: async (now?: boolean) => ({ pinned: now ? ["OTHER"] : [], colors: {} }),
        write: async (command: unknown) => { written.push(command); return { state: "done" }; },
        follow: () => undefined,
      },
      bot: async () => fakeBot("B1", "alpha"),
      allowed: () => true,
    } as unknown as PrefsHost;
    await setListed(host, "pinnedBots", "B1", true, false);
    expect(written).toEqual([{ type: "settings.set", change: { key: "pinnedBots", value: ["OTHER", "B1"] } }]);
  });

  it("refuses a revoked device whatever is kept", async () => {
    const { devices, device, daemon, gateway } = setup();
    expect(await gateway.sees(device.id, "B2")).toBe(true);
    devices.revoke(device.id);
    expect(await gateway.sees(device.id, "B2")).toBe(false);
    expect(await gateway.call(device.id, "chat.read", { botId: "B2" })).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(daemon.lists).toBeGreaterThan(0);
  });
});

describe("visual replies over kept reads", () => {
  it("decides a switch from the bot and its settings as botlingd holds them now, not from the kept list", async () => {
    const host = server();
    host.state.bots = [fakeBot("B1", "alpha", { graphicMode: false })];
    const { port } = await link(host);
    const written: unknown[] = [];
    port.write = async (command) => { written.push(command); return { state: "done" }; };
    const dir = mkdtempSync(join(tmpdir(), "remote-kept-"));
    const devices = new DeviceStore(dir);
    const offer = devices.createOffer({ bots: "*", project: null });
    const device = devices.completePairing(sha256hex(offer.secret), "phone", `tok-${"x".repeat(40)}`)!;
    const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon: port });
    const set = (field: string, value: boolean, was: boolean) => gateway.call(device.id, "bot.graphic", { botId: "B1", field, value, was });

    // The computer makes the chat read-only and no news of it arrives: the kept list still says it can be switched.
    host.state.bots = [fakeBot("B1", "alpha", { graphicMode: false, graphicModeBlocked: "readOnly" })];
    expect((await port.listed())[0]!.graphicModeBlocked).toBeUndefined();
    expect(await set("graphicMode", true, false)).toMatchObject({ ok: false, error: { code: "forbidden" } });

    // Turned on there, again with no news: the settings are read now too, so a refinement is taken.
    host.state.bots = [fakeBot("B1", "alpha", { graphicMode: true })];
    host.state.settings = { graphicMode: true };
    expect(await set("polishedMode", true, false)).toMatchObject({ ok: true });
    expect(written).toEqual([{ type: "bot.configure", botId: "B1", polishedMode: true }]);

    // Removed there: the kept list still has it.
    await port.listed();
    host.state.bots = [];
    expect(await set("graphicMode", false, true)).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(written).toHaveLength(1);
  });
});

describe("what the daemon link refuses", () => {
  it("sends no settings change when the permission check throws as it goes out", async () => {
    const host = server();
    const { port } = await link(host, { prefsLifeMs: 500 });
    let asked = 0;
    const outcome = await port.write({ type: "settings.set", key: "pinnedBots", value: [] } as never, () => {
      if (++asked > 1) throw new Error("the device list cannot be read");
      return true;
    });
    expect(asked).toBeGreaterThan(1);
    expect(outcome).toMatchObject({ state: "failed", error: { code: "revoked" } });
    expect(host.state.cmds).toEqual([]);
  });

  it("gives no chart for an answer without a document", async () => {
    const host = server();
    const { port } = await link(host);
    expect(await port.htmlRender("B1", "m1", "a".repeat(64))).toBeNull();
    expect(host.count("chat.htmlRender")).toBe(1);
  });
});
