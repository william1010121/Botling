// @vitest-environment jsdom
// Remote v1's page following what it shows (web-remote/src/app.ts, follow.ts), over a scripted host, jsdom only: what is
// read with `follow`, what is no longer read once followed, what a push changes on screen, and an older computer, which
// is asked for nothing new. Virtual clock: `settle` runs all that is due, so "nothing was read" means it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteApp, type AppDeps } from "../../web-remote/src/app";
import { HostConnection as LiveConnection, type CallResult, type HostConnection, type HostConnectionOptions, type Pairing } from "../../web-remote/src/client";
import { MemoryKeyValue, PageStore } from "../../web-remote/src/store";

interface Sent { op: string; args: Record<string, unknown>; answer: (result: CallResult) => void }

const lineOf = (id: string, text: string) => ({ id, h: `h-${id}-000000000`.slice(0, 12), role: "bot", text, time: "", state: "done", cut: false });
const botOf = (id: string, over: Record<string, unknown> = {}) => ({ id, h: `h-${id}-000000000`.slice(0, 12), name: id, role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, approvals: 0, problem: null, job: null, doing: null, workers: [], ...over });

class Host {
  connState = "live" as const;
  features = 2;
  session = 1;
  push = true;
  sent: Sent[] = [];
  told: Array<Record<string, unknown>> = [];
  options!: HostConnectionOptions;
  start(): void { this.options.onState?.("live"); }
  stop(): void {}
  away: boolean[] = [];
  resume(away = false): void { this.away.push(away); }
  watch(): void {}
  tell(message: Record<string, unknown>): void { if (this.push) this.told.push(message); }
  call<T>(op: string, args: Record<string, unknown> = {}): Promise<CallResult<T>> {
    return new Promise((resolve) => {
      const answer = (result: CallResult) => resolve(result as CallResult<T>);
      this.sent.push({ op, args, answer });
      if (op === "bots.list") answer({ ok: true, result: { bots: [botOf("B1"), botOf("B2")], waiting: [] } });
      if (op === "chat.read") answer({ ok: true, result: { botId: args.botId, more: false, running: null, lines: [lineOf(`l-${args.botId as string}`, `words of ${args.botId as string}`)] } });
    });
  }
  ops(op: string): Sent[] { return this.sent.filter((item) => item.op === op); }
  msgs(t: string): Array<Record<string, unknown>> { return this.told.filter((item) => item.t === t); }
}

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: 0 };

function mount(prepare: (host: Host) => void = () => undefined) {
  const root = document.createElement("div");
  document.body.append(root);
  const store = new PageStore(new MemoryKeyValue());
  store.savePairing(pairing);
  const host = new Host();
  prepare(host);
  let shown = true;
  const address: NonNullable<AppDeps["address"]> = { read: () => "", write: () => undefined };
  const app = new RemoteApp(root, {
    store, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => "", listGapMs: 0, readGapMs: 0, preloadDelayMs: 0,
    viewport: null, visible: () => shown, address, connect: (_pairing, connOptions) => { host.options = connOptions; return host as unknown as HostConnection; },
  });
  host.options.onChanged?.(null);
  return { app, root, host, show: (on: boolean) => { shown = on; if (on) app.resume(); else app.pause(); }, names: () => [...root.querySelectorAll(".bot")].map((item) => item.textContent) };
}

const settle = () => vi.advanceTimersByTimeAsync(20);
const chatText = (root: HTMLElement) => root.querySelector(".lines")!.textContent;
const push = (host: Host, frame: Record<string, unknown>) => host.options.onPush!(frame as never);
/** The `f` of the newest following of a part, from its read or its `follow`. */
const followed = (host: Host, part: "list" | "chat"): number => {
  const read = host.ops(part === "list" ? "bots.list" : "chat.read").map((item) => item.args.follow).filter(Boolean).at(-1) as number | undefined;
  const told = host.msgs("follow").filter((item) => item.part === part).map((item) => item.f as number).at(-1);
  return Math.max(read ?? 0, told ?? 0);
};

async function opened() {
  const made = mount();
  await settle();
  made.app.openChat("B1");
  await settle();
  return made;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); document.body.replaceChildren(); });

