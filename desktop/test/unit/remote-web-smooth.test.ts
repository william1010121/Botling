// @vitest-environment jsdom
// Remote v1's page, the things that make it quick to use (web-remote/src/app.ts), over a scripted host, jsdom only:
// reading ahead (the chats waiting for the user, then unread ones, at most 5, one at a time, with `peek`, only from a
// host that offers it); the chat gone back to from the address or from last time; a second computer's keys (Enter sends,
// never while words are being composed) and drops; the probe when the page comes back. Every test runs on a virtual
// clock: `settle` runs all that is due, however busy the machine is, so "nothing was read" means it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteApp, type AppDeps, type RemoteChat } from "../../web-remote/src/app";
import { HostConnection as LiveConnection, type CallResult, type HostConnection, type HostConnectionOptions, type Pairing } from "../../web-remote/src/client";
import { MemoryKeyValue, PageStore } from "../../web-remote/src/store";

interface Sent { op: string; args: Record<string, unknown>; answer: (result: CallResult) => void }

class Host {
  connState = "live" as const;
  sent: Sent[] = [];
  options!: HostConnectionOptions;
  auto: (op: string, args: Record<string, unknown>) => CallResult | null = () => null;
  start(): void { this.options.onState?.("live"); }
  stop(): void {}
  resume(): void {}
  watch(): void {}
  call<T>(op: string, args: Record<string, unknown> = {}): Promise<CallResult<T>> {
    return new Promise((resolve) => {
      const answer = (result: CallResult) => resolve(result as CallResult<T>);
      this.sent.push({ op, args, answer });
      const now = this.auto(op, args);
      if (now) answer(now);
    });
  }
  ops(op: string): Sent[] { return this.sent.filter((item) => item.op === op); }
}

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: 0 };
const chatOf = (botId: string): RemoteChat => ({ botId, more: false, running: null, lines: [{ id: `l-${botId}`, role: "bot", text: `words of ${botId}`, time: "", state: "done", cut: false }] });
const bot = (id: string, over: Record<string, unknown> = {}) => ({ id, name: id, role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, approvals: 0, problem: null, job: null, doing: null, workers: [], ...over });
const list = (bots: unknown[], peek = true): CallResult => ({ ok: true, result: { bots, waiting: [], ...(peek ? { peek: true } : {}) } });
const auto = (bots: unknown[]) => (op: string, args: Record<string, unknown>): CallResult | null =>
  op === "bots.list" ? list(bots) : op === "chat.read" ? { ok: true, result: chatOf(args.botId as string) } : null;

function mount(options: { bots?: unknown[]; answer?: Host["auto"]; hash?: string; kv?: MemoryKeyValue; tab?: MemoryKeyValue; fragment?: string; now?: () => number; visible?: () => boolean; delay?: number } = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const store = new PageStore(options.kv ?? new MemoryKeyValue(), undefined, options.tab);
  store.savePairing(pairing);
  const host = new Host();
  host.auto = options.answer ?? auto(options.bots ?? [bot("B1"), bot("B2")]);
  let hash = options.hash ?? "";
  const address: NonNullable<AppDeps["address"]> = { read: () => hash, write: (next) => { hash = next; } };
  const app = new RemoteApp(root, {
    store, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => options.fragment ?? "", listGapMs: 0, readGapMs: 0,
    viewport: null, visible: options.visible ?? (() => true), preloadDelayMs: options.delay ?? 0, address, ...(options.now ? { now: options.now } : {}),
    connect: (_pairing, connOptions) => { host.options = connOptions; return host as unknown as HostConnection; },
  });
  // What the connection says once it is live: the list is to be read.
  host.options.onChanged?.(null);
  return { app, root, store, host, hash: () => hash };
}

const settle = () => vi.advanceTimersByTimeAsync(20);
const desktop = (on: boolean): void => {
  window.matchMedia = ((query: string) => ({ matches: on && query.includes("min-width"), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
};
const composerOf = (root: HTMLElement) => root.querySelector<HTMLTextAreaElement>(".composer-input")!;
const press = (target: EventTarget, init: KeyboardEventInit): boolean => !target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); document.body.replaceChildren(); Reflect.deleteProperty(window, "matchMedia"); });

