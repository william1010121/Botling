// @vitest-environment jsdom
// The Remote v1 page's engine pick (web-remote/src/engine-pick.ts): there only for a bot with two engines and an agent
// that says `answerWith`; a pick changes the computer's and every message carries the engine shown when it was written,
// also one written offline and one sent again. Scripted host; no network, no window.
import { afterEach, describe, expect, it } from "vitest";
import { RemoteApp } from "../../web-remote/src/app";
import type { Nav } from "../../web-remote/src/back";
import type { CallResult, HostConnection, HostConnectionOptions, Pairing } from "../../web-remote/src/client";
import { MemoryKeyValue, PageStore } from "../../web-remote/src/store";
import type { RemoteChat } from "../../src/remote/wire";

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: Date.UTC(2027, 5, 20, 12) };
const bot = { id: "B1", name: "alpha", role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, approvals: 0, problem: null, job: null, doing: null, workers: [] };
type Answer = NonNullable<RemoteChat["answer"]>;

const apps: RemoteApp[] = [];
function mount(options: { able?: boolean; answer?: Answer | null } = {}) {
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
  let wire!: HostConnectionOptions;
  const app = new RemoteApp(root, {
    store, nav, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => "", listGapMs: 0, readGapMs: 0, viewport: null, visible: () => true, frame: (run) => run(), version: "v-test",
    connect: (_pairing, connOptions: HostConnectionOptions) => {
      wire = connOptions;
      return {
        features: 1,
        reads: true,
        get answerWith() { return host.online && host.able; },
        start() { connOptions.onState?.("live"); connOptions.onChanged?.(null); },
        stop() {}, resume() {},
        call(op: string, args: Record<string, unknown>): Promise<CallResult> {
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
    root, host, app, el, store,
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

  it("holds a waiting message with an engine back from an older agent", async () => {
    const world = await open();
    world.state("offline");
    world.write("later");
    world.host.able = false;
    world.state("live");
    await until(() => world.el(".out-state")?.textContent?.includes("choose the engine"), "held");
    expect(world.host.sent).toEqual([]);
  });

  it("sends a refused message again to the same engine", async () => {
    const world = await open();
    world.host.refuse = "engine_off";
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
});
