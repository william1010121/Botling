// @vitest-environment jsdom
// The Remote v1 page's settings (web-remote/src/settings.ts): this phone only. Stored choices, their defaults and bad
// values; the look on the document and in chart cards; clearing the saved chats keeps pairings, drafts and messages not
// sent; the system's back comes out one level at a time; the update check says what happened. Scripted host, in-memory
// storage and a fake history; no real network, no window.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RemoteApp, type AppDeps, type RemoteChat } from "../../web-remote/src/app";
import { ChatHistory, type Nav } from "../../web-remote/src/back";
import type { CallResult, HostConnection, HostConnectionOptions, Pairing } from "../../web-remote/src/client";
import { OfflineCache, type Backend, type Plan } from "../../web-remote/src/offline";
import { themedChart } from "../../web-remote/src/render-card";
import { applyLook } from "../../web-remote/src/settings";
import { MemoryKeyValue, PageStore } from "../../web-remote/src/store";
import { CHECK_MS, keepPageCurrent } from "../../web-remote/src/update";

class Memory implements Backend {
  meta = new Map<string, unknown>();
  body = new Map<string, unknown>();
  broken = false;
  async transact(plan: (metas: Map<string, unknown>) => Plan): Promise<void> {
    if (this.broken) throw new Error("UnknownError");
    const { put = [], remove = [] } = plan(new Map(this.meta));
    for (const key of remove) { this.meta.delete(key); this.body.delete(key); }
    for (const item of put) { this.meta.set(item.key, item.meta); if (item.data !== undefined) this.body.set(item.key, item.data); }
  }
  async data(keys: string[]): Promise<Map<string, unknown>> { return new Map(keys.map((key) => [key, this.body.get(key)])); }
  get kept(): string[] { return [...this.meta.keys()].filter((key) => !key.startsWith("X:")).sort(); }
}

/** The browser's history: entries with their depth; a `back` pops at once. */
class FakeNav implements Nav {
  entries: number[] = [0];
  onChat?: () => boolean | number;
  private pop: () => void = () => undefined;
  push(depth = 1): void { this.entries.push(depth); }
  back(steps = 1): void { this.entries.splice(this.entries.length - steps, steps); this.pop(); }
  onPop(run: () => void): void { this.pop = run; }
  get depth(): number { return this.entries.length - 1; }
}

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: Date.UTC(2027, 5, 20, 12) };
const owner = { hostId: "H1", deviceId: "d1" };
const bot = { id: "B1", name: "alpha", role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, approvals: 0, problem: null, job: null, doing: null, workers: [] };
const CHART = "a".repeat(64);
const DOC = "<!doctype html><style>:root{--bg:#FFFFFF}</style><style>.mine{}</style><p>chart</p>";
const chat: RemoteChat = { botId: "B1", more: false, running: null, lines: [{ id: "m1", role: "bot", text: "kept words", time: "", state: "done", cut: false, renders: [{ id: CHART, title: "Chart", height: 200 }] }] };

