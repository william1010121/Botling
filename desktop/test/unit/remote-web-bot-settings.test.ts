// @vitest-environment jsdom
// The Remote v1 page's settings of one bot (web-remote/src/bot-settings.ts): opened from the bot's name; an older agent
// keeps the old header; a change sends what the page showed; `changed` and unclear results show the computer's value;
// nothing is sent while offline or while a change is out. Scripted host and a fake history; no network, no window.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteApp } from "../../web-remote/src/app";
import type { Nav } from "../../web-remote/src/back";
import type { CallResult, HostConnection, HostConnectionOptions, Pairing } from "../../web-remote/src/client";
import { MemoryKeyValue, PageStore } from "../../web-remote/src/store";
import type { RemoteBotSettings } from "../../src/remote/wire";
import { until } from "../helpers";
import { gate } from "../remote-fakes";

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: Date.UTC(2027, 5, 20, 12) };
const bot = { id: "B1", name: "alpha", role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, approvals: 0, problem: null, job: null, doing: null, workers: [] };

const computer = (): RemoteBotSettings => ({
  botId: "B1",
  engines: [
    { engine: "codex", models: [{ id: "gpt-a", name: "GPT A" }, { id: "gpt-b", name: "GPT B" }], model: "gpt-a", effort: { value: null, levels: ["low", "high"] }, workerModel: null, workerEffort: { value: "high", levels: ["low", "high"] } },
    { engine: "claude", models: [{ id: "opus", name: "Opus" }], model: null, effort: { value: null, levels: ["low"] }, routed: { engine: "codex", name: "GPT B" } },
  ],
  list: { pinned: false, idle: false },
});

const apps: RemoteApp[] = [];
function mount(options: { prefs?: boolean } = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const store = new PageStore(new MemoryKeyValue());
  store.savePairing(pairing);
  let pop: () => void = () => undefined;
  const nav: Nav = { push: () => undefined, back: () => { queueMicrotask(() => pop()); }, onPop: (run) => { pop = run; } };
  const host = { state: computer(), calls: [] as Array<{ op: string; args: Record<string, unknown> }>, answer: null as null | (() => Promise<CallResult>), online: true, hold: null as null | ReturnType<typeof gate>,
    reads: 0, refuse: null as null | "not_found" | "revoked",
    unread: 0, lines: [] as Array<Record<string, unknown>>, marked: [] as Array<Record<string, unknown>> };
  let wire!: HostConnectionOptions;
  const app = new RemoteApp(root, {
    store, nav, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => "", listGapMs: 0, readGapMs: 0, viewport: null, visible: () => true, frame: (run) => run(), version: "v-test",
    connect: (_pairing, connOptions: HostConnectionOptions) => {
      wire = connOptions;
      return {
        features: 1,
        reads: true,
        get prefs() { return host.online && options.prefs !== false; },
        start() { connOptions.onState?.("live"); connOptions.onChanged?.(null); },
        stop() {}, resume() {},
        call(op: string, args: Record<string, unknown>): Promise<CallResult> {
          if (op === "bots.list") return Promise.resolve({ ok: true, result: { bots: [{ ...bot, unread: host.unread }], waiting: [] } });
          if (op === "chat.read") return Promise.resolve({ ok: true, result: { botId: "B1", more: false, running: null, lines: structuredClone(host.lines) } });
          if (op === "chat.markRead") { host.marked.push(args); return Promise.resolve({ ok: true, result: {} }); }
          if (op === "bot.settings") { host.reads++; return (host.hold?.wait ?? Promise.resolve()).then((): CallResult => host.refuse ? { ok: false, error: { code: host.refuse, message: "" } } : { ok: true, result: structuredClone(host.state) }); }
          if (op.startsWith("bot.")) { host.calls.push({ op, args }); return host.answer ? host.answer() : Promise.resolve({ ok: true, result: { botId: "B1" } }); }
          return Promise.resolve({ ok: false, error: { code: "not_found", message: "" } });
        },
      } as unknown as HostConnection;
    },
  });
  apps.push(app);
  const el = <T extends Element = HTMLElement>(query: string) => root.querySelector<T & HTMLElement>(query)!;
  const page = () => el(".bot-settings");
  const select = (engine: string, field: string) => el<HTMLSelectElement>(`select[data-engine="${engine}"][data-field="${field}"]`);
  const choose = (engine: string, field: string, value: string) => { const menu = select(engine, field); menu.value = value; menu.dispatchEvent(new Event("change")); };
  const online = (live: boolean) => { host.online = live; wire.onState?.(live ? "live" : "offline"); if (live) wire.onChanged?.(null); };
  return { app, root, el, page, select, choose, host, online, changed: () => wire.onChanged?.(["B1"]), back: () => pop() };
}
// CS-08: zero timers only drain what is already queued (the scripted host answers at once).
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
async function opened(options: { prefs?: boolean } = {}) {
  const page = mount(options);
  await flush();
  page.app.openChat("B1");
  await flush();
  page.el(".chat-who").click();
  await flush();
  return page;
}

afterEach(() => {
  for (const app of apps.splice(0)) app.pause();
  document.body.replaceChildren();
});

