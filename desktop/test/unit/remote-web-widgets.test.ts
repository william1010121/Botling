// @vitest-environment jsdom
// The Remote v1 page's pinned widgets (web-remote/src/widgets.ts, app.ts) over a scripted host, jsdom only (no window):
// the button only for a bot that has widgets on a host that serves them; the chat under them kept; contents asked one
// piece at a time and drawn in a sandboxed card.html frame; from a frame only ready, size and live are taken; a refresh
// is one call, never made or kept while offline; back closes the widgets before the chat.
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteApp, type AppDeps, type RemoteChat } from "../../web-remote/src/app";
import { HostConnection, type CallResult, type HostConnectionOptions, type Pairing } from "../../web-remote/src/client";
import { MemoryKeyValue, PageStore } from "../../web-remote/src/store";
import { widgetPage } from "../../web-remote/src/widgets";
import { until } from "../helpers";

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: 0 };
const TEMPLATE = "<style>@media (prefers-color-scheme: light){.a{color:#000}}</style><div class=\"a\" id=\"probe\"></div>";

interface Sent { op: string; args: Record<string, unknown> }

function mount(options: { widgets?: boolean; serves?: boolean; nav?: AppDeps["nav"]; hold?: boolean } = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const sent: Sent[] = [];
  const state = { data: `{"n":1}`, ranAt: "10:42", refresh: "started" as string, unread: 0 };
  const held: Array<() => void> = [];
  const summary = options.widgets === false ? {} : { widgets: { count: 2, tone: "bad" as const } };
  const chat: RemoteChat = { botId: "B1", more: false, running: null, lines: [{ id: "a1", role: "bot", text: "hello", time: "", state: "done", cut: false }], ...summary };
  const host = { connState: "live", reads: true, widgets: options.serves ?? true, features: 2, watch: () => undefined, stop: () => undefined, resume: () => undefined } as Record<string, unknown>;
  let connection!: HostConnectionOptions;
  host.start = () => connection.onState?.("live");
  const hashes = () => ({ template: "T".repeat(16), data: (state.data.length + state.data).replace(/\W/g, "x").padEnd(16, "d").slice(0, 16) });
  host.call = (op: string, args: Record<string, unknown>) => {
    sent.push({ op, args });
    const ok = (result: unknown): CallResult => ({ ok: true, result });
    let answer: CallResult = { ok: false, error: { code: "not_found", message: "" } };
    if (op === "bots.list") answer = ok({ bots: [{ id: "B1", name: "alpha", role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: state.unread, approvals: 0, problem: null, job: null, doing: null, workers: [] }], waiting: [] });
    else if (op === "chat.read") answer = ok(chat);
    else if (op === "widgets.read") answer = ok({ botId: "B1", items: [
      { id: "p1", name: "usage", chip: { text: "3 open", tone: "bad" }, state: "ok", ranAt: state.ranAt, refreshable: true, ...hashes() },
      { id: "p2", name: "lost", chip: null, state: "ok", gone: true },
    ] });
    else if (op === "widgets.part") {
      const whole = gzipSync(args.part === "data" ? state.data : TEMPLATE);
      // Two pieces.
      const offset = args.offset as number, half = Math.ceil(whole.length / 2);
      answer = ok({ hash: args.hash, offset, total: whole.length, data: whole.subarray(offset, offset + half).toString("base64") });
    } else if (op === "widgets.refresh") {
      // Opening refreshes nothing here; a tap answers with what the test says.
      answer = ok(args.id ? { state: state.refresh, ids: ["p1"] } : { state: "nothing", ids: [] });
      if (options.hold && args.id) return new Promise<CallResult>((resolve) => { held.push(() => resolve(answer)); });
    }
    return Promise.resolve(answer);
  };
  const store = new PageStore(new MemoryKeyValue());
  store.savePairing(pairing);
  const app = new RemoteApp(root, {
    store, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => "", listGapMs: 0, readGapMs: 0, viewport: null, visible: () => true,
    inflate: async (bytes) => gunzipSync(bytes).toString(),
    ...(options.nav ? { nav: options.nav } : {}),
    connect: (_pairing, given) => { connection = given; return host as unknown as HostConnection; },
  });
  const $ = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector);
  const button = () => $<HTMLButtonElement>(".widgets-btn");
  const card = (id: string) => root.querySelector<HTMLElement>(`[data-widget='${id}']`)!;
  const ops = (op: string) => sent.filter((item) => item.op === op);
  const setState = (next: "live" | "offline") => { host.connState = next; connection.onState?.(next); };
  const changed = () => connection.onChanged?.(["B1"]);
  return { app, root, chat, sent, ops, state, held, $, button, card, setState, changed };
}