interface Options { pairings?: Pairing[]; nav?: Nav; offline?: OfflineCache; kv?: MemoryKeyValue; live?: boolean; confirm?: (text: string) => boolean; pair?: AppDeps["pair"]; checkUpdate?: AppDeps["checkUpdate"] }
const apps: RemoteApp[] = [];
function mount(options: Options = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const kv = options.kv ?? new MemoryKeyValue();
  const store = new PageStore(kv);
  if (!options.kv) for (const item of options.pairings ?? [pairing]) store.savePairing(item);
  const app = new RemoteApp(root, {
    store, url: "ws://relay.test/ws", pair: options.pair ?? (async () => pairing), takeFragment: () => "", listGapMs: 0, readGapMs: 0, viewport: null, visible: () => true, frame: (run) => run(), version: "v-test",
    ...(options.nav ? { nav: options.nav } : {}),
    ...(options.offline ? { offline: options.offline } : {}),
    ...(options.confirm ? { confirm: options.confirm } : {}),
    ...(options.checkUpdate ? { checkUpdate: options.checkUpdate } : {}),
    connect: (_pairing, connOptions: HostConnectionOptions) => ({
      features: 1,
      start() { if (options.live === false) return; connOptions.onState?.("live"); connOptions.onChanged?.(null); },
      stop() {}, resume() {},
      call(op: string): Promise<CallResult> {
        if (options.live === false) return new Promise(() => undefined);
        const result = op === "bots.list" ? { bots: [bot], waiting: [] } : op === "chat.read" ? chat : op === "render.get" ? { botId: "B1", id: CHART, html: DOC } : null;
        return result ? Promise.resolve({ ok: true, result }) : Promise.resolve({ ok: false, error: { code: "not_found", message: "" } });
      },
    }) as unknown as HostConnection,
  });
  apps.push(app);
  const el = <T extends Element = HTMLElement>(query: string) => root.querySelector<T & HTMLElement>(query)!;
  const settings = () => { el(".host-chip").click(); el(".menu-settings").click(); };
  const choose = (query: string, value: string) => { const select = el<HTMLSelectElement>(query); select.value = value; select.dispatchEvent(new Event("change")); };
  return { app, root, store, kv, el, settings, choose };
}
// CS-08: a zero timer only drains what is already queued (the scripted host answers at once).
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const theme = () => document.documentElement.dataset.theme;
const scale = () => document.documentElement.style.getPropertyValue("--chat-scale");

/** The window becomes wide: the host button (and so the gear row) is there beside an open chat too. */
function widen(app: RemoteApp): void {
  window.matchMedia = ((text: string) => ({ matches: text.includes("min-width"), addEventListener: () => undefined })) as never;
  app.render();
}

function system(light: boolean): { turn(light: boolean): void } {
  let change: () => void = () => undefined;
  const query = { matches: light, addEventListener: (_type: string, run: () => void) => { change = run; } };
  vi.stubGlobal("matchMedia", (text: string) => text.includes("prefers-color-scheme") ? query : { matches: false, addEventListener: () => undefined });
  window.matchMedia = globalThis.matchMedia;
  return { turn: (next) => { query.matches = next; change(); } };
}

afterEach(() => {
  for (const app of apps.splice(0)) app.pause();
  document.body.replaceChildren();
  document.head.replaceChildren();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "matchMedia");
  Reflect.deleteProperty(navigator, "serviceWorker");
});

