// @vitest-environment jsdom
// The Remote v1 page's "Allow" where a component waits for its command (web-remote/src/allow.ts, widgets.ts,
// chat-card.ts, app.ts) over a scripted host, jsdom only (no window): the sheet shows the whole command with control
// characters written out, and answers with ids and the hash shown, never the command; a double tap sends once; offline
// and with an older agent nothing is offered.
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { RemoteApp, type RemoteChat } from "../../web-remote/src/app";
import type { CallResult, HostConnection, HostConnectionOptions, Pairing } from "../../web-remote/src/client";
import { MemoryKeyValue, PageStore } from "../../web-remote/src/store";
import { until } from "../helpers";

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: 0 };
const COMMAND = "echo one\u202e two";
const HASH = "h".repeat(43);

interface Sent { op: string; args: Record<string, unknown> }

function mount(options: { allow?: boolean; kind?: "card" | "pin" | "empty"; allowedAlready?: boolean } = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const sent: Sent[] = [];
  const state = { allowed: false, changedOnce: false };
  const chat: RemoteChat = {
    botId: "B1", more: false, running: null, widgets: { count: 1, tone: null }, pinned: [{ name: "gpu", waits: true, id: "P1" }],
    lines: [{ id: "a1", role: "bot", text: "Here.", time: "", state: "done", cut: false, cards: [{ index: 0, name: "gpu", at: null, rev: "R".repeat(16) }] }],
  };
  const host = { connState: "live", reads: true, widgets: true, allow: options.allow ?? true, features: 2, watch: () => undefined, stop: () => undefined, resume: () => undefined } as Record<string, unknown>;
  let connection!: HostConnectionOptions;
  host.start = () => connection.onState?.("live");
  let hold: Promise<void> | null = null;
  let release = () => {};
  host.call = async (op: string, args: Record<string, unknown>) => {
    sent.push({ op, args });
    const ok = (result: unknown): CallResult => ({ ok: true, result });
    if (op === "bots.list") return ok({ bots: [{ id: "B1", name: "alpha", role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, approvals: 0, problem: null, job: null, doing: null, workers: [] }], waiting: [] });
    if (op === "chat.read") return ok(structuredClone(chat));
    if (op === "widgets.read") return ok({ botId: "B1", items: [{ id: "P1", name: "gpu", chip: state.allowed ? null : { text: "Allow?", tone: "warning" }, state: state.allowed ? "ok" : "approve", refreshable: true, template: "T".repeat(16), data: "D".repeat(16) }] });
    if (op === "widgets.part") { const text = args.part === "data" ? "null" : "<div></div>"; return ok({ hash: args.hash, offset: 0, total: gzipSync(text).length, data: gzipSync(text).toString("base64") }); }
    if (op === "widgets.refresh") {
      // A pin shown as waiting whose command the computer has allowed: asked for by id, it runs.
      if (options.allowedAlready && args.id) { state.allowed = true; chat.pinned = [{ name: "gpu" }]; }
      return ok({ state: state.allowed ? "started" : "needs_approval", ids: args.id ? [args.id] : [] });
    }
    if (op === "card.read" && options.kind === "empty") return ok({ name: "gpu", state: "empty", pin: "card" });
    if (op === "card.read") return ok(state.allowed ? { name: "gpu", state: "running", pin: "card" } : { name: "gpu", state: options.kind === "pin" ? "ok" : "approve", pin: "card" });
    if (op === "allow.read" && options.allowedAlready) return { ok: false, error: { code: "already_answered", message: "" } };
    if (op === "allow.read") return ok({ name: "gpu", folder: "/work/alpha", command: state.changedOnce ? "echo new" : COMMAND, detail: "echo {x}", hash: HASH });
    if (op === "allow.run") {
      if (hold) await hold;
      state.allowed = true;
      chat.pinned = [{ name: "gpu" }];
      return ok({ state: "allowed" });
    }
    return { ok: false, error: { code: "not_found", message: "" } };
  };
  const store = new PageStore(new MemoryKeyValue());
  store.savePairing(pairing);
  const app = new RemoteApp(root, {
    store, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => "", listGapMs: 0, readGapMs: 0, viewport: null, visible: () => true, allowArmMs: 0,
    inflate: async (bytes) => gunzipSync(bytes).toString(),
    connect: (_pairing, given) => { connection = given; return host as unknown as HostConnection; },
  });
  app.openChat("B1");
  const $ = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector);
  const ops = (op: string) => sent.filter((item) => item.op === op);
  // Not `:not([hidden])`: jsdom's selector engine keeps giving the element it found before the attribute was set.
  const sheet = () => { const layer = $<HTMLElement>(".allow-layer"); return layer && !layer.hidden ? layer : null; };
  const tap = (selector: string) => $<HTMLButtonElement>(selector)!.click();
  const setState = (next: "live" | "offline") => { host.connState = next; connection.onState?.(next); };
  const gateRun = () => { hold = new Promise<void>((resolve) => { release = resolve; }); return () => { hold = null; release(); }; };
  return { $, root, sent, ops, sheet, tap, state, setState, gateRun };
}