describe("remote v1 bot settings page", () => {
  it("leaves the header as it was for an older agent: the name goes back to the list", async () => {
    const { el, page, host } = await opened({ prefs: false });
    expect(page().hidden).toBe(true);
    expect(el(".app").classList.contains("chat-open")).toBe(false);
    expect(host.calls).toEqual([]);
  });

  it("opens from the name with each engine's rows, the primary first and marked, a routed worker model not a menu", async () => {
    const { el, page, select } = await opened();
    expect(page().hidden).toBe(false);
    expect([...page().querySelectorAll(".bot-engine")].map((group) => group.getAttribute("data-engine"))).toEqual(["codex", "claude"]);
    expect(el('.bot-engine[data-engine="codex"] .bot-primary')).toBeTruthy();
    expect(el('.bot-engine[data-engine="claude"] .bot-primary')).toBeNull();
    expect([select("codex", "model").value, select("codex", "effort").value, select("codex", "workerEffort").value]).toEqual(["gpt-a", "", "high"]);
    expect(select("claude", "workerModel")).toBeNull();
    expect(el(".bot-routed").textContent).toContain("GPT B");
    expect(page().querySelectorAll('[role="switch"]')).toHaveLength(2);
    // Escape, as the settings page: back to the chat.
    page().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(page().hidden).toBe(true);
    expect(el(".app").classList.contains("chat-open")).toBe(true);
  });

  it("sends the choice with what it showed, then shows what the computer holds", async () => {
    const { host, select, choose, el } = await opened();
    host.answer = async () => { host.state.engines[0]!.model = "gpt-b"; return { ok: true, result: { botId: "B1" } }; };
    choose("codex", "model", "gpt-b");
    await flush();
    expect(host.calls).toEqual([{ op: "bot.configure", args: { botId: "B1", engine: "codex", field: "model", value: "gpt-b", was: "gpt-a" } }]);
    expect(select("codex", "model").value).toBe("gpt-b");
    host.answer = null;
    choose("codex", "effort", "low");
    await flush();
    expect(host.calls[1]!.args).toMatchObject({ field: "effort", value: "low", was: null });
    // The computer still says the default: so does the page.
    expect(select("codex", "effort").value).toBe("");
    el(".bot-pin").click();
    await flush();
    expect(host.calls[2]).toEqual({ op: "bot.pin", args: { botId: "B1", value: true, was: false } });
  });

  it("says it was just changed on the computer, or that the outcome is unclear, and shows the computer's value", async () => {
    for (const [code, words] of [["changed", "Just changed on the computer"], ["unconfirmed", "Not sure it changed"], ["forbidden", "Not changed"]] as const) {
      const { host, select, choose, page } = await opened();
      host.answer = async () => { host.state.engines[0]!.model = "gpt-b"; return { ok: false, error: { code, message: "" } }; };
      choose("codex", "model", "");
      await flush();
      expect(page().querySelector(".bot-status")!.textContent, code).toContain(words);
      expect(select("codex", "model").value, code).toBe("gpt-b");
      for (const app of apps.splice(0)) app.pause();
      document.body.replaceChildren();
    }
  });

  it("opens with what it last showed, locked until read, and keeps nothing of a removed computer", async () => {
    const { host, el, select, page, app } = await opened();
    page().querySelector<HTMLButtonElement>(".set-back")!.click();
    await flush();
    host.hold = gate();
    el(".chat-who").click();
    expect(select("codex", "model").value).toBe("gpt-a");
    expect([select("codex", "model").disabled, el<HTMLButtonElement>(".bot-pin").disabled]).toEqual([true, true]);
    host.hold.open();
    await flush();
    expect(select("codex", "model").disabled).toBe(false);
    app.removeHost("H1");
    expect((app as unknown as { botPage: { last: Map<string, unknown> } }).botPage.last.size).toBe(0);
  });

  it("keeps nothing of a bot the computer says is not this device's", async () => {
    const { host, el, page, app } = await opened();
    page().querySelector<HTMLButtonElement>(".set-back")!.click();
    await flush();
    host.refuse = "not_found";
    el(".chat-who").click();
    await flush();
    expect(page().querySelectorAll("select")).toHaveLength(0);
    expect((app as unknown as { botPage: { last: Map<string, unknown> } }).botPage.last.size).toBe(0);
  });

  it("stops reading again when a list never comes", async () => {
    const { host, changed } = await opened();
    Object.assign(host.state.engines[0]!, { models: [], noModels: true, loading: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const before = host.reads;
      changed();
      await vi.advanceTimersByTimeAsync(120_000);
      // The notice's read and at most 40 more.
      expect(host.reads - before).toBe(41);
    } finally { vi.useRealTimers(); }
  });

  it("reads again while a list is still out, its menus locked and the names it had kept", async () => {
    const { host, page, select, changed } = await opened();
    const whole = structuredClone(host.state);
    Object.assign(host.state.engines[0]!, { models: [], noModels: true, loading: true });
    changed();
    await flush();
    expect([...select("codex", "model").options].map((option) => option.textContent)).toContain("GPT A");
    expect([select("codex", "model").disabled, select("codex", "effort").disabled, select("claude", "model").disabled]).toEqual([true, true, false]);
    expect(page().textContent).toContain("Loading");
    host.state = whole;
    await until(() => !select("codex", "model").disabled);
    expect(page().textContent).not.toContain("Loading");
  });

  it("takes one change at a time", async () => {
    const { host, el, select } = await opened();
    let done: (answer: CallResult) => void = () => undefined;
    host.answer = () => new Promise((resolve) => { done = resolve; });
    el(".bot-pin").click();
    expect(el(".bot-pin").getAttribute("aria-checked")).toBe("true");
    expect([el<HTMLButtonElement>(".bot-pin").disabled, el<HTMLButtonElement>(".bot-idle").disabled, select("codex", "model").disabled]).toEqual([true, true, true]);
    el(".bot-pin").click();
    el(".bot-idle").click();
    expect(host.calls).toHaveLength(1);
    host.state.list = { pinned: false, idle: true };
    done({ ok: true, result: { botId: "B1" } });
    await flush();
    // Idle: no pin, as on the Mac.
    expect([el(".bot-pin").getAttribute("aria-checked"), el(".bot-idle").getAttribute("aria-checked")]).toEqual(["false", "true"]);
    expect([el<HTMLButtonElement>(".bot-pin").disabled, el<HTMLButtonElement>(".bot-idle").disabled]).toEqual([true, false]);
  });

  it("changes nothing while offline, sends nothing later, and reads again once live", async () => {
    const { host, el, select, online, page, choose, changed } = await opened();
    online(false);
    expect(page().textContent).toContain("Offline");
    expect([select("codex", "model").disabled, el<HTMLButtonElement>(".bot-pin").disabled]).toEqual([true, true]);
    el(".bot-pin").click();
    choose("codex", "model", "gpt-b");
    await flush();
    host.state.list = { pinned: true, idle: false };
    online(true);
    await flush();
    expect(host.calls).toEqual([]);
    expect(el(".bot-pin").getAttribute("aria-checked")).toBe("true");
    expect(select("codex", "model").disabled).toBe(false);
    // A change on the computer shows on the open page.
    host.state.engines[0]!.model = "gpt-b";
    changed();
    await flush();
    expect(select("codex", "model").value).toBe("gpt-b");
  });

  it("closes with the system's back and with the chat", async () => {
    const first = await opened();
    first.back();
    expect(first.page().hidden).toBe(true);
    expect(first.el(".app").classList.contains("chat-open")).toBe(true);
    first.el(".chat-who").click();
    await flush();
    first.app.closeChat();
    expect(first.page().hidden).toBe(true);
  });

  it("never covers the page's own settings: they open over it, and its name opens nothing under them", async () => {
    const { app, el, page, root } = await opened();
    const css = readFileSync(join(__dirname, "../../web-remote/remote.css"), "utf8");
    const layer = (selector: string) => Number(new RegExp(`^${selector.replace(/\./g, "\\.")} \\{[^}]*z-index: (\\d+)`, "m").exec(css)![1]);
    expect(layer(".settings.bot-settings")).toBeLessThan(layer(".settings"));
    expect(root.querySelector(".settings.bot-settings")).toBe(page());
    // Wide screens keep the header (and its computer menu) while the settings page is over the chat.
    page().querySelector<HTMLButtonElement>(".set-back")!.click();
    await flush();
    (app as unknown as { settings: { show(): void } }).settings.show();
    await flush();
    el(".chat-who").click();
    await flush();
    expect(page().hidden).toBe(true);
  });

  it("sends nothing for a choice made while one is out, also one the disabled menu still reports", async () => {
    const { choose, select, host } = await opened();
    host.answer = () => new Promise<CallResult>(() => undefined);
    choose("codex", "model", "gpt-b");
    await flush();
    expect(select("codex", "model").disabled).toBe(true);
    choose("codex", "model", "gpt-a");
    await flush();
    expect(host.calls).toHaveLength(1);
  });

  it("goes before the pinned widgets open or close from the header a wide screen keeps", async () => {
    const { app, el, page } = await opened();
    const panel = app as unknown as { openWidgets(): void; closeWidgets(): void; widgets: { open: boolean } };
    panel.openWidgets();
    await flush();
    expect([page().hidden, panel.widgets.open]).toEqual([true, false]);
    el(".chat-who").click();
    await flush();
    panel.closeWidgets();
    await flush();
    expect(page().hidden).toBe(true);
  });

  it("does not mark the chat it covers read, and marks it on the way back", async () => {
    const { app, el, host, changed } = await opened();
    host.unread = 1;
    host.lines.push({ id: "a1", role: "bot", text: "new", time: "", state: "done", cut: false });
    changed();
    await flush();
    await app.loadHost(app.hosts.get("H1")!);
    await flush();
    expect(el("[data-line='a1']")).not.toBeNull();
    expect(host.marked).toEqual([]);
    el(".bot-settings .set-back").click();
    await flush();
    expect(host.marked).toEqual([{ botId: "B1", through: "a1" }]);
  });
});