describe("remote v1 settings: stored choices", () => {
  it("defaults to the phone's theme and the standard size, also for bad stored values", () => {
    const kv = new MemoryKeyValue();
    const store = new PageStore(kv);
    const usual = { theme: "system", textSize: "standard" };
    expect(store.prefs()).toEqual(usual);
    for (const bad of ["{", "null", "7", "\"dark\"", "[]", "{\"theme\":\"sepia\",\"textSize\":99}", "{\"theme\":[\"dark\"],\"textSize\":\"__proto__\"}"]) {
      kv.setItem("botling-remote.v1.prefs", bad);
      expect(store.prefs(), bad).toEqual(usual);
    }
    kv.setItem("botling-remote.v1.prefs", "{\"theme\":\"light\",\"textSize\":\"huge\"}");
    expect(store.prefs()).toEqual({ theme: "light", textSize: "standard" });
    expect(store.setPrefs({ theme: "dark", textSize: "large" })).toBe(true);
    expect(new PageStore(kv).prefs()).toEqual({ theme: "dark", textSize: "large" });
    // Removing a computer leaves the choices.
    store.removePairing("H1");
    expect(store.prefs().theme).toBe("dark");
  });

  it("applies a choice at once and keeps it for the next opening; storage that refuses changes nothing else", () => {
    system(false);
    const first = mount();
    first.settings();
    first.choose(".set-theme", "light");
    first.choose(".set-text-size", "large");
    expect([theme(), scale()]).toEqual(["light", "1.1875"]);
    expect(first.el<HTMLSelectElement>(".set-theme").value).toBe("light");
    document.documentElement.removeAttribute("data-theme");
    mount({ kv: first.kv });
    expect([theme(), scale()]).toEqual(["light", "1.1875"]);
    first.kv.setItem = () => { throw new Error("QuotaExceededError"); };
    first.choose(".set-theme", "dark");
    expect(theme()).toBe("dark");
  });

  it("follows the phone only while the choice is System, and sets the browser's bar colour", () => {
    for (const media of ["(prefers-color-scheme: dark)", "(prefers-color-scheme: light)"]) {
      const meta = document.createElement("meta");
      meta.name = "theme-color";
      meta.setAttribute("media", media);
      document.head.append(meta);
    }
    const bars = () => [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map((meta) => meta.content);
    const phone = system(false);
    const { settings, choose } = mount();
    expect([theme(), bars()]).toEqual(["dark", ["#0A0A0A", "#FCFCFC"]]);
    phone.turn(true);
    expect(theme()).toBe("light");
    settings();
    choose(".set-theme", "dark");
    expect([theme(), bars()]).toEqual(["dark", ["#0A0A0A", "#0A0A0A"]]);
    phone.turn(false);
    phone.turn(true);
    expect(theme()).toBe("dark");
    applyLook({ theme: "light", textSize: "small" });
    expect([theme(), scale(), bars()]).toEqual(["light", "0.875", ["#FCFCFC", "#FCFCFC"]]);
  });

  it("never sizes a chat field under 16px, and takes the light colours from the chosen theme alone", () => {
    const css = readFileSync(join(__dirname, "../../web-remote/remote.css"), "utf8");
    for (const field of [".composer-input", ".other-input"]) {
      const rules = [...css.matchAll(new RegExp(`^\\s*\\${field} \\{[^}]*\\}`, "gm"))].map((match) => match[0]).filter((rule) => rule.includes("font-size"));
      expect(rules.length, field).toBeGreaterThan(0);
      for (const rule of rules) expect(rule).toContain("font-size: max(16px, calc(16px * var(--chat-scale, 1)))");
    }
    expect(css).toContain(':root[data-theme="light"] {');
    expect(css).not.toContain("prefers-color-scheme");
    // Set before the first paint: the script is in the head and waits for nothing.
    const html = readFileSync(join(__dirname, "../../web-remote/index.html"), "utf8");
    expect(html.indexOf('<script src="/app.js"></script>')).toBeLessThan(html.indexOf("</head>"));
  });
});

describe("remote v1 settings: the theme in chart cards", () => {
  it("writes the chosen theme into the chart's document, both for System", () => {
    expect(themedChart(DOC, "system")).toContain("@media (prefers-color-scheme: dark){:root{color-scheme:dark;--bg:#0A0A0A;");
    for (const [choice, ground] of [["light", "#FCFCFC"], ["dark", "#0A0A0A"]] as const) {
      const out = themedChart(DOC, choice);
      expect(out).toContain(`</style><style>:root{color-scheme:${choice};--bg:${ground};`);
      expect(out).toContain(`:root:root,:root:root body{color-scheme:${choice}!important}`);
      expect(out).not.toContain("@media");
    }
  });

  // The frame element takes the page's color-scheme; a document of another one is painted on an opaque canvas.
  it("gives a chart that declares its own color-scheme the page's, leaving its other styles last", () => {
    const own = "<style>:root{color-scheme:light dark;--fg:light-dark(#111,#eee)}@media (prefers-color-scheme: dark){.a{color:#fff}}</style>";
    const doc = `<!doctype html><html><head><style>:root{--bg:#FFFFFF}</style><script>matchMedia("( prefers-color-scheme : light )")</script>${own}`
      + "</head><body><picture><source media=\"(prefers-color-scheme: dark)\"></picture><p>(prefers-color-scheme: dark)</p></body></html>";
    const rule = (scheme: string) => `:root:root,:root:root body{color-scheme:${scheme}!important}`;
    for (const [choice, dark, light] of [["light", "(max-width: 0px)", "(min-width: 0px)"], ["dark", "(min-width: 0px)", "(max-width: 0px)"]] as const) {
      const out = themedChart(doc, choice);
      expect(out, choice).toContain(`${rule(choice)}</style><script>`);
      expect(out, choice).toContain(`<style>:root{color-scheme:light dark;--fg:light-dark(#111,#eee)}@media ${dark}{.a{color:#fff}}</style>`);
      expect(out, choice).toContain(`matchMedia("${light}")`);
      expect(out, choice).toContain(`<source media="${dark}">`);
      expect(out, choice).toContain("<p>(prefers-color-scheme: dark)</p>");
    }
    const system = themedChart(doc, "system");
    expect(system).toContain(`@media (prefers-color-scheme: dark){${rule("dark")}}@media (prefers-color-scheme: light){${rule("light")}}</style>`);
    expect(system).toContain(own);
  });

  it("sends a shown chart again in the new theme", async () => {
    let near: (entries: unknown[]) => void = () => undefined;
    const watched: Element[] = [];
    vi.stubGlobal("IntersectionObserver", class { constructor(run: (entries: unknown[]) => void) { near = run; } observe(el: Element) { watched.push(el); } unobserve() {} disconnect() {} });
    const { app, root, settings, choose, el } = mount();
    await flush();
    app.openChat("B1");
    await flush();
    near(watched.map((target) => ({ target, isIntersecting: true })));
    await flush();
    const frame = el<HTMLIFrameElement>(".render-card iframe");
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const ready = () => window.dispatchEvent(new MessageEvent("message", { data: { type: "botling-card-ready" }, origin: "null", source: frame.contentWindow }));
    const sent = () => (post.mock.calls.at(-1)![0] as { html: string }).html;
    ready();
    expect(sent()).toContain("prefers-color-scheme: dark");
    // The same frame given its src again would add a history entry: a new frame takes its place.
    let loads = 0;
    const src = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "src")!;
    Object.defineProperty(frame, "src", { configurable: true, get: () => src.get!.call(frame), set: (value: string) => { loads++; src.set!.call(frame, value); } });
    widen(app);
    settings();
    choose(".set-theme", "light");
    const next = el<HTMLIFrameElement>(".render-card iframe");
    expect([next === frame, frame.isConnected, loads]).toEqual([false, false, 0]);
    expect([next.getAttribute("sandbox"), next.getAttribute("src"), next.style.height]).toEqual(["allow-scripts", "/card.html", "200px"]);
    expect(root.querySelectorAll(".render-card iframe")).toHaveLength(1);
    const again = vi.spyOn(next.contentWindow!, "postMessage");
    window.dispatchEvent(new MessageEvent("message", { data: { type: "botling-card-ready" }, origin: "null", source: next.contentWindow }));
    expect((again.mock.calls.at(-1)![0] as { html: string }).html).toContain(":root{color-scheme:light;--bg:#FCFCFC;");
  });
});