describe("remote v1 page: following", () => {
  it("reads with `follow`, then draws what is pushed and asks for nothing", async () => {
    const { app, root, host, names } = await opened();
    expect(host.ops("bots.list")[0]!.args.follow).toBeGreaterThan(0);
    expect(host.ops("chat.read").at(-1)!.args.follow).toBeGreaterThan(0);
    const reads = host.sent.length;
    push(host, { part: "chat", f: followed(host, "chat"), n: 1, head: { botId: "B1", more: false, running: null }, lines: [[0, 1], lineOf("l2", "a pushed line")] });
    push(host, { part: "list", f: followed(host, "list"), n: 1, head: { hostId: "H1", rev: 2 }, bots: [[1, 1], botOf("B3", { name: "gamma" })], waiting: [] });
    await settle();
    expect(chatText(root)).toContain("words of B1");
    expect(chatText(root)).toContain("a pushed line");
    // A phone draws the list when it is on screen.
    app.closeChat();
    expect(names().join(" ")).toContain("gamma");
    expect(names().join(" ")).not.toContain("B1");
    expect(host.msgs("got").map((item) => [item.part, item.n])).toEqual([["chat", 1], ["list", 1]]);
    // The computer's notice of the same change leads to no read.
    host.options.onChanged?.(["B1"]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(host.sent.slice(reads)).toEqual([]);
  });

  it("asks only whether it is current, once a minute", async () => {
    const { host } = await opened();
    const reads = host.sent.length;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(host.msgs("check").map((item) => item.part).sort()).toEqual(["chat", "list"]);
    expect(host.sent.slice(reads)).toEqual([]);
  });

  it("reads again when told to", async () => {
    const { host } = await opened();
    const lists = host.ops("bots.list").length, chats = host.ops("chat.read").length;
    push(host, { part: "list", f: followed(host, "list"), resync: true });
    push(host, { part: "chat", f: followed(host, "chat"), resync: true });
    await settle();
    expect(host.ops("bots.list").length).toBe(lists + 1);
    expect(host.ops("chat.read").length).toBe(chats + 1);
  });

  it("drops a push of an earlier following", async () => {
    const { app, root, host } = await opened();
    const old = followed(host, "chat");
    app.openChat("B2");
    await settle();
    expect(host.msgs("unfollow").map((item) => item.part)).toContain("chat");
    push(host, { part: "chat", f: old, n: 1, head: { botId: "B1", more: false, running: null }, lines: [lineOf("x", "from the chat left")] });
    await settle();
    expect(chatText(root)).not.toContain("from the chat left");
  });

  it("follows a chat it holds instead of reading it again", async () => {
    const { app, host } = await opened();
    app.openChat("B2");
    await settle();
    const reads = host.ops("chat.read").length;
    app.openChat("B1");
    await settle();
    expect(host.ops("chat.read").length).toBe(reads);
    expect(host.msgs("follow").at(-1)).toMatchObject({ part: "chat", botId: "B1", lines: [lineOf("l-B1", "").h] });
  });

  it("on a new connection says what it holds instead of reading it again", async () => {
    const { host } = await opened();
    const reads = host.sent.length;
    host.session++;
    host.options.onChanged?.(null);
    await settle();
    expect(host.sent.slice(reads)).toEqual([]);
    expect(host.msgs("follow").map((item) => item.part).sort()).toEqual(["chat", "list"]);
    expect(host.msgs("follow").find((item) => item.part === "list")!.bots).toEqual([botOf("B1").h, botOf("B2").h]);
  });

  it("follows nothing while hidden, and says what it holds when it is back", async () => {
    const { host, show } = await opened();
    show(false);
    expect(host.msgs("unfollow").map((item) => item.part).sort()).toEqual(["chat", "list"]);
    const reads = host.sent.length;
    show(true);
    await settle();
    expect(host.msgs("follow").map((item) => item.part).sort()).toEqual(["chat", "list"]);
    expect(host.sent.slice(reads)).toEqual([]);
  });

  it("ends a following whose read is answered after the page was hidden", async () => {
    const { host, show } = await opened();
    const real = host.call.bind(host);
    const release: Array<() => void> = [];
    host.call = (<T>(op: string, args: Record<string, unknown> = {}) => new Promise<CallResult<T>>((resolve) => { release.push(() => void real<T>(op, args).then(resolve)); })) as Host["call"];
    push(host, { part: "list", f: followed(host, "list"), resync: true });
    push(host, { part: "chat", f: followed(host, "chat"), resync: true });
    await settle();
    show(false);
    const before = host.msgs("unfollow").length;
    for (const answer of release.splice(0)) answer();
    await settle();
    expect(host.msgs("unfollow").slice(before).map((item) => item.part).sort()).toEqual(["chat", "list"]);
  });

  it("tells the connection it was away only after being hidden for a while", async () => {
    const { host, show } = await opened();
    show(false);
    await vi.advanceTimersByTimeAsync(6_000);
    show(true);
    expect(host.away.at(-1)).toBe(true);
    show(false);
    await vi.advanceTimersByTimeAsync(1_000);
    show(true);
    expect(host.away.at(-1)).toBe(false);
  });

  it("asks an older computer for nothing new and reads on each change, as before", async () => {
    const made = mount((host) => { host.push = false; });
    await settle();
    made.app.openChat("B1");
    await settle();
    expect(made.host.sent.every((item) => !("follow" in item.args))).toBe(true);
    const reads = made.host.sent.length;
    made.host.options.onChanged?.(["B1"]);
    await settle();
    expect(made.host.sent.slice(reads).map((item) => item.op).sort()).toEqual(["bots.list", "chat.read"]);
    expect(made.host.told).toEqual([]);
  });
});

/** The connection itself: what `ready` says, and what goes on the line. */
describe("remote v1 connection: a host that pushes", () => {
  class Socket {
    static last: Socket;
    readonly sent: string[] = [];
    private readonly listeners = new Map<string, (event: { data: string }) => void>();
    constructor() { Socket.last = this; }
    addEventListener(type: string, listener: (event: { data: string }) => void): void { this.listeners.set(type, listener); }
    send(data: string): void { this.sent.push(data); }
    close(): void {}
    hear(inner: object): void { this.listeners.get("message")!({ data: JSON.stringify({ t: "d", d: JSON.stringify(inner) }) }); }
  }
  afterEach(() => { vi.unstubAllGlobals(); });

  it("is told of following only when `ready` says push", () => {
    vi.stubGlobal("WebSocket", Socket);
    const conn = new LiveConnection(pairing, { url: "ws://relay.test/ws" });
    conn.start();
    const told = () => Socket.last.sent.filter((frame) => frame.includes("follow")).length;
    Socket.last.hear({ t: "ready", features: 2 });
    conn.tell({ t: "unfollow", part: "list" });
    expect([conn.push, told()]).toEqual([false, 0]);
    const session = conn.session;
    Socket.last.hear({ t: "ready", features: 2, push: true });
    conn.tell({ t: "unfollow", part: "list" });
    expect([conn.push, told(), conn.session - session]).toEqual([true, 1, 1]);
    conn.stop();
  });
});