describe("remote v1 page: reading ahead", () => {
  const bots = [bot("B1", { unread: 2 }), bot("B2"), bot("B3", { approvals: 1 }), ...[4, 5, 6, 7, 8].map((n) => bot(`B${n}`, { unread: 1 }))];

  it("reads the chats waiting for the user and then unread ones, at most five, one at a time, with `peek`, and marks nothing", async () => {
    const { app, root, host } = mount({ answer: (op) => op === "bots.list" ? list(bots) : null });
    await settle();
    const reads = () => host.ops("chat.read");
    expect(reads().map((item) => [item.args.botId, item.args.peek])).toEqual([["B3", true]]); // one out at a time
    for (let i = 0; i < 8 && reads()[i]; i++) { reads()[i]!.answer({ ok: true, result: chatOf(reads()[i]!.args.botId as string) }); await settle(); }
    expect(reads().map((item) => item.args.botId)).toEqual(["B3", "B1", "B4", "B5", "B6"]);
    expect([...new Set(host.sent.map((item) => item.op))].sort()).toEqual(["bots.list", "chat.read"]);
    // Tapped: its words are there before its own read answers.
    app.openChat("B1");
    expect(root.querySelector(".lines")!.textContent).toContain("words of B1");
    await settle();
    expect(reads().at(-1)!.args.peek).toBeUndefined();
  });

  it("reads nothing ahead while the page is hidden", async () => {
    let shown = false;
    const { host } = mount({ bots: [bot("B1", { unread: 1 })], visible: () => shown });
    await settle();
    expect(host.ops("bots.list")).toHaveLength(1);
    expect(host.ops("chat.read")).toEqual([]);
    // In front, the same list leads to reading ahead.
    shown = true;
    host.options.onChanged?.(null);
    await settle();
    expect(host.ops("chat.read").map((item) => item.args.botId)).toEqual(["B1"]);
  });

  it("reads nothing ahead once the computer is not live", async () => {
    const { host } = mount({ bots: [bot("B1", { unread: 1 })], delay: 300 });
    await settle();
    host.options.onState?.("offline");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(host.ops("chat.read")).toEqual([]);
    host.options.onState?.("live");
    host.options.onChanged?.(null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(host.ops("chat.read").map((item) => item.args.botId)).toEqual(["B1"]);
  });

  it("reads one chat ahead at most once a minute, however often the list says it has something new", async () => {
    let now = 1_000_000, words = 0;
    const answer: Host["auto"] = (op, args) => auto([bot("B1", { unread: 1, working: true, lastAt: `t${words}` })])(op, args);
    const { host } = mount({ answer, now: () => now });
    await settle();
    const list = async (after: number) => { words++; now += after; host.options.onChanged?.(null); await settle(); };
    await list(10_000);
    await list(10_000);
    await list(39_000);
    expect(host.ops("chat.read")).toHaveLength(1);
    await list(1_000);
    expect(host.ops("chat.read")).toHaveLength(2);
  });

  it("reads a tapped chat at once while it is still being read ahead, and the late answer does not replace what that brought", async () => {
    let now = 1_000_000;
    const { app, root, host } = mount({ now: () => now, answer: (op) => op === "bots.list" ? list([bot("B1", { unread: 1 })]) : null });
    await settle();
    const reads = () => host.ops("chat.read");
    expect(reads().map((item) => item.args.peek)).toEqual([true]);
    app.openChat("B1");
    await settle();
    expect(reads().map((item) => item.args.peek)).toEqual([true, undefined]); // not waiting for the one ahead
    const said = (text: string): RemoteChat => ({ ...chatOf("B1"), lines: [{ ...chatOf("B1").lines[0]!, text }] });
    now += 5;
    reads()[1]!.answer({ ok: true, result: said("newer words") });
    await settle();
    reads()[0]!.answer({ ok: true, result: said("older words") });
    await settle();
    expect(root.querySelector(".lines")!.textContent).toContain("newer words");
    expect(root.querySelector(".lines")!.textContent).not.toContain("older words");
    // Nor is the older copy what the chat opens with next time.
    app.closeChat();
    app.openChat("B1");
    expect(root.querySelector(".lines")!.textContent).toContain("newer words");
  });

  it("reads nothing ahead from a computer that does not offer it", async () => {
    const { host } = mount({ answer: (op) => op === "bots.list" ? list(bots, false) : null });
    await settle();
    expect(host.ops("chat.read")).toEqual([]);
  });
});

describe("remote v1 page: the chat gone back to", () => {
  const open = (root: HTMLElement) => root.querySelector(".app")!.classList.contains("chat-open");

  it("opens the chat the address names, and keeps the address as chats change", async () => {
    const { app, root, host, hash } = mount({ hash: "#chat=H1/B2" });
    await settle();
    expect(open(root)).toBe(true);
    expect([...new Set(host.ops("chat.read").map((item) => item.args.botId))]).toEqual(["B2"]);
    app.openChat("B1");
    expect(hash()).toBe("#chat=H1/B1");
    app.closeChat();
    expect(hash()).toBe("");
  });

  it("falls back to the list for a bot the computer does not list, or one it says is not there", async () => {
    // As the computer answers: the list without that bot, and no such chat.
    const noRead = { ok: false as const, error: { code: "not_found", message: "No such bot." } };
    const unlisted = mount({ hash: "#chat=H1/ZZ", answer: (op) => op === "bots.list" ? list([bot("B1"), bot("B2")]) : op === "chat.read" ? noRead : null });
    await settle();
    expect(open(unlisted.root)).toBe(false);
    expect(unlisted.hash()).toBe("");
    document.body.replaceChildren();
    const gone = mount({ hash: "#chat=H1/B2", answer: (op) => op === "chat.read" ? noRead : null });
    await settle();
    expect(open(gone.root)).toBe(false);
  });

  it("closes a chat the computer does not list without waiting for its read to answer", async () => {
    const { root, host, hash } = mount({ hash: "#chat=H1/ZZ", answer: (op) => op === "bots.list" ? list([bot("B1")]) : null });
    await settle();
    expect(host.ops("chat.read").length).toBeGreaterThan(0);
    expect(open(root)).toBe(false);
    expect(hash()).toBe("");
  });

  it("keeps each window on its own chat or list across a reload, and one window's list does not take another's chat", async () => {
    const kv = new MemoryKeyValue(), one = new MemoryKeyValue(), two = new MemoryKeyValue();
    const first = mount({ kv, tab: one });
    await settle();
    const second = mount({ kv, tab: two });
    await settle();
    second.app.openChat("B2");
    // The first, on the list, goes to the background and is reloaded.
    first.app.pause();
    document.body.replaceChildren();
    expect(open(mount({ kv, tab: one }).root)).toBe(false);
    // A new window (a phone's app swiped away and opened again) still gets the chat.
    document.body.replaceChildren();
    expect(open(mount({ kv }).root)).toBe(true);
    // A window that leaves its own chat for the list takes it away.
    second.app.closeChat();
    expect(open(mount({ kv }).root)).toBe(false);
  });

  it("forgets the last chat of a computer revoked or removed", async () => {
    for (const end of ["revoked", "removed"] as const) {
      const kv = new MemoryKeyValue();
      const view = mount({ kv });
      await settle();
      view.app.openChat("B1");
      await settle();
      expect(kv.getItem("botling-remote.v1.last")).not.toBeNull();
      if (end === "revoked") view.host.options.onState?.("revoked");
      else view.app.removeHost("H1");
      // At once, not only when the page is next left; and leaving it does not write it back.
      expect(kv.getItem("botling-remote.v1.last"), end).toBeNull();
      view.app.pause();
      expect(kv.getItem("botling-remote.v1.last"), end).toBeNull();
      document.body.replaceChildren();
    }
  });

  it("goes back to the last chat within half an hour, not later, and not over a pairing link or an unpaired computer", async () => {
    let now = 1_000_000;
    const kv = new MemoryKeyValue();
    const first = mount({ kv, now: () => now });
    await settle();
    first.app.openChat("B2");
    document.body.replaceChildren();
    now += 29 * 60_000;
    const soon = mount({ kv, now: () => now });
    await settle();
    expect(open(soon.root)).toBe(true);
    document.body.replaceChildren();
    now += 31 * 60_000;
    expect(open(mount({ kv, now: () => now }).root)).toBe(false);
    const link = `#pair=${btoa(JSON.stringify({ v: 1, relayRoom: "x", hostId: "H2", hostName: "other", secret: "s" })).replace(/=+$/, "")}`;
    expect(open(mount({ hash: "#chat=H1/B1", fragment: link }).root)).toBe(false);
    // Another computer's address: the list of the paired one, not an empty page.
    const other = mount({ hash: "#chat=H9/B1" });
    await settle();
    expect(open(other.root)).toBe(false);
    expect(other.root.querySelectorAll(".bot-row")).toHaveLength(2);
  });
});

describe("remote v1 page: a second computer", () => {
  const ready = async (on: boolean) => {
    desktop(on);
    const view = mount();
    await settle();
    view.app.openChat("B1");
    await settle();
    composerOf(view.root).value = "好";
    return view;
  };

  it("sends with Enter, never while words are composed, and leaves Shift+Enter to break the line", async () => {
    const { root, host } = await ready(true);
    const box = composerOf(root);
    expect(press(box, { key: "Enter", isComposing: true })).toBe(false);
    expect(press(box, { key: "Enter", keyCode: 229 })).toBe(false);
    box.dispatchEvent(new CompositionEvent("compositionstart"));
    expect(press(box, { key: "Enter" })).toBe(false);
    box.dispatchEvent(new CompositionEvent("compositionend"));
    expect(press(box, { key: "Enter", shiftKey: true })).toBe(false);
    await settle();
    expect(host.ops("chat.send")).toEqual([]);
    expect(press(box, { key: "Enter" })).toBe(true);
    await settle();
    expect(host.ops("chat.send").map((item) => item.args.text)).toEqual(["好"]);
  });

  it("leaves plain Enter to the line on a phone", async () => {
    const { root, host } = await ready(false);
    expect(press(composerOf(root), { key: "Enter" })).toBe(false);
    await settle();
    expect(host.ops("chat.send")).toEqual([]);
  });

  it("focuses the composer as a chat opens; Alt+Down/Up steps bots and Cmd/Ctrl+K searches, but not while composing", async () => {
    const { root, hash } = await ready(true);
    expect(document.activeElement).toBe(composerOf(root));
    press(document.body, { key: "ArrowDown", altKey: true, isComposing: true });
    expect(hash()).toBe("#chat=H1/B1");
    press(document.body, { key: "ArrowDown", altKey: true });
    expect(hash()).toBe("#chat=H1/B2");
    press(document.body, { key: "ArrowUp", altKey: true });
    expect(hash()).toBe("#chat=H1/B1");
    expect(press(document.body, { key: "k", metaKey: true })).toBe(true);
    expect(document.activeElement).toBeInstanceOf(HTMLInputElement);
  });

  it("leaves Alt+Up/Down to a field with words in it, and changes no bot under a file preview", async () => {
    const { app, root, hash } = await ready(true);
    const box = composerOf(root);
    expect(press(box, { key: "ArrowDown", altKey: true })).toBe(false);
    expect(hash()).toBe("#chat=H1/B1");
    const files = (app as unknown as { files: object }).files;
    Object.defineProperty(files, "open", { configurable: true, get: () => true });
    expect(press(document.body, { key: "ArrowDown", altKey: true })).toBe(false);
    expect(hash()).toBe("#chat=H1/B1");
    Reflect.deleteProperty(files, "open");
    box.value = "";
    expect(press(box, { key: "ArrowDown", altKey: true })).toBe(true);
    expect(hash()).toBe("#chat=H1/B2");
  });

  it("refuses a dropped file that is no picture, or a link, without leaving the page", async () => {
    const { root } = await ready(true);
    const drop = (types: string[], files: File[]) => {
      const event = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: { types, files, dropEffect: "none" } });
      return !root.querySelector(".lines")!.dispatchEvent(event);
    };
    expect(drop(["Files"], [new File(["x"], "a.txt", { type: "text/plain" })])).toBe(true);
    expect(root.querySelector(".notice")!.textContent).toMatch(/pictures|照片/);
    expect(drop(["text/uri-list"], [])).toBe(true);
    expect(drop(["text/plain"], [])).toBe(false);
  });
});