describe("remote v1 settings: the page", () => {
  it("opens with no computer paired and shows pairing there, its failure too", async () => {
    const { settings, el, root } = mount({ pairings: [], pair: async () => { throw new Error("relay unreachable"); } });
    settings();
    expect(el(".settings").hidden).toBe(false);
    expect(root.querySelectorAll(".set-host")).toHaveLength(0);
    expect(el(".set-chats-size").textContent).toBeDefined();
    el(".set-add").click();
    expect(el(".settings .pair-card")).not.toBeNull();
    const paste = el<HTMLInputElement>(".pair-paste");
    paste.value = `#pair=${btoa(JSON.stringify({ v: 1, relayRoom: "r", hostId: "H2", hostName: "Air", secret: "s" })).replace(/=+$/, "")}`;
    el(".pair-btn").click();
    await flush();
    expect(el(".settings .notice").textContent).toBe("relay unreachable");
    el(".set-back").click();
    expect(el(".settings").hidden).toBe(true);
    // Back on the page: the card is where it always was with no computer.
    expect(el(".pair-slot .pair-card")).not.toBeNull();
  });

  it("shows a computer's state and expiry, and removes it only after the confirmation", async () => {
    let answer = false;
    const asked: string[] = [];
    const { settings, el, root, store } = mount({ confirm: (text) => { asked.push(text); return answer; } });
    await flush();
    settings();
    el(".set-host").click();
    expect(el(".set-title").textContent).toBe("Studio");
    expect(el(".set-sub").textContent).toContain("Connected");
    expect(el(".set-sub").textContent).toContain("2027");
    el(".set-remove").click();
    expect(store.pairings()).toHaveLength(1);
    answer = true;
    el(".set-remove").click();
    expect(asked).toHaveLength(2);
    expect(store.pairings()).toHaveLength(0);
    expect(el(".set-title").textContent).toBe("Settings");
    expect(root.querySelector(".set-remove")).toBeNull();
  });

  it("clears the saved chats after asking, keeping pairings, drafts, messages not sent and their pictures", async () => {
    const backend = new Memory();
    const offline = new OfflineCache(backend, { delayMs: 60_000 });
    offline.list(owner, [bot], [], false, 1);
    offline.chat(owner, { botId: "B1", more: false, running: null, lines: [{ id: "m1", role: "bot", text: "kept words", state: "done" }] }, 1);
    await offline.flush();
    let answer = false;
    const { app, settings, el, root, store, kv } = mount({ offline, live: false, confirm: () => answer });
    await offline.flush();
    await flush();
    app.openChat("B1");
    await flush();
    widen(app);
    expect(root.querySelector(".lines")!.textContent).toContain("kept words");
    store.setDraft("H1", "B2", "a draft");
    store.addUnconfirmed({ key: "k-queued-0001", hostId: "H1", botId: "B1", op: "chat.send", text: "waiting", at: 1, queued: true, pictures: [{ id: "p1", name: "a.png" }] });
    const mine = () => [...kv.map].filter(([key]) => !key.endsWith(".prefs")).sort();
    const before = mine();
    settings();
    await flush();
    expect(el(".set-chats-size").textContent).toMatch(/[1-9]\d* B/);
    el(".set-clear").click();
    await flush();
    expect(backend.kept).toHaveLength(2);
    answer = true;
    el(".set-clear").click();
    await flush();
    await flush();
    expect(backend.kept).toEqual([]);
    expect(el(".set-chats-size").textContent).toBe("0 B");
    expect(el<HTMLButtonElement>(".set-clear").disabled).toBe(true);
    expect(mine()).toEqual(before);
    // What was only on screen from the kept copy is gone too; the message still waits.
    expect(root.querySelector(".lines")!.textContent).not.toContain("kept words");
    expect(root.querySelector(".lines")!.textContent).toContain("waiting");
  });

  it("drops a write still waiting when cleared, keeps the tombstones, and says when storage would not", async () => {
    const backend = new Memory();
    const offline = new OfflineCache(backend, { delayMs: 60_000 });
    await offline.purge({ hostId: "H9", deviceId: "gone" }, "removed");
    offline.chat(owner, { botId: "B1", more: false, running: null, lines: [{ id: "m1", role: "bot", text: "not yet written", state: "done" }] }, 1);
    await offline.clear();
    await offline.flush();
    expect(backend.kept).toEqual([]);
    expect([...backend.meta.keys()]).toEqual(["X:gone"]);
    expect(await offline.size()).toBe(0);
    backend.broken = true;
    expect(await offline.size()).toBeNull();
    const { settings, el } = mount({ offline, confirm: () => true });
    settings();
    el(".set-clear").click();
    await flush();
    await flush();
    expect(el(".set-status").textContent).toBe("Could not clear them");
  });
});

