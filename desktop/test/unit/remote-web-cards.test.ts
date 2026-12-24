// @vitest-environment jsdom
// The Remote v1 page's component cards in a chat (web-remote/src/chat-card.ts, render-card.ts, app.ts) over a scripted
// host, jsdom only (no window): a card stands in its place in the text in a sandboxed card.html frame; one that cannot be
// drawn says its name and why; its pin button asks only bot, line and place, is off while offline, and shows a pin made.
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { RemoteApp, type RemoteChat } from "../../web-remote/src/app";
import type { CallResult, HostConnection, HostConnectionOptions, Pairing } from "../../web-remote/src/client";
import { MemoryKeyValue, PageStore } from "../../web-remote/src/store";
import type { RemoteCard } from "../../src/remote/wire";
import { until } from "../helpers";

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: 0 };
const TEMPLATE = "<div id=\"probe\"></div>";
const DATA = `{"n":1}`;

interface Sent { op: string; args: Record<string, unknown> }
type Info = Partial<RemoteCard> & { name: string };

function mount(info: Info, pinned?: RemoteChat["pinned"]) {
  const root = document.createElement("div");
  document.body.append(root);
  const sent: Sent[] = [];
  const chat: RemoteChat = {
    botId: "B1", more: false, running: null, ...(pinned ? { pinned } : {}),
    lines: [{ id: "a1", role: "bot", text: "Before the card.\n\nAfter the card.", time: "", state: "done", cut: false, cards: [{ index: 0, name: info.name, at: 18, rev: "R".repeat(16) }] }],
  };
  const host = { connState: "live", reads: true, widgets: true, features: 2, watch: () => undefined, stop: () => undefined, resume: () => undefined } as Record<string, unknown>;
  let connection!: HostConnectionOptions;
  host.start = () => connection.onState?.("live");
  host.call = (op: string, args: Record<string, unknown>) => {
    sent.push({ op, args });
    const ok = (result: unknown): CallResult => ({ ok: true, result });
    let answer: CallResult = { ok: false, error: { code: "not_found", message: "" } };
    if (op === "bots.list") answer = ok({ bots: [{ id: "B1", name: "alpha", role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, approvals: 0, problem: null, job: null, doing: null, workers: [] }], waiting: [] });
    else if (op === "chat.read") answer = ok(structuredClone(chat));
    else if (op === "widgets.read") answer = ok({ botId: "B1", items: [] });
    else if (op === "card.read") answer = ok({ state: "ok", pin: "none", template: "T".repeat(16), data: "D".repeat(16), ...info });
    else if (op === "card.part") answer = ok({ hash: args.hash, offset: 0, total: gzipSync(args.part === "data" ? DATA : TEMPLATE).length, data: gzipSync(args.part === "data" ? DATA : TEMPLATE).toString("base64") });
    else if (op === "card.pin") {
      // The computer: the chat says the pin and the header's button from now on.
      chat.pinned = args.on ? [{ name: info.name }] : [];
      chat.widgets = args.on ? { count: 1, tone: null } : undefined;
      answer = ok({ state: args.on ? "pinned" : "unpinned" });
    }
    return Promise.resolve(answer);
  };
  const store = new PageStore(new MemoryKeyValue());
  store.savePairing(pairing);
  const app = new RemoteApp(root, {
    store, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => "", listGapMs: 0, readGapMs: 0, viewport: null, visible: () => true,
    inflate: async (bytes) => gunzipSync(bytes).toString(),
    connect: (_pairing, given) => { connection = given; return host as unknown as HostConnection; },
  });
  app.openChat("B1");
  const $ = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector);
  const card = () => $(".chat-card")!;
  const pin = () => $<HTMLButtonElement>(".chat-card .card-pin");
  const more = () => $<HTMLButtonElement>(".chat-card .card-more");
  const note = () => $(".chat-card .widget-note")!.textContent;
  const ops = (op: string) => sent.filter((item) => item.op === op);
  const setState = (next: "live" | "offline") => { host.connState = next; connection.onState?.(next); };
  // The computer says the chat changed: the page reads it again.
  const changed = (change: (chat: RemoteChat) => void) => { change(chat); connection.onChanged?.(["B1"]); };
  return { app, root, sent, ops, $, card, pin, more, note, setState, changed };
}

const drawn = (mounted: ReturnType<typeof mount>) => until(() => mounted.$(".chat-card iframe"));
const said = (mounted: ReturnType<typeof mount>, words: string) => until(() => mounted.card() && mounted.note() === words);

afterEach(() => { document.body.replaceChildren(); localStorage.clear(); });