describe("remote v1 page: back in front", () => {
  class Socket {
    static made: Socket[] = [];
    private readonly handlers = new Map<string, Array<(event: { data?: unknown }) => void>>();
    constructor() { Socket.made.push(this); }
    addEventListener(type: string, handler: (event: { data?: unknown }) => void): void { this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]); }
    send(): void {}
    closed = false;
    close(): void { this.closed = true; }
    emit(type: string, data?: unknown): void { for (const handler of this.handlers.get(type) ?? []) handler({ data }); }
  }

  const live = () => {
    vi.stubGlobal("WebSocket", Socket);
    Socket.made = [];
    const conn = new LiveConnection(pairing, { url: "ws://relay/ws" });
    conn.start();
    const first = Socket.made[0]!;
    first.emit("message", JSON.stringify({ t: "joined", peer: "p" }));
    first.emit("message", JSON.stringify({ t: "d", d: JSON.stringify({ t: "ready" }) }));
    return { conn, first };
  };
  const ready = JSON.stringify({ t: "d", d: JSON.stringify({ t: "ready" }) });
  const pong = JSON.stringify({ t: "pong" });

  it("back from being away, opens the second connection at once, and keeps whichever answers first", () => {
    const { conn, first } = live();
    try {
      conn.resume(true);
      conn.resume(true);
      // At once, and only one however many events say so.
      expect(Socket.made).toHaveLength(2);
      first.emit("message", pong);
      expect(Socket.made[1]!.closed).toBe(true);
      expect(first.closed).toBe(false);
      // A network that flaps does not open one for each event.
      conn.resume(true);
      expect(Socket.made).toHaveLength(2);
      vi.advanceTimersByTime(1_100);
      conn.resume(true);
      expect(Socket.made).toHaveLength(3);
      // This time the first says nothing: the second takes over, and the first is closed.
      Socket.made[2]!.emit("message", ready);
      expect(first.closed).toBe(true);
      expect(conn.connState).toBe("live");
      vi.advanceTimersByTime(5_000);
      expect(Socket.made).toHaveLength(3);
      // One still on its way is not joined by another.
      conn.resume(true);
      expect(Socket.made).toHaveLength(4);
      vi.advanceTimersByTime(1_100);
      conn.resume(true);
      expect(Socket.made).toHaveLength(4);
    } finally {
      conn.stop();
      vi.unstubAllGlobals();
    }
  });

  it("back after longer than the idle time, still lets the old connection answer instead of dropping both", () => {
    const { conn, first } = live();
    try {
      // The page was frozen: no timer ran, and nothing was heard for a minute.
      vi.setSystemTime(Date.now() + 60_000);
      conn.resume(true);
      vi.advanceTimersByTime(1_200);
      expect(Socket.made).toHaveLength(2);
      expect(Socket.made[1]!.closed).toBe(false);
      expect(conn.connState).toBe("live");
      first.emit("message", pong);
      expect(first.closed).toBe(false);
      expect(Socket.made[1]!.closed).toBe(true);
    } finally {
      conn.stop();
      vi.unstubAllGlobals();
    }
  });

  it("opens a second connection only after 300 ms of silence, and closes it when the first answers", () => {
    vi.stubGlobal("WebSocket", Socket);
    Socket.made = [];
    const conn = new LiveConnection(pairing, { url: "ws://relay/ws" });
    try {
      conn.start();
      const first = Socket.made[0]!;
      first.emit("message", JSON.stringify({ t: "joined", peer: "p" }));
      first.emit("message", JSON.stringify({ t: "d", d: JSON.stringify({ t: "ready" }) }));
      conn.resume();
      vi.advanceTimersByTime(250);
      expect(Socket.made).toHaveLength(1);
      vi.advanceTimersByTime(100);
      expect(Socket.made).toHaveLength(2);
      // Answered: nothing more to open.
      expect(Socket.made[1]!.closed).toBe(false);
      first.emit("message", JSON.stringify({ t: "pong" }));
      expect(Socket.made[1]!.closed).toBe(true);
      expect(first.closed).toBe(false);
      conn.resume();
      first.emit("message", JSON.stringify({ t: "pong" }));
      vi.advanceTimersByTime(2_000);
      expect(Socket.made).toHaveLength(2);
    } finally {
      conn.stop();
      vi.unstubAllGlobals();
    }
  });
});