async function opened(options: Parameters<typeof mount>[0] = {}) {
  const mounted = mount(options);
  mounted.app.openChat("B1");
  await until(() => mounted.button());
  mounted.button()!.click();
  await until(() => mounted.card("p1")?.querySelector("iframe"));
  return { ...mounted, frame: () => mounted.card("p1").querySelector("iframe")! };
}

const fromFrame = (frame: HTMLIFrameElement, data: unknown, origin = "null", source: Window | null = frame.contentWindow) =>
  window.dispatchEvent(new MessageEvent("message", { source, origin, data }));
const pause = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.useRealTimers(); });

describe("remote v1 page: pinned widgets", () => {
  it("has no button for a bot without widgets, or on a host that does not serve them", async () => {
    for (const options of [{ widgets: false }, { serves: false }]) {
      const { app, button, $, ops } = mount(options);
      app.openChat("B1");
      await until(() => $(".line.role-bot"));
      expect(button()).toBeNull();
      expect(ops("widgets.read")).toEqual([]);
      document.body.replaceChildren();
      localStorage.clear();
    }
  });

  it("shows the widgets over the chat, which stays with its draft, and asks one refresh of what is shown", async () => {
    const { root, button, card, $, ops, sent, frame } = await opened();
    const composer = $<HTMLTextAreaElement>(".composer-input")!;
    expect($(".app")!.classList.contains("widgets-open")).toBe(true);
    expect($(".widgets")!.hidden).toBe(false);
    expect(card("p1").querySelector(".widget-time")!.textContent).toContain("10:42");
    expect(card("p2").querySelector(".widget-note")!.textContent).toBe("This component is gone");
    expect(card("p2").querySelector("iframe")).toBeNull();
    expect(card("p2").querySelector<HTMLButtonElement>(".widget-refresh")!.hidden).toBe(true);
    expect(root.querySelector(".widgets")!.textContent).toContain("Use the computer");
    // One piece at a time, the template first.
    expect(sent.filter((item) => item.op === "widgets.part").map((item) => `${item.args.part}:${item.args.offset === 0 ? 0 : "more"}`)).toEqual(["template:0", "template:more", "data:0", "data:more"]);
    expect(ops("widgets.refresh").map((item) => item.args)).toEqual([{ botId: "B1" }]);
    expect(frame().getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame().getAttribute("src")).toBe("/card.html");
    expect(frame().style.height).toBe("200px");
    expect(document.getElementById("probe")).toBeNull();
    button()!.click();
    expect($(".widgets")!.hidden).toBe(true);
    expect($(".composer-input")).toBe(composer);
    expect(root.querySelector("[data-widget]")).toBeNull();
  });

  it("takes only a frame's readiness, height and live, from its own opaque window", async () => {
    const { frame, sent, state, changed, card } = await opened();
    const post = vi.spyOn(frame().contentWindow!, "postMessage");
    fromFrame(frame(), { type: "botling-card-ready" }, "https://elsewhere.test");
    fromFrame(frame(), { type: "botling-card-ready" }, "null", window);
    expect(post).not.toHaveBeenCalled();
    fromFrame(frame(), { type: "botling-card-ready" });
    const doc = (post.mock.calls[0]![0] as { type: string; html: string });
    expect(doc.type).toBe("botling-card");
    expect(doc.html).toContain("id=\"probe\"");
    fromFrame(frame(), { ccb: "size", height: 512.4 });
    expect(frame().style.height).toBe("513px");
    for (const height of [-1, 0, "900", null, Infinity]) fromFrame(frame(), { ccb: "size", height });
    fromFrame(frame(), { ccb: "size", height: 900 }, "https://elsewhere.test");
    expect(frame().style.height).toBe("513px");
    fromFrame(frame(), { ccb: "size", height: 99_999 });
    expect(frame().style.height).toBe("4096px");
    post.mockClear();
    const before = sent.length;
    for (const message of [{ ccb: "answer", index: 0 }, { ccb: "answer", text: "x" }, { ccb: "save", data: "{}" }, { ccb: "status", text: "y" }, { ccb: "open", url: "https://x.test" }, { ccb: "hover", on: true }, { ccb: "ready", height: 1 }, "x", null]) fromFrame(frame(), message);
    expect(post).not.toHaveBeenCalled();
    expect(sent).toHaveLength(before);
    // Its Detail command is refused here and nothing goes to the host.
    fromFrame(frame(), { ccb: "runDetail", id: 7, values: { hash: "a" } });
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ ccbDetail: 7, ok: false }), "*");
    expect(sent).toHaveLength(before);
    // A live frame is handed new data; it is not drawn again.
    const kept = frame();
    fromFrame(kept, { ccb: "live" });
    post.mockClear();
    state.data = `{"n":22}`;
    changed();
    await until(() => post.mock.calls.length > 0);
    expect(post).toHaveBeenCalledWith({ ccbData: `{"n":22}` }, "*");
    expect(card("p1").querySelector("iframe")).toBe(kept);
  });

  it("spins while a refresh is out, says what the computer needs, and reads again", async () => {
    const { card, held, state, ops, changed } = await opened({ hold: true });
    const refresh = card("p1").querySelector<HTMLButtonElement>(".widget-refresh")!;
    const note = () => card("p1").querySelector(".widget-note")!.textContent;
    await until(() => !refresh.disabled);
    state.refresh = "needs_approval";
    refresh.click();
    expect(refresh.disabled).toBe(true);
    expect(refresh.classList.contains("spinning")).toBe(true);
    refresh.click();
    expect(ops("widgets.refresh").filter((item) => item.args.id === "p1")).toHaveLength(1);
    const reads = ops("widgets.read").length;
    held.shift()!();
    await pause();
    expect(note()).toBe("Allow it on the computer first");
    expect(refresh.disabled).toBe(false);
    expect(ops("widgets.read").length).toBeGreaterThan(reads);
    // Started: it spins until what it shows has changed.
    state.refresh = "started";
    refresh.click();
    held.shift()!();
    await pause();
    expect(refresh.classList.contains("spinning")).toBe(true);
    state.ranAt = "10:43";
    changed();
    await until(() => !refresh.classList.contains("spinning"));
    expect(card("p1").querySelector(".widget-time")!.textContent).toContain("10:43");
  });

  it("says a refresh with no answer may have run, until the widget changes", async () => {
    const { card, state, changed } = await opened();
    const refresh = card("p1").querySelector<HTMLButtonElement>(".widget-refresh")!;
    const note = () => card("p1").querySelector(".widget-note")!.textContent;
    await until(() => !refresh.disabled);
    state.refresh = "unconfirmed";
    refresh.click();
    await pause();
    expect(note()).toBe("No answer; it may have run");
    state.ranAt = "10:43";
    changed();
    await until(() => note() !== "No answer; it may have run");
  });

  it("sends and keeps nothing while offline, and goes on reading once back", async () => {
    const { card, setState, ops, $ } = await opened();
    setState("offline");
    const refresh = card("p1").querySelector<HTMLButtonElement>(".widget-refresh")!;
    expect(refresh.disabled).toBe(true);
    expect($(".widgets-strip")!.hidden).toBe(false);
    const [reads, refreshes] = [ops("widgets.read").length, ops("widgets.refresh").length];
    refresh.disabled = false;
    refresh.click();
    await pause();
    expect(ops("widgets.refresh")).toHaveLength(refreshes);
    setState("live");
    await pause();
    expect(ops("widgets.read").length).toBeGreaterThan(reads);
    expect(ops("widgets.refresh")).toHaveLength(refreshes);
    expect($(".widgets-strip")!.hidden).toBe(true);
  });

  it("does not mark the chat they cover read, and marks it on the way back", async () => {
    const { app, chat, state, ops, button, $, changed } = await opened();
    state.unread = 1;
    chat.lines.push({ id: "a2", role: "bot", text: "new", time: "", state: "done", cut: false });
    changed();
    await until(() => $("[data-line='a2']"));
    await app.loadHost(app.hosts.get("H1")!);
    await pause();
    expect(ops("chat.markRead")).toEqual([]);
    button()!.click();
    await until(() => ops("chat.markRead").length);
    expect(ops("chat.markRead").map((item) => item.args)).toEqual([{ botId: "B1", through: "a2" }]);
  });

  it("closes the widgets before the chat on the system's back", async () => {
    let pop = () => undefined as void, depth = 0;
    const nav = { push: () => { depth++; }, back: (steps = 1) => { depth -= steps; queueMicrotask(() => pop()); }, onPop: (run: () => void) => { pop = run; } };
    const { app, $ } = await opened({ nav });
    expect(depth).toBe(2);
    depth--;
    pop();
    expect($(".widgets")!.hidden).toBe(true);
    expect(app.botId).toBe("B1");
    // And the head's back, with them open, leaves both entries at once.
    $<HTMLButtonElement>(".widgets-btn")!.click();
    expect(depth).toBe(2);
    $<HTMLButtonElement>(".back")!.click();
    expect(depth).toBe(0);
    expect(app.botId).toBeNull();
    expect($(".widgets")!.hidden).toBe(true);
  });

  it("does not hold a refresh for later: the connection settles it as an action", async () => {
    const connection = new HostConnection(pairing, { url: "ws://relay.test/ws" });
    expect(await connection.call("widgets.refresh", { botId: "B1" })).toMatchObject({ ok: false, error: { code: "offline" } });
  });

  it("lets a frame scroll inside only once it is at the height cap", () => {
    // A frame follows its component's height up to 4096 px (above); the rest of a taller one must still be reachable.
    for (const surface of ["pinned", "chat"] as const) {
      expect(widgetPage(TEMPLATE, "{}", "system", "2x2", surface)).toContain("@media (min-height:4096px){html,body{overflow-y:auto!important}}");
    }
  });

  it("draws a component at the size it is given", () => {
    expect(widgetPage(TEMPLATE, "{}", "system", "4x2")).toContain('data-size="4x2"');
  });

  it("writes a chosen theme into the component's document, never into its data", () => {
    const data = `{"note":"(prefers-color-scheme: light)"}`;
    const system = widgetPage(TEMPLATE, data, "system");
    expect(system).toContain("@media (prefers-color-scheme: light){.a");
    const light = widgetPage(TEMPLATE, data, "light");
    expect(light).toContain("@media (min-width: 0px){.a");
    expect(widgetPage(TEMPLATE, data, "dark")).toContain("@media (max-width: 0px){.a");
    const literal = /data: (\{"note".*?\}),\n/.exec(light)![1]!;
    expect(JSON.parse(literal)).toEqual(JSON.parse(data));
  });

  it("gives a component with light and dark looks the page's color-scheme; one with a single look keeps its own", () => {
    const rule = (scheme: string) => `<style>:root:root,:root:root body{color-scheme:${scheme}!important}</style>`;
    const both = "<style>:root{color-scheme:light dark}</style>";
    for (const theme of ["light", "dark"] as const) expect(widgetPage(both, "{}", theme), theme).toContain(rule(theme));
    expect(widgetPage(both, "{}", "system")).toContain("@media (prefers-color-scheme: light){:root:root,:root:root body{color-scheme:light!important}}");
    for (const single of ["<style>:root{color-scheme:dark}</style>", "<div>plain</div>"]) expect(widgetPage(single, "{}", "light"), single).not.toContain("!important}</style>");
  });
});