describe("remote v1 settings: clearing against other work", () => {
  const line = { botId: "B1", more: false, running: null, lines: [{ id: "m1", role: "bot", text: "words", state: "done" }] };

  it("is not called failed because a later read is already kept again", async () => {
    const offline = new OfflineCache(new Memory(), { delayMs: 60_000 });
    const clear = offline.clear.bind(offline);
    offline.clear = async () => { const done = await clear(); offline.chat(owner, line, 2); return done; };
    const { settings, el } = mount({ offline, live: false, confirm: () => true });
    settings();
    el(".set-clear").click();
    await flush();
    await flush();
    expect(el(".set-status").textContent).toBe("");
    expect(el(".set-chats-size").textContent).toMatch(/[1-9]\d* B/);
  });

  it("leaves what is on screen when the storage would not clear it", async () => {
    const backend = new Memory();
    const offline = new OfflineCache(backend, { delayMs: 60_000 });
    offline.list(owner, [bot], [], false, 1);
    offline.chat(owner, line, 1);
    await offline.flush();
    const { app, settings, el, root } = mount({ offline, live: false, confirm: () => true });
    await offline.flush();
    await flush();
    app.openChat("B1");
    await flush();
    widen(app);
    settings();
    backend.broken = true;
    el(".set-clear").click();
    await flush();
    await flush();
    expect(el(".set-status").textContent).toBe("Could not clear them");
    expect(root.querySelector(".lines")!.textContent).toContain("words");
  });

  it("follows a flush and a load under way, and keeps another tab's tombstone holding", async () => {
    const backend = new Memory();
    const first = new OfflineCache(backend, { delayMs: 60_000 });
    const second = new OfflineCache(backend, { delayMs: 60_000 });
    first.list(owner, [bot], [], false, 1);
    first.chat(owner, line, 1);
    const flushed = first.flush();
    const loaded = first.load([owner]);
    expect(await first.clear()).toBe(true);
    await flushed;
    expect((await loaded).get("H1")?.chats).toHaveLength(1);
    expect(backend.kept).toEqual([]);
    // Another tab removes the pairing; this one, cleared since, still cannot write it back.
    second.chat(owner, line, 2);
    await first.purge(owner, "removed");
    await first.clear();
    await second.flush();
    expect(backend.kept).toEqual([]);
    expect([...backend.meta.keys()]).toEqual(["X:d1"]);
  });
});

