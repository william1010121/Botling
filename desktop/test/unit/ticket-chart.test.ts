// @vitest-environment jsdom
// A ticket's evolution chart: the pinned card's page asks for a step with botling.openStep, which counts only from the
// user's own press in a card pinned to that ticket (the pane's copy or the reply's); without a chart only the step list is there.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as bridge from "../../../Web/src/bridge";
import { htmlRenderCard, setHtmlRenderCard } from "../../../Web/src/html-render-card";
import { setLanguage } from "../../../Web/src/i18n";
import { TicketPanel } from "../../../Web/src/tickets";
import type { ChatState, ComponentInfo } from "../../../Web/src/types";
import { HTML_RENDER_CHART, HTML_RENDER_COMPONENT, HTML_RENDER_INFO } from "../../src/contract/html-render";

const info: ComponentInfo = { ...HTML_RENDER_INFO, sizes: ["4x2"], working: false, hasPrevious: false };
const box = { text: "", setText() {}, append() {}, focus() {} };
const part = (id: string, conclusion: string) => ({ id, title: id, conclusion, replies: [], report: null });
const ticket = { id: "T-02", title: "Method B", state: "done", parent: null, conclusion: "Shrink.", replies: [], open: [],
  parts: [part("T-03", "Direction is off."), part("T-04", "Worse.")] };
const state = { botID: "B", ticketMode: true, tickets: { items: [ticket], target: null, picked: false } } as unknown as ChatState;
const card = { key: "T-02", messageId: "reply", renderId: "1".repeat(64), rev: "a" };
const post = vi.fn();
let active = true;

beforeEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  setLanguage("en");
  post.mockClear();
  active = true;
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => "PCFkb2N0eXBlIGh0bWw+");
  vi.spyOn(bridge, "post").mockImplementation(post);
  Object.defineProperty(navigator, "userActivation", { configurable: true, value: { get isActive() { return active; } } });
});
afterEach(() => vi.restoreAllMocks());

const settle = () => new Promise(resolve => setTimeout(resolve));
function open(): TicketPanel {
  const panel = new TicketPanel(box);
  panel.update(state, document.createElement("div"));
  document.querySelector<HTMLButtonElement>(".ticket-main")!.click();
  return panel;
}
const say = (frame: HTMLIFrameElement, data: unknown) =>
  window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow }));

it("shows the conclusion and then the steps where there is no chart, or the pinned one cannot be drawn", async () => {
  const panel = open();
  const below = () => [...document.querySelector(".ticket-detail")!.children].map(node => node.className);
  const plain = ["ticket-heading", "ticket-sub", "ticket-text", "ticket-sub", "ticket-part", "ticket-part"];
  expect(below()).toEqual(plain);
  document.querySelector<HTMLButtonElement>(".ticket-part button:last-child")!.click();
  expect(post).toHaveBeenCalledWith({ type: "openTicketStep", ticket: "T-02", step: "T-03" });
  panel.setCards("B", [card]);
  await settle();
  expect(below()).toEqual([...plain.slice(0, 3), "ticket-card", ...plain.slice(3)]);
});

it("asks which cards are pinned when the tickets change, also with the pane listing them", () => {
  const panel = new TicketPanel(box);
  const asked = () => post.mock.calls.filter(call => (call[0] as { do?: string }).do === "watch").length;
  panel.update(state, document.createElement("div"));
  panel.update(state, document.createElement("div"));
  expect(asked()).toBe(1);
  panel.update({ ...state, tickets: { ...state.tickets!, items: [{ ...ticket, conclusion: "Kept." }] } } as ChatState, document.createElement("div"));
  expect(asked()).toBe(2);
});

it("answers the pinned chart's nodes for that ticket only", async () => {
  const panel = open();
  panel.setCards("B", [card]);
  await settle();
  const frame = document.querySelector<HTMLIFrameElement>(".ticket-detail .ticket-card iframe")!;
  post.mockClear();
  say(frame, { ccb: "open-step", step: "T-04" });
  expect(post).toHaveBeenCalledWith({ type: "openTicketStep", ticket: "T-02", step: "T-04" });
  // The same message from a card that is pinned to no ticket says nothing.
  const other = document.createElement("iframe");
  other.className = "component-frame";
  document.body.append(other);
  post.mockClear();
  say(other, { ccb: "open-step", step: "T-04" });
  expect(post).not.toHaveBeenCalled();
});