const widgetsOpen = async (mounted: ReturnType<typeof mount>) => {
  await until(() => mounted.$(".widgets-btn"));
  mounted.tap(".widgets-btn");
  await until(() => mounted.$(".widgets-list .widget-note")?.textContent);
};

afterEach(() => { document.body.replaceChildren(); localStorage.clear(); });

describe("remote v1 page: allowing a component's command", () => {
  it("offers Allow on a waiting widget, shows the whole command, and sends only ids and the hash, once", async () => {
    const mounted = mount();
    await widgetsOpen(mounted);
    const widget = mounted.$(".widgets-list .widget")!;
    expect(widget.querySelector(".widget-note")!.textContent).toContain("Its command has to be allowed before it runs");
    expect(widget.querySelector<HTMLElement>(".widget-refresh")!.hidden).toBe(true);
    mounted.tap(".widgets-list .allow-btn");
    await until(() => mounted.$(".allow-run"));
    const card = mounted.$(".allow-card")!.textContent!;
    for (const part of ["gpu", "alpha", "/work/alpha", "echo one", "U+202E", "echo {x}"]) expect(card).toContain(part);
    const release = mounted.gateRun();
    await until(() => !mounted.$<HTMLButtonElement>(".allow-run")!.disabled);
    mounted.tap(".allow-run");
    mounted.$<HTMLButtonElement>(".allow-run")!.click();
    release();
    await until(() => !mounted.sheet());
    expect(mounted.ops("allow.run").map((item) => item.args)).toEqual([{ botId: "B1", pin: "P1", hash: HASH, key: expect.any(String) }]);
    // It runs without a second tap, and the button goes.
    await until(() => mounted.ops("widgets.refresh").some((item) => item.args.id === "P1"));
    await until(() => !mounted.$(".widgets-list .allow-btn"));
  });

  it("closes without sending on Cancel, and keeps Allow off while offline", async () => {
    const mounted = mount();
    await widgetsOpen(mounted);
    mounted.tap(".widgets-list .allow-btn");
    await until(() => mounted.$(".allow-run"));
    mounted.setState("offline");
    expect(mounted.$<HTMLButtonElement>(".allow-run")!.disabled).toBe(true);
    mounted.tap(".allow-run");
    mounted.tap(".allow-cancel");
    expect(mounted.sheet()).toBeNull();
    expect(mounted.ops("allow.run")).toEqual([]);
  });

  it("offers Allow on a waiting card in the chat, by line and place", async () => {
    const mounted = mount();
    await until(() => mounted.$(".chat-card .allow-btn"));
    mounted.tap(".chat-card .allow-btn");
    await until(() => mounted.$(".allow-run") && !mounted.$<HTMLButtonElement>(".allow-run")!.disabled);
    mounted.tap(".allow-run");
    await until(() => !mounted.sheet() && mounted.ops("card.read").length > 1 && !mounted.$(".chat-card .allow-btn"));
    expect(mounted.ops("allow.run")[0]!.args).toEqual({ botId: "B1", messageId: "a1", card: 0, hash: HASH, key: expect.any(String) });
  });

  it("offers a snapshot card's waiting pin by the pin's id", async () => {
    const mounted = mount({ kind: "pin" });
    await until(() => mounted.$(".chat-card .allow-btn"));
    mounted.tap(".chat-card .allow-btn");
    await until(() => mounted.ops("allow.read").length);
    expect(mounted.ops("allow.read")[0]!.args).toEqual({ botId: "B1", pin: "P1" });
  });

  it("runs a pin still shown as waiting whose command is allowed already, with no sheet left open", async () => {
    const mounted = mount({ allowedAlready: true });
    await widgetsOpen(mounted);
    mounted.tap(".widgets-list .allow-btn");
    await until(() => !mounted.sheet() && mounted.ops("widgets.refresh").some((item) => item.args.id === "P1"));
    await until(() => !mounted.$(".widgets-list .allow-btn"));
    expect(mounted.ops("allow.run")).toEqual([]);
  });

  it("does not send the user to the computer for a pinned card that has no data of its own", async () => {
    const mounted = mount({ kind: "empty" });
    const note = () => mounted.$(".chat-card .widget-note")?.textContent ?? "";
    await until(() => note().includes("has to be allowed"));
    expect(note()).not.toContain("computer");
    mounted.tap(".chat-card .allow-btn");
    await until(() => mounted.$(".allow-run") && !mounted.$<HTMLButtonElement>(".allow-run")!.disabled);
    mounted.tap(".allow-run");
    await until(() => note().includes("Its data is in the widgets"));
    expect(note()).not.toContain("computer");
  });

  it("says to use the computer with an agent that cannot allow", async () => {
    const mounted = mount({ allow: false });
    await widgetsOpen(mounted);
    expect(mounted.$(".widgets-list .widget-note")!.textContent).toBe("Allow it on the computer first");
    // As before for such an agent: ↻ stays.
    expect(mounted.$<HTMLElement>(".widgets-list .widget-refresh")!.hidden).toBe(false);
    expect(mounted.$(".widgets-list .allow-btn")).toBeNull();
  });
});