describe("remote v1 settings: adding a computer", () => {
  it("takes the pairing card away with the settings page", async () => {
    const { settings, el, root } = mount();
    await flush();
    settings();
    el(".set-add").click();
    expect(el(".settings .pair-card")).not.toBeNull();
    el(".set-back").click();
    expect(root.querySelector(".pair-card")).toBeNull();
    settings();
    expect(root.querySelector(".pair-card")).toBeNull();
  });

  it("calls them computers, in the menu as on the settings page", () => {
    const { el, root } = mount();
    el(".host-chip").click();
    expect(el(".host-add").textContent).toBe("Add a computer");
    expect(root.querySelector(".host-menu")!.getAttribute("aria-label")).toBe("Computers");
    for (const file of ["app.ts", "client.ts", "settings.ts"]) {
      const source = readFileSync(join(__dirname, "../../web-remote/src", file), "utf8");
      expect(source, file).not.toContain("主機");
    }
  });
});

describe("remote v1 settings: back", () => {
  it("comes out one level at a time: the sub page, the page, then the chat", async () => {
    const nav = new FakeNav();
    const { app, settings, el } = mount({ nav });
    await flush();
    app.openChat("B1");
    widen(app);
    settings();
    el(".set-host").click();
    expect(nav.depth).toBe(3);
    nav.back();
    expect([el(".settings").hidden, el(".set-title").textContent]).toEqual([false, "Settings"]);
    nav.back();
    expect([el(".settings").hidden, app.botId]).toEqual([true, "B1"]);
    nav.back();
    expect([app.botId, nav.depth]).toEqual([null, 0]);
    // The page's own button leaves the same history.
    settings();
    el(".set-host").click();
    el(".set-back").click();
    el(".set-back").click();
    expect([el(".settings").hidden, nav.depth]).toEqual([true, 0]);
  });

  it("closes every level when a chat or another computer is picked beside it", async () => {
    const nav = new FakeNav();
    const { app, settings, el } = mount({ nav });
    await flush();
    settings();
    el(".set-host").click();
    app.openChat("B1");
    expect([el(".settings").hidden, app.botId, nav.depth]).toEqual([true, "B1", 1]);
  });

  it("takes the chat's entry off once, when its computer is removed under the settings page", async () => {
    const nav = new FakeNav();
    const { app, settings, el } = mount({ nav, confirm: () => true });
    await flush();
    app.openChat("B1");
    widen(app);
    settings();
    el(".set-host").click();
    el(".set-remove").click();
    expect([el(".settings").hidden, app.botId]).toEqual([false, null]);
    el(".set-back").click();
    expect(nav.depth).toBe(0);
  });

  it("takes all its entries off after a reload", () => {
    const nav = new FakeNav();
    nav.push(1); nav.push(2);
    nav.onChat = () => 2;
    new ChatHistory(nav, () => { throw new Error("not the user's back"); });
    expect(nav.depth).toBe(0);
  });
});