it("answers the reply's own copy of the chart only while that render is pinned on a ticket", async () => {
  const panel = new TicketPanel(box);
  panel.update(state, document.createElement("div"));
  const reply = htmlRenderCard("B", "reply", { id: card.renderId, title: "c" });
  document.body.append(reply);
  await settle();
  const frame = reply.querySelector<HTMLIFrameElement & { ccbTicket?: string }>("iframe")!;
  const press = () => { post.mockClear(); say(frame, { ccb: "open-step", step: "T-04" }); };
  press();
  expect(post).not.toHaveBeenCalled();
  panel.setCards("B", [card]);
  press();
  expect(post).toHaveBeenCalledWith({ type: "openTicketStep", ticket: "T-02", step: "T-04" });
  expect(frame.ccbTicket).toBe("T-02");
  // Another render pinned in its place, or the same one from another reply: the copy says nothing again.
  for (const now of [{ ...card, renderId: "2".repeat(64) }, { ...card, messageId: "later" }]) {
    panel.setCards("B", [now]);
    press();
    expect(post).not.toHaveBeenCalled();
    expect(frame.ccbTicket).toBeUndefined();
  }
});

it("opens nothing from the reply's copy of a chart on two tickets, while each ticket's own copy still works", async () => {
  const other = { ...ticket, id: "T-05" };
  const panel = new TicketPanel(box);
  panel.update({ ...state, tickets: { ...state.tickets!, items: [ticket, other] } } as ChatState, document.createElement("div"));
  panel.setCards("B", [card, { ...card, key: "T-05" }]);
  const reply = htmlRenderCard("B", "reply", { id: card.renderId, title: "c" });
  document.body.append(reply);
  document.querySelector<HTMLButtonElement>(".ticket-main")!.click();
  await settle();
  post.mockClear();
  say(reply.querySelector("iframe")!, { ccb: "open-step", step: "T-04" });
  expect(post).not.toHaveBeenCalled();
  say(document.querySelector<HTMLIFrameElement>(".ticket-detail .ticket-card iframe")!, { ccb: "open-step", step: "T-04" });
  expect(post).toHaveBeenCalledWith({ type: "openTicketStep", ticket: "T-02", step: "T-04" });
});

it("opens nothing from the reply's copy with ticket mode off or in a subagent's view", async () => {
  const panel = new TicketPanel(box);
  panel.update(state, document.createElement("div"));
  panel.setCards("B", [card]);
  const reply = htmlRenderCard("B", "reply", { id: card.renderId, title: "c" });
  document.body.append(reply);
  await settle();
  for (const away of [{ ticketMode: false }, { subagent: { id: "s1" } }]) {
    panel.update({ ...state, ...away } as unknown as ChatState, document.createElement("div"));
    post.mockClear();
    say(reply.querySelector("iframe")!, { ccb: "open-step", step: "T-04" });
    expect(post).not.toHaveBeenCalled();
  }
});

it("opens steps in the floating report's replies from its ticket's chart alone, with no pane there", async () => {
  const panel = new TicketPanel(box);
  const excerpt = { ...state, ticketMode: false, tickets: undefined, excerpt: true, excerptChart: { ticket: "T-02", messageId: "reply", renderId: card.renderId } };
  panel.update(excerpt as ChatState, document.createElement("div"));
  const copy = async (messageId: string, id: string) => {
    const made = htmlRenderCard("B", messageId, { id, title: "c" });
    document.body.append(made);
    await settle();
    post.mockClear();
    say(made.querySelector("iframe")!, { ccb: "open-step", step: "T-04" });
    return post.mock.calls.map(call => call[0]);
  };
  expect(await copy("reply", card.renderId)).toEqual([{ type: "openTicketStep", ticket: "T-02", step: "T-04" }]);
  expect(await copy("reply", "2".repeat(64))).toEqual([]);
  expect(await copy("later", card.renderId)).toEqual([]);
  expect(document.querySelector<HTMLElement>(".ticket-panel")!.hidden).toBe(true);
});

it("tells an excerpt of its ticket's chart only, and of none pinned on two tickets", async () => {
  const { excerptChart } = await import("../../src/renderer/chat-frame/excerpt-state");
  const view = { ...state.tickets!, items: [ticket, { ...ticket, id: "T-05" }] } as never;
  const found = { ticket: "T-02", messageId: "reply", renderId: card.renderId };
  expect(excerptChart([card, { ...card, key: "run-1" }], view, "T-02")).toEqual(found);
  expect(excerptChart([card], view, "T-05")).toBeUndefined();
  expect(excerptChart([card, { ...card, key: "T-05" }], view, "T-02")).toBeUndefined();
});

