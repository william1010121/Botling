// @vitest-environment jsdom
// The Remote v1 page's engine pick (web-remote/src/engine-pick.ts): there only for a bot with two engines and an agent
// that says `answerWith`; a pick changes the computer's and every message carries the engine shown when it was written,
// also one written offline and one sent again. Scripted host; no network, no window.
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteApp } from "../../web-remote/src/app";
import type { Nav } from "../../web-remote/src/back";
import { HostConnection, type CallResult, type HostConnectionOptions, type Pairing } from "../../web-remote/src/client";
import { OfflineCache, type Backend, type Plan } from "../../web-remote/src/offline";
import { MemoryKeyValue, PageStore } from "../../web-remote/src/store";
import type { RemoteChat } from "../../src/remote/wire";

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: Date.UTC(2027, 5, 20, 12) };
const bot = { id: "B1", name: "alpha", role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, approvals: 0, problem: null, job: null, doing: null, workers: [] };
type Answer = NonNullable<RemoteChat["answer"]>;

const apps: RemoteApp[] = [];
/** The kept copies' storage (offline.ts), shared by a page and the one opened after it. */
class Memory implements Backend {
  readonly records = new Map<string, { meta: unknown; data?: string }>();
  async transact(plan: (metas: Map<string, unknown>) => Plan) {
    const change = plan(new Map([...this.records].map(([key, record]) => [key, structuredClone(record.meta)])));
    for (const key of change.remove ?? []) this.records.delete(key);
    for (const item of change.put ?? []) this.records.set(item.key, { meta: item.meta, data: item.data ?? this.records.get(item.key)?.data });
  }
  async data(keys: string[]) { return new Map(keys.map((key) => [key, this.records.get(key)?.data])); }
}

function mount(options: { able?: boolean; answer?: Answer | null; kept?: Memory; away?: boolean } = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const store = new PageStore(new MemoryKeyValue());
  store.savePairing(pairing);
  let pop: () => void = () => undefined;
  const nav: Nav = { push: () => undefined, back: () => { queueMicrotask(() => pop()); }, onPop: (run) => { pop = run; } };
  const host = {
    answer: (options.answer === undefined ? { engines: ["claude", "codex", "agy"], to: "claude" } : options.answer) as Answer | null,
    able: options.able !== false, online: true,
    picks: [] as unknown[], sent: [] as Array<Record<string, unknown>>,
    refuse: null as null | string,
  };
  if (options.away) host.online = false;
  const offline = options.kept ? new OfflineCache(options.kept, { delayMs: 60_000 }) : undefined;
  let wire!: HostConnectionOptions;
  const app = new RemoteApp(root, {
    store, nav, ...(offline ? { offline } : {}), url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => "", listGapMs: 0, readGapMs: 0, viewport: null, visible: () => true, frame: (run) => run(), version: "v-test",
    connect: (_pairing, connOptions: HostConnectionOptions) => {
      wire = connOptions;
      return {
        features: 1,
        reads: true,
        get answerWith() { return host.online && host.able; },
        start() { if (!host.online) { connOptions.onState?.("offline"); return; } connOptions.onState?.("live"); connOptions.onChanged?.(null); },
        stop() {}, resume() {},
        call(op: string, args: Record<string, unknown>): Promise<CallResult> {
          if (!host.online) return Promise.resolve({ ok: false, error: { code: "offline", message: "" } });
          if (op === "bots.list") return Promise.resolve({ ok: true, result: { bots: [bot], waiting: [] } });
          if (op === "chat.read") return Promise.resolve({ ok: true, result: { botId: "B1", more: false, running: null, lines: [], ...(host.answer ? { answer: { ...host.answer } } : {}) } });
          if (op === "chat.send") {
            host.sent.push(args);
            if (host.refuse) return Promise.resolve({ ok: false, error: { code: host.refuse, message: "" } });
            return Promise.resolve({ ok: true, result: { key: args.key, state: "done", messageId: "m1" } });
          }
          if (op === "bot.answer") {
            host.picks.push(args);
            host.answer = { ...host.answer!, to: args.engine as Answer["to"] };
            return Promise.resolve({ ok: true, result: { botId: "B1" } });
          }
          return Promise.resolve({ ok: false, error: { code: "not_found", message: "" } });
        },
      } as unknown as HostConnection;
    },
  });
  apps.push(app);
  const el = <T extends Element = HTMLElement>(query: string) => root.querySelector<T & HTMLElement>(query)!;
  return {
    root, host, app, el, store, offline,
    button: () => el<HTMLButtonElement>(".pick-btn"),
    rows: () => [...root.querySelectorAll<HTMLButtonElement>(".pick-row")],
    shown: () => el(".pick-btn svg")?.getAttribute("data-engine"),
    pick: (engine: string) => { el<HTMLButtonElement>(".pick-btn").click(); el<HTMLButtonElement>(`.pick-row[data-key="${engine}"]`).click(); },
    write: (text: string) => { el<HTMLTextAreaElement>(".composer-input").value = text; el<HTMLButtonElement>(".composer .send").click(); },
    state: (state: "live" | "offline") => { host.online = state === "live"; wire.onState?.(state); },
    notice: () => wire.onChanged?.(null),
  };
}