describe("remote v1 page: component cards", () => {
  it("draws a card in its place in the text, in the sandboxed frame, with the computer's template", async () => {
    const mounted = mount({ name: "usage" });
    const frame = await drawn(mounted) as HTMLIFrameElement;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("src")).toBe("/card.html");
    const line = mounted.$("[data-line='a1']")!.textContent!;
    expect(line.indexOf("Before the card.")).toBeLessThan(line.indexOf("usage"));
    expect(line.indexOf("usage")).toBeLessThan(line.indexOf("After the card."));
    let posted: { type?: string; html?: string } = {};
    frame.contentWindow!.postMessage = ((message: typeof posted) => { posted = message; }) as typeof window.postMessage;
    window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: "null", data: { type: "botling-card-ready" } }));
    expect(posted.type).toBe("botling-card");
    expect(posted.html).toContain("id=\"probe\"");
    window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: "null", data: { ccb: "size", height: 333 } }));
    expect(frame.style.height).toBe("333px");
    expect(mounted.ops("card.read").map((item) => item.args)).toEqual([{ botId: "B1", messageId: "a1", card: 0 }]);
  });

  it("pins the live version of a snapshot, says so, shows the widgets button, and unpins from the menu", async () => {
    const mounted = mount({ name: "usage", pin: "live" });
    await drawn(mounted);
    expect(mounted.pin()!.textContent).toContain("Pin live");
    expect(mounted.$(".widgets-btn")).toBeNull();
    mounted.pin()!.click();
    await until(() => mounted.$(".widgets-btn"));
    await until(() => mounted.pin()!.classList.contains("on"));
    expect(mounted.pin()!.textContent).toContain("Live");
    expect(mounted.note()).toBe("The live one updates itself and may differ");
    expect(mounted.ops("card.pin")[0]!.args).toEqual({ botId: "B1", messageId: "a1", card: 0, on: true, key: expect.any(String) });
    // A pinned card's button opens the widgets; it makes no second pin.
    mounted.pin()!.click();
    expect(mounted.$(".widgets")!.hidden).toBe(false);
    expect(mounted.ops("card.pin")).toHaveLength(1);
    mounted.$<HTMLButtonElement>(".widgets-btn")!.click();
    mounted.more()!.click();
    mounted.$<HTMLButtonElement>(".card-unpin")!.click();
    await until(() => mounted.pin() && !mounted.pin()!.classList.contains("on"));
    expect(mounted.ops("card.pin")[1]!.args).toMatchObject({ on: false });
  });

  it("says a pinned card waits for its command to be allowed", async () => {
    const mounted = mount({ name: "usage", pin: "card" }, [{ name: "usage", waits: true }]);
    await drawn(mounted);
    expect(mounted.pin()!.classList.contains("on")).toBe(true);
    await said(mounted, "Updates once the computer allows its command");
  });

  it("gives a card without a command no pin button, and says why only when asked", async () => {
    const mounted = mount({ name: "plain", pin: "none" });
    await drawn(mounted);
    expect(mounted.pin()).toBeNull();
    expect(mounted.card().textContent).not.toContain("no command");
    mounted.more()!.click();
    expect(mounted.card().textContent).toContain("This component has no command, so it cannot be pinned");
  });

  it("keeps a card that cannot be drawn, with its name and the reason", async () => {
    for (const [state, words] of [["gone", "This component is gone"], ["computer", "Only on the computer"], ["large", "Too large: see it on the computer"], ["approve", "Allow its command on the computer first"]] as const) {
      const mounted = mount({ name: "usage", state, template: undefined, data: undefined });
      await said(mounted, words);
      expect(mounted.card().querySelector(".widget-name")!.textContent).toBe("usage");
      expect(mounted.card().querySelector("iframe")).toBeNull();
      expect(mounted.more() === null).toBe(state === "gone" || state === "computer");
      document.body.replaceChildren();
      localStorage.clear();
    }
  });

  it("keeps the card, its frame and its button while the line's words grow", async () => {
    const mounted = mount({ name: "usage", pin: "card" });
    const frame = await drawn(mounted);
    const card = mounted.card();
    const button = mounted.pin();
    mounted.changed((chat) => { chat.lines[0]!.text += "\n\nMore words."; });
    await until(() => mounted.$("[data-line='a1']")!.textContent!.includes("More words."));
    expect(mounted.card()).toBe(card);
    expect(mounted.$(".chat-card iframe")).toBe(frame);
    expect(mounted.pin()).toBe(button);
    expect(mounted.ops("card.read")).toHaveLength(1);
  });

  it("draws every card of a chat with many, fetching a template they share once", async () => {
    const many = 30;
    const mounted = mount({ name: "usage" });
    await drawn(mounted);
    mounted.changed((chat) => {
      chat.lines = Array.from({ length: many }, (_, at) => ({ ...chat.lines[0]!, id: `m${at}` }));
    });
    await until(() => mounted.root.querySelectorAll(".chat-card iframe").length === many);
    expect(mounted.ops("card.part").filter((item) => item.args.part === "template")).toHaveLength(1);
    // The oldest card still gets its document.
    const frame = mounted.$<HTMLIFrameElement>("[data-line='m0'] iframe")!;
    let posted: { html?: string } = {};
    frame.contentWindow!.postMessage = ((message: typeof posted) => { posted = message; }) as typeof window.postMessage;
    window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, origin: "null", data: { type: "botling-card-ready" } }));
    expect(posted.html).toContain("id=\"probe\"");
  });

  it("sends no pin while offline, then or later", async () => {
    const mounted = mount({ name: "usage", pin: "card" });
    await drawn(mounted);
    mounted.setState("offline");
    await until(() => mounted.pin()!.disabled);
    mounted.pin()!.disabled = false;
    mounted.pin()!.click();
    mounted.setState("live");
    await until(() => !mounted.pin()!.disabled);
    expect(mounted.ops("card.pin")).toEqual([]);
  });
});