it("passes a page's call on from the card only while the press in it is fresh", () => {
  const { template } = HTML_RENDER_INFO;
  const script = template.slice(template.indexOf("<script>") + 8, template.lastIndexOf("</script>"));
  document.body.innerHTML = '<div class="hr-box"></div>';
  const sent = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
  window.matchMedia ??= (() => ({ matches: false, addEventListener() {} })) as unknown as typeof window.matchMedia;
  Object.assign(window, { ccb: { data: { title: "c", html: btoa("<!doctype html>") } } });
  new Function(script)();
  const child = document.querySelector<HTMLIFrameElement>("iframe")!.contentWindow;
  const ask = () => window.dispatchEvent(new MessageEvent("message", { data: { type: "botling-open-step", step: "T-04" }, source: child, origin: "null" }));
  active = false;
  ask();
  expect(sent).not.toHaveBeenCalled();
  active = true;
  ask();
  expect(sent).toHaveBeenCalledWith({ ccb: "open-step", step: "T-04" }, "*");
});

it("marks a chart's request as the user's only from the frame of a card pinned to that ticket", async () => {
  await import("../../src/renderer/chat-frame/shim");
  const bridgeOf = (window as unknown as { webkit: { messageHandlers: { ccb: { postMessage(action: unknown): void } } } }).webkit.messageHandlers.ccb;
  const sent = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
  const frame = document.createElement("iframe") as HTMLIFrameElement & { ccbTicket?: string };
  frame.className = "component-frame";
  document.body.append(frame);
  const source = (step: string, ticketId = "T-02") => {
    sent.mockClear();
    const listen = () => bridgeOf.postMessage({ type: "openTicketStep", ticket: ticketId, step });
    window.addEventListener("message", listen, { once: true });
    say(frame, { ccb: "open-step", step });
    return (sent.mock.calls[0]![0] as unknown as { linkSource: string }).linkSource;
  };
  expect(source("T-04")).toBe("component");
  frame.ccbTicket = "T-02";
  expect(source("T-04")).toBe("user");
  expect(source("T-04", "T-07")).toBe("component");
  active = false;
  expect(source("T-04")).toBe("component");
  // The step list's report icon: the user's own click in the chat page, not a script's.
  const clicked = (isTrusted: boolean) => {
    sent.mockClear();
    const stand = vi.spyOn(window, "event", "get").mockReturnValue(Object.create(MouseEvent.prototype,
      { type: { value: "click" }, isTrusted: { value: isTrusted }, metaKey: { value: false }, ctrlKey: { value: false } }) as Event);
    bridgeOf.postMessage({ type: "openTicketStep", ticket: "T-02", step: "T-04" });
    stand.mockRestore();
    return (sent.mock.calls[0]![0] as unknown as { linkSource: string }).linkSource;
  };
  expect(clicked(true)).toBe("user");
  expect(clicked(false)).toBe("component");
});

it("does nothing and throws nothing for a page's own call with no press", async () => {
  const { renderDocument } = await import("../../src/core/app-tools/html-render");
  const script = /<script>([\s\S]*?)<\/script>/.exec(renderDocument("<p>x</p>"))![1]!;
  const sent = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
  new Function(script)();
  (window as unknown as { botling: { openStep(step: string): void } }).botling.openStep("T-04");
  expect(sent.mock.calls.filter(call => (call[0] as { type?: string }).type === "botling-open-step")).toEqual([]);
});

it("keeps a Codex thread started before html_render spoke of ticket charts", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { CodexThreads } = await import("../../src/core/agent/codex-head");
  const { MANAGED_TOOL_SIGNATURE } = await import("../../src/core/agent/codex-types");
  const dir = mkdtempSync(join(tmpdir(), "botling-chart-"));
  const before = MANAGED_TOOL_SIGNATURE.replace(JSON.stringify(HTML_RENDER_CHART).slice(1, -1), "");
  expect(before).not.toBe(MANAGED_TOOL_SIGNATURE);
  writeFileSync(join(dir, "session.managed"), JSON.stringify({ thread: "thread", tools: before }));
  expect(new CodexThreads(dir).isManaged("session", "thread")).toBe(true);
  rmSync(dir, { recursive: true, force: true });
});
