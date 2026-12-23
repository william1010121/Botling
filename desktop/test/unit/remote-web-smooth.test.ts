// @vitest-environment jsdom
// Remote v1's page, the things that make it quick to use (web-remote/src/app.ts), over a scripted host, jsdom only:
// reading ahead (the chats waiting for the user, then unread ones, at most 5, one at a time, with `peek`, only from a
// host that offers it); the chat gone back to from the address or from last time; a second computer's keys (Enter sends,
// never while words are being composed) and drops; the probe when the page comes back.
import { afterEach, describe, expect, it, vi } from "vitest";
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

function mount(options: { bots?: unknown[]; answer?: Host["auto"]; hash?: string; kv?: MemoryKeyValue; fragment?: string; now?: () => number } = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const store = new PageStore(options.kv ?? new MemoryKeyValue());
  store.savePairing(pairing);
  const host = new Host();
  host.auto = options.answer ?? auto(options.bots ?? [bot("B1"), bot("B2")]);
  let hash = options.hash ?? "";
  const address: NonNullable<AppDeps["address"]> = { read: () => hash, write: (next) => { hash = next; } };
  const app = new RemoteApp(root, {
    store, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => options.fragment ?? "", listGapMs: 0, readGapMs: 0,
    viewport: null, visible: () => true, preloadDelayMs: 0, address, ...(options.now ? { now: options.now } : {}),
    connect: (_pairing, connOptions) => { host.options = connOptions; return host as unknown as HostConnection; },
  });
  // What the connection says once it is live: the list is to be read.
  host.options.onChanged?.(null);
  return { app, root, store, host, hash: () => hash };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const desktop = (on: boolean): void => {
  window.matchMedia = ((query: string) => ({ matches: on && query.includes("min-width"), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
};
const composerOf = (root: HTMLElement) => root.querySelector<HTMLTextAreaElement>(".composer-input")!;
const press = (target: EventTarget, init: KeyboardEventInit): boolean => !target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));

afterEach(() => { document.body.replaceChildren(); Reflect.deleteProperty(window, "matchMedia"); });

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
    expect(open(mount({ hash: "#chat=H9/B1" }).root)).toBe(false);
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
    close(): void {}
    emit(type: string, data?: unknown): void { for (const handler of this.handlers.get(type) ?? []) handler({ data }); }
  }

  it("opens a second connection only after 300 ms of silence", () => {
    vi.useFakeTimers();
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
      first.emit("message", JSON.stringify({ t: "pong" }));
      conn.resume();
      first.emit("message", JSON.stringify({ t: "pong" }));
      vi.advanceTimersByTime(2_000);
      expect(Socket.made).toHaveLength(2);
    } finally {
      conn.stop();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