describe("remote v1 settings: the update check", () => {
  it("shows the page's version and what the check found", async () => {
    let answer: "current" | "failed" = "failed";
    const { settings, el } = mount({ checkUpdate: async () => answer });
    settings();
    expect(el(".set-version").textContent).toBe("v-test");
    el(".set-check").click();
    await flush();
    expect(el(".set-status").textContent).toBe("Could not check (no network?)");
    answer = "current";
    el(".set-check").click();
    await flush();
    expect(el(".set-status").textContent).toBe("Up to date");
  });

  type Registration = { update: () => Promise<void>; installing: (EventTarget & { state: string }) | null; waiting: null; active?: object };
  const page = (options: { controller?: object | null; registration?: Registration | null } = {}) => {
    const next = Object.assign(new EventTarget(), { state: "installing" });
    const registration: Registration = { update: async () => undefined, installing: null, waiting: null };
    const workers = Object.assign(new EventTarget(), {
      controller: "controller" in options ? options.controller : {}, register: () => new Promise(() => undefined),
      getRegistration: async () => options.registration === null ? undefined : registration,
    });
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: workers });
    return { next, registration };
  };
  const relay = (answer: () => Promise<{ ok: boolean; status: number }>) => { const asked = vi.fn(answer); vi.stubGlobal("fetch", asked); return asked; };
  const up = () => relay(async () => ({ ok: true, status: 200 }));

  it("takes a new worker and reloads, not while words would be lost; says current and failed", async () => {
    up();
    const { next, registration } = page();
    let busy = false;
    const reload = vi.fn();
    const updates = keepPageCurrent(() => busy, reload);
    expect(await updates.check()).toBe("current");
    registration.update = async () => { throw new TypeError("offline"); };
    expect(await updates.check()).toBe("failed");
    registration.update = async () => { registration.installing = next; };
    const turn = async (state: string) => {
      next.state = "installing";
      const checked = updates.check();
      await flush();
      next.state = state;
      next.dispatchEvent(new Event("statechange"));
      return checked;
    };
    expect(await turn("redundant")).toBe("failed");
    expect(reload).not.toHaveBeenCalled();
    busy = true;
    expect(await turn("activated")).toBe("later");
    busy = false;
    // The new version is here already: taken with or without a network.
    relay(async () => { throw new TypeError("offline"); });
    expect(await updates.check()).toBe("reloading");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("never says current, nor reloads, when the relay was not reached", async () => {
    const reload = vi.fn();
    // A browser whose update() resolves all the same (seen in Chrome with no network).
    const down: Array<() => Promise<{ ok: boolean; status: number }>> = [async () => { throw new TypeError("offline"); }, async () => ({ ok: false, status: 502 })];
    for (const answer of down) {
      for (const registration of [undefined, null]) {
        const asked = relay(answer);
        page({ registration });
        expect(await keepPageCurrent(() => false, reload).check()).toBe("failed");
        expect(asked).toHaveBeenCalledWith("/sw.js", { cache: "no-store" });
      }
    }
    const asked = up();
    page();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    expect(await keepPageCurrent(() => false, reload).check()).toBe("failed");
    Reflect.deleteProperty(navigator, "serviceWorker");
    expect(await keepPageCurrent(() => false, reload).check()).toBe("failed");
    expect(asked).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(await keepPageCurrent(() => false, reload).check()).toBe("reloading");
  });

  it("waits for the new worker of a page loaded past its worker", async () => {
    up();
    const { next, registration } = page({ controller: null });
    registration.active = {};
    registration.update = async () => { registration.installing = next; next.state = "activated"; };
    const reload = vi.fn();
    expect(await keepPageCurrent(() => false, reload).check()).toBe("reloading");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("gives up on a worker that never settles, and loads nothing afterwards", async () => {
    vi.useFakeTimers();
    try {
      up();
      const { next, registration } = page();
      registration.update = async () => { registration.installing = next; };
      const reload = vi.fn();
      const checked = keepPageCurrent(() => false, reload).check();
      await vi.advanceTimersByTimeAsync(CHECK_MS);
      expect(await checked).toBe("failed");
      next.state = "activated";
      next.dispatchEvent(new Event("statechange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(reload).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
