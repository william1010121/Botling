// @vitest-environment jsdom
// A long message from the phone page (docs/remote-v1.md, "Long messages"), end to end: the real page (RemoteApp with its
// real HostConnection; jsdom, no window), a real relay, the real host agent and a real botlingd (fake engine). The
// engine reads 50,000 characters whole; one more, or too many bytes, is said and kept; a computer that does not say
// `longSend` (the agent's `ready` with the flag taken out on the wire) is sent at most 8,000; what is written offline
// goes on coming back; a browser with no room loses nothing. Last, the client's patience with a long frame going up,
// on a scripted socket and fake timers.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { startRelay } from "../../../relay/src/server";
import { withPasted } from "../../builtin-plugins/botling.chat-extras/src/paste-text";
import { MemoryFeStorage } from "../../src/fe-link";
import { unixDial } from "../../src/fe-link/unix-dial";
import { DaemonLink } from "../../src/remote/daemon-port";
import { DeviceStore, initHost, roomOfKey } from "../../src/remote/devices";
import { RemoteGateway } from "../../src/remote/gateway";
import { HostLink } from "../../src/remote/host-link";
import { Journal } from "../../src/remote/journal";
import { MAX_SEND_BYTES, MAX_SEND_CHARS, sendBytes, SHORT_SEND_CHARS } from "../../src/remote/limits";
import { RemoteApp } from "../../web-remote/src/app";
import { HostConnection, pair, type Pairing } from "../../web-remote/src/client";
import { MemoryKeyValue, PageStore } from "../../web-remote/src/store";
import { BotlingdProcess, mainBotOf, testRoot } from "../botlingd-harness";
import { until } from "../helpers";

/** A browser with room for `quota` characters in all. */
class Small extends MemoryKeyValue {
  quota = Infinity;
  override setItem(key: string, value: string): void {
    let used = key.length + value.length;
    for (const [other, kept] of this.map) if (other !== key) used += other.length + kept.length;
    if (used > this.quota) throw new Error("QuotaExceededError");
    super.setItem(key, value);
  }
}

/** Exactly `length` characters that start with `head` and end asking the fake engine for a short reply (not for all of it back, a word at a time). */
function sized(length: number, head: string, unit: string): string {
  const tail = "\n\n/say ok";
  const room = length - head.length - tail.length;
  return head + unit.repeat(Math.ceil(room / unit.length)).slice(0, room) + tail;
}

const click = (el: Element | null) => (el as HTMLElement).click();