async function until(check: () => unknown, what = "condition"): Promise<void> {
  for (let i = 0; i < 400; i++) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
  throw new Error(`timed out: ${what}`);
}

async function open(options: Parameters<typeof mount>[0] = {}) {
  const world = mount(options);
  await until(() => world.el(".bot"), "the list");
  world.app.openChat("B1");
  await until(() => world.el(".composer-input") && (!world.host.answer || !world.host.able || world.shown()), "the chat");
  return world;
}

afterEach(() => { for (const app of apps.splice(0)) app.pause(); document.body.replaceChildren(); });

describe("remote v1 page: choosing the engine", () => {
  it("shows the current engine and lists the bot's, the current one ticked", async () => {
    const world = await open();
    expect(world.shown()).toBe("claude");
    world.button().click();
    expect(world.rows().map((row) => [row.dataset.key, row.textContent, row.getAttribute("aria-checked")])).toEqual([
      ["claude", expect.stringContaining("Claude"), "true"], ["codex", expect.stringContaining("Codex"), "false"], ["agy", expect.stringContaining("Antigravity"), "false"],
    ]);
  });

  it("has no button for a bot with one engine, and none with an older agent, whose messages carry no engine", async () => {
    const one = await open({ answer: null });
    expect(one.el(".pick-engine").hidden).toBe(true);
    const old = await open({ able: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(old.el(".pick-engine").hidden).toBe(true);
    old.write("hello");
    await until(() => old.host.sent.length === 1, "sent");
    expect(old.host.sent[0]).not.toHaveProperty("to");
  });

  it("changes the computer's pick from the value shown and sends the next message with it", async () => {
    const world = await open();
    world.pick("agy");
    expect(world.shown()).toBe("agy");
    await until(() => world.host.picks.length === 1 && world.button().getAttribute("aria-busy") === "false", "picked");
    expect(world.host.picks).toEqual([{ botId: "B1", engine: "agy", was: "claude" }]);
    world.write("hello");
    await until(() => world.host.sent.length === 1, "sent");
    expect(world.host.sent[0]).toMatchObject({ text: "hello", to: "agy" });
  });

  it("follows a pick made on the computer", async () => {
    const world = await open();
    world.host.answer = { ...world.host.answer!, to: "codex" };
    world.notice();
    await until(() => world.shown() === "codex", "codex");
    expect(world.host.picks).toEqual([]);
  });

  it("keeps a message written offline for its engine, though the computer's pick changed meanwhile", async () => {
    const world = await open();
    world.state("offline");
    expect(world.button().disabled).toBe(true);
    world.write("later");
    world.host.answer = { ...world.host.answer!, to: "codex" };
    expect(world.host.sent).toEqual([]);
    world.state("live");
    await until(() => world.host.sent.length === 1, "sent");
    expect(world.host.sent[0]).toMatchObject({ text: "later", to: "claude" });
  });

  it("opened with no network, shows the kept chat's engine and writes messages for it; a copy from before has none", async () => {
    const kept = new Memory();
    const first = await open({ kept, answer: { engines: ["claude", "codex"], to: "codex" } });
    await first.offline!.flush();
    first.app.pause();
    document.body.replaceChildren();

    const world = mount({ kept, away: true });
    await until(() => world.el(".bot"), "the kept list");
    world.app.openChat("B1");
    await until(() => world.shown() === "codex", "the kept engine");
    expect(world.button().disabled).toBe(true);
    world.write("later");
    await until(() => world.el(".out-state"), "waiting");
    world.state("live");
    await until(() => world.host.sent.length === 1, "sent");
    expect(world.host.sent[0]).toMatchObject({ text: "later", to: "codex" });
    world.app.pause();
    document.body.replaceChildren();
    await world.offline!.flush(); // nothing of that page is still to be written under the copies changed below

    // As an older page stored it, or damaged: the chat is still shown, without a pick.
    for (const answer of [undefined, { engines: ["claude"], to: "codex" }, { engines: "codex", to: "codex" }, { engines: ["gpt"], to: "gpt" }]) {
      for (const record of kept.records.values()) {
        const data = record.data ? JSON.parse(record.data) as Record<string, unknown> : null;
        if (data?.lines) record.data = JSON.stringify({ ...data, answer });
      }
      const chats = (await new OfflineCache(kept).load([pairing])).get("H1")!.chats;
      expect(chats.map((item) => item.botId)).toEqual(["B1"]);
      expect(chats[0]!.chat, JSON.stringify(answer)).not.toHaveProperty("answer");
    }
  });

  it("takes no engine from an agent whose ready does not say it can", () => {
    const sockets: Array<Record<string, (event: { data: string }) => void>> = [];
    vi.stubGlobal("WebSocket", class {
      static readonly OPEN = 1;
      readyState = 1;
      private readonly listeners: Record<string, (event: { data: string }) => void> = {};
      constructor() { sockets.push(this.listeners); }
      addEventListener(type: string, run: (event: { data: string }) => void) { this.listeners[type] = run; }
      send() {}
      close() {}
    });
    const connection = new HostConnection(pairing, { url: "ws://relay.test/ws" });
    try {
      connection.start();
      const ready = (more: object) => sockets[0]!.message!({ data: JSON.stringify({ t: "d", d: JSON.stringify({ t: "ready", ...more }) }) });
      ready({ prefs: true });
      expect(connection.connState).toBe("live");
      expect(connection.answerWith).toBe(false);
      ready({ prefs: true, answerWith: true });
      expect(connection.answerWith).toBe(true);
    } finally { connection.stop(); vi.unstubAllGlobals(); }
  });

  it("holds a waiting message with an engine back from an older agent", async () => {
    const world = await open();
    world.state("offline");
    world.write("later");
    world.host.able = false;
    world.state("live");
    await until(() => world.el(".out-state")?.textContent?.includes("choose the engine"), "held");
    // The words show before the queue has run: it gets its turn first.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(world.host.sent).toEqual([]);
  });

  it("sends a refused message again to the same engine", async () => {
    const world = await open();
    world.host.refuse = "forbidden";
    world.write("hello");
    await until(() => world.el(".line.failed"), "refused");
    world.host.refuse = null;
    world.host.answer = { ...world.host.answer!, to: "agy" };
    world.notice();
    await until(() => world.shown() === "agy", "agy");
    world.el<HTMLButtonElement>(".line.failed .out-btn").click();
    await until(() => world.host.sent.length === 2, "again");
    expect(world.host.sent.map((args) => args.to)).toEqual(["claude", "claude"]);
  });

  it("sends a message refused for an engine turned off again to the one shown, or to none when one engine is left", async () => {
    for (const [left, to] of [[{ engines: ["codex", "agy"], to: "agy" }, "agy"], [null, undefined]] as const) {
      const world = await open();
      world.host.refuse = "engine_off";
      world.write("hello");
      await until(() => world.el(".line.failed"), "refused");
      world.host.refuse = null;
      world.host.answer = left as Answer | null;
      world.notice();
      await until(() => (left ? world.shown() === "agy" : world.el(".pick-engine").hidden), "read again");
      world.el<HTMLButtonElement>(".line.failed .out-btn").click();
      await until(() => world.host.sent.length === 2, "again");
      expect(world.host.sent[1]!.to).toBe(to);
      world.app.pause();
      document.body.replaceChildren();
    }
  });
});