describe("a long message from the phone, to a real computer", () => {
  const root = testRoot("remote-long-send");
  const closers: Array<() => unknown> = [];
  /** While true, the agent's `ready` goes out as an older agent's does: without `longSend`. */
  let oldAgent = false;
  let MAIN = "";
  let url = "";
  let pairing: Pairing;
  let app: RemoteApp;
  let conn: HostConnection;
  let store: PageStore;
  const kv = new Small();
  const page = document.createElement("div");
  const get = <T extends Element = HTMLElement>(selector: string) => page.querySelector<T>(selector);
  const box = () => get<HTMLTextAreaElement>(".composer-input")!;
  const type = (words: string) => { box().value = words; box().dispatchEvent(new Event("input")); };
  const paste = (text: string) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files: [], getData: () => text } });
    box().dispatchEvent(event);
  };

  /** What the fake engine read for the message carrying `probe` (null: it has not read it). */
  function engineRead(probe: string): string | null {
    const file = join(root, "engine-input.jsonl");
    const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1) : [];
    return lines.map((line) => (JSON.parse(line) as { text: string }).text).find((said) => said.includes(probe)) ?? null;
  }

  /** Sent, read whole by the engine, and shown once: no bubble of it is left beside its line. */
  async function delivered(text: string): Promise<void> {
    const probe = text.slice(0, 40);
    const read = await until(() => engineRead(probe), { timeout: 60_000, what: `the engine reading ${probe}` });
    // Not `toContain`: a failure would print both, 50,000 characters each.
    expect(read.includes(text), `the engine got ${read.length} characters of ${text.length}`).toBe(true);
    await until(() => store.unconfirmed().length === 0 && !get("[data-out]"), { timeout: 60_000, what: `one line only for ${probe}` });
  }

  const comeBack = async () => {
    app.resume(true);
    await until(() => conn.connState === "live", { timeout: 20_000, what: "device live again" });
  };
  const goAway = async () => {
    app.netDown();
    await until(() => conn.connState !== "live", { what: "device away" });
  };

  beforeAll(async () => {
    const real = WebSocket.prototype.send;
    vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data) {
      real.call(this, oldAgent && typeof data === "string" ? data.replace(',\\"longSend\\":true', "") : data);
    });
    const daemon = new BotlingdProcess(join(root, "data"), { FAKE_CLAUDE_INPUT: join(root, "engine-input.jsonl") });
    closers.push(() => daemon.stop("SIGKILL"));
    await daemon.ready();
    MAIN = mainBotOf(join(root, "data"));
    const stateDir = join(root, "remote");
    const made = initHost(stateDir, { hostName: "test-mac", relay: "ws://127.0.0.1:1/ws" });
    // jsdom's sockets say where they come from, as a browser's do.
    const relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [roomOfKey(made.roomKey)], allowedOrigins: [window.location.origin] });
    closers.push(() => relay.close());
    url = `ws://127.0.0.1:${relay.port}/ws`;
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
    pairing = await pair(url, { v: 1, relayRoom: roomOfKey(config.roomKey), hostId: config.hostId, hostName: config.hostName, secret }, "phone");

    document.body.append(page);
    let pop = (): void => undefined;
    store = new PageStore(kv);
    store.savePairing(pairing);
    app = new RemoteApp(page, {
      store, url, pair: async () => pairing, takeFragment: () => "", listGapMs: 0, readGapMs: 0, viewport: null, visible: () => true,
      frame: (run) => queueMicrotask(run),
      nav: { push: () => undefined, back: () => pop(), onPop: (run) => { pop = run; } },
      // Offline lasts until the test comes back: no reconnect of its own.
      connect: (paired, options) => (conn = new HostConnection(paired, { ...options, backoffMs: [600_000] })),
    });
    closers.push(() => conn.stop());
    await until(() => conn.connState === "live", { timeout: 20_000, what: "device live" });
    app.openChat(MAIN);
    await until(() => get(".composer-input") && !get(".lines .empty.loading"), { timeout: 30_000, what: "the chat open" });
  }, 120_000);

  afterAll(async () => {
    for (const close of closers.reverse()) await close();
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it("sends 50,000 characters whole: ASCII, Chinese in a paste, and quotes, backslashes and newlines", async () => {
    expect(conn.longSend).toBe(true);

    const ascii = sized(MAX_SEND_CHARS, "ascii-probe ", "abcdefghij klmnopqrs\n");
    type(ascii);
    expect(get(".composer .paste-over")).toBeNull();
    await app.sendMessage();
    expect(box().value).toBe("");
    await delivered(ascii);

    // 50,000 with its tag, the words before it: 3 bytes a character. The paste ends as `sized` does (the fake engine
    // would otherwise say all of it back, a word at a time).
    const words = "chinese-probe 看一下";
    const tag = withPasted(words, "x").length - 1;
    const pasted = sized(MAX_SEND_CHARS - tag, "", "紀錄第一行，很長的中文內容。\n");
    type(words);
    paste(pasted);
    const chinese = withPasted(words, pasted);
    expect(chinese).toHaveLength(MAX_SEND_CHARS);
    await app.sendMessage();
    await delivered(chinese);
    // History cuts it: the words, the chip and "cut here", and the window says so too; no tag as text.
    const line = await until(() => [...page.querySelectorAll(".line.role-user[data-line]")].find((el) => el.textContent!.includes("chinese-probe")), { timeout: 30_000, what: "its line" });
    expect(line.querySelector(".text")!.textContent).toBe(words);
    expect(line.querySelector(".cut")!.textContent).toContain("cut here");
    expect(line.textContent).not.toContain("pasted-text");
    click(line.querySelector(".paste-chip"));
    const shown = get(".paste-body")!.textContent!;
    expect(shown.length).toBeGreaterThan(15_000);
    expect(pasted.startsWith(shown)).toBe(true);
    expect(get(".paste-window")!.textContent).toContain("cut here");
    click(get(".paste-close"));

    const quoted = sized(MAX_SEND_CHARS, "quote-probe ", "say \"no\" \\ C:\\new\\table\n\n\t{\"a\":\"b\"}\n");
    type(quoted);
    await app.sendMessage();
    await delivered(quoted);
  }, 180_000);

  it("takes the most bytes a message may be through every frame to the engine, and not one more", async () => {
    const head = "limit-probe " + "\u001b".repeat(40_000);
    const tail = "\n\n/say ok";
    const full = head + "b".repeat(MAX_SEND_BYTES - sendBytes(head + tail)) + tail;
    expect(sendBytes(full)).toBe(MAX_SEND_BYTES);
    expect(full.length).toBeLessThanOrEqual(MAX_SEND_CHARS);
    type(`b${full}`);
    expect(get(".composer .paste-over")!.textContent).toContain("Too large to send");
    type(full);
    expect(get(".composer .paste-over")).toBeNull();
    await app.sendMessage();
    await delivered(full);
  }, 120_000);

  it("says one character or too many bytes more before sending, keeps all of it, and the computer refuses both", async () => {
    const over = sized(MAX_SEND_CHARS + 1, "over-probe ", "y");
    type(over);
    expect(get(".composer .paste-over")!.textContent).toContain("50,001 characters, 50,000 at most");
    await app.sendMessage();
    expect(box().value).toBe(over);
    expect(store.draft(pairing.hostId, MAIN)).toBe(over);
    expect(store.unconfirmed()).toEqual([]);
    expect(get(".notice")!.textContent).toContain("Too long to send");
    expect(await conn.call("chat.send", { botId: MAIN, text: over, key: "long-over-0001" })).toMatchObject({ ok: false, error: { code: "bad_request" } });

    // 50,000 characters of terminal colour codes are 6 bytes each in JSON.
    const codes = "\u001b".repeat(MAX_SEND_CHARS);
    type(codes);
    expect(get(".composer .paste-over")!.textContent).toContain("Too large to send");
    await app.sendMessage();
    expect(box().value).toBe(codes);
    expect(store.unconfirmed()).toEqual([]);
    expect(await conn.call("chat.send", { botId: MAIN, text: codes, key: "long-over-0002" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(engineRead("over-probe")).toBeNull();
    type("");
    // Words that answer a choice keep the short limit.
    const answer = await conn.call("chat.answer", { botId: MAIN, messageId: "no-such-line", text: "z".repeat(SHORT_SEND_CHARS + 1), key: "long-over-0003" });
    expect(answer).toMatchObject({ ok: false, error: { code: "bad_request" } });
  }, 120_000);

  it("keeps what is written offline, several long ones, says when the browser has no room, and sends them on coming back", async () => {
    await goAway();
    expect(new PageStore(kv).longSend(pairing.hostId)).toBe(true);
    const first = sized(MAX_SEND_CHARS, "first-probe ", "一二三四五\n");
    const second = sized(MAX_SEND_CHARS, "second-probe ", "\"q\"\n");
    const third = sized(MAX_SEND_CHARS, "third-probe ", "abc ");
    // Room for the records of two of them, not of three.
    kv.quota = [...kv.map].reduce((sum, [key, value]) => sum + key.length + value.length, 0) + JSON.stringify(first).length + JSON.stringify(second).length + 20_000;
    for (const text of [first, second]) { type(text); await app.sendMessage(); }
    expect(store.unconfirmed().map((item) => item.queued)).toEqual([true, true]);
    type(third);
    await app.sendMessage();
    expect(store.unconfirmed()).toHaveLength(2);
    expect(box().value).toBe(third);
    expect(store.draft(pairing.hostId, MAIN)).toBe(third);
    expect(get(".notice")!.textContent).toContain("storage is full");

    await comeBack();
    await delivered(first);
    await delivered(second);
    expect(box().value).toBe(third);
    await app.sendMessage();
    await delivered(third);
    kv.quota = Infinity;
  }, 180_000);

  it("sends a computer without longSend at most 8,000: said, held if already waiting, sent once it is updated", async () => {
    await goAway();
    const waiting = sized(20_000, "held-probe ", "hold this ");
    type(waiting);
    await app.sendMessage();
    expect(store.unconfirmed()).toHaveLength(1);

    oldAgent = true;
    await comeBack();
    expect(conn.longSend).toBe(false);
    await until(() => get("[data-out] .out-state")?.textContent?.includes("takes only 8,000"), { what: "held, with the reason" });
    expect(store.unconfirmed()).toMatchObject([{ queued: true }]);
    expect(get(`[data-out] .out-btn[title="Cancel (back to the draft)"]`)).not.toBeNull();

    // What is written now: 8,001 is said (with what an update gives), 8,000 goes past the one that waits.
    const longer = sized(SHORT_SEND_CHARS + 1, "longer-probe ", "w");
    type(longer);
    expect(get(".composer .paste-over")!.textContent).toContain("8,000 at most (update that computer for 50,000)");
    await app.sendMessage();
    expect(box().value).toBe(longer);
    const short = sized(SHORT_SEND_CHARS, "short-probe ", "s");
    type(short);
    await app.sendMessage();
    await until(() => engineRead("short-probe")?.includes(short), { timeout: 60_000, what: "the short one read" });
    await until(() => store.unconfirmed().length === 1, { timeout: 30_000, what: "only the long one left" });
    expect(engineRead("held-probe")).toBeNull();

    // Updated: it goes by itself.
    await goAway();
    oldAgent = false;
    await comeBack();
    await delivered(waiting);
  }, 180_000);
});

describe("the page's patience with a long message going up", () => {
  class Socket {
    static all: Socket[] = [];
    private readonly on = new Map<string, (event: { data: string }) => void>();
    constructor() { Socket.all.push(this); }
    addEventListener(type: string, run: (event: { data: string }) => void): void { this.on.set(type, run); }
    send(): void {}
    close(): void {}
    ready(): void {
      this.on.get("open")!({ data: "" });
      this.on.get("message")!({ data: JSON.stringify({ t: "joined" }) });
      this.on.get("message")!({ data: JSON.stringify({ t: "d", d: JSON.stringify({ t: "ready", longSend: true }) }) });
    }
  }
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); Socket.all = []; });

  const live = () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", Socket);
    const conn = new HostConnection({ hostId: "H1", hostName: "h", room: "r", token: "t", deviceId: "d", expiresAt: 0 }, { url: "ws://relay.test/ws" });
    conn.start();
    Socket.all[0]!.ready();
    return conn;
  };

  it("replaces a silent line after 8 s for a short one", () => {
    const conn = live();
    void conn.call("chat.send", { botId: "B1", text: "hello", key: "k-short-0001" });
    vi.advanceTimersByTime(9_000);
    expect(Socket.all).toHaveLength(2);
    conn.stop();
  });

  it("waits for a long one to arrive (about 19 s for 150 KB) before judging it, then still replaces a dead line", async () => {
    const conn = live();
    let answer: unknown = null;
    void conn.call("chat.send", { botId: "B1", text: "中".repeat(MAX_SEND_CHARS), key: "k-long-00001" }).then((result) => { answer = result; });
    await vi.advanceTimersByTimeAsync(26_000);
    expect(Socket.all).toHaveLength(1);
    expect(conn.connState).toBe("live");
    expect(answer).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(Socket.all).toHaveLength(2);
    // Its own wait is as much longer: 30 s after it should have arrived.
    await vi.advanceTimersByTimeAsync(16_000);
    expect(answer).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(answer).toMatchObject({ ok: false, error: { code: "unconfirmed" } });
    conn.stop();
  });
});
