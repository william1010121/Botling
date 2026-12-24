// @vitest-environment jsdom
// A ticket's evolution chart: the pinned card's page asks for a step with botling.openStep, which counts only from the
// user's own press in a card pinned to that ticket; without a chart the pane draws its own line of the steps.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as bridge from "../../../Web/src/bridge";
import { setHtmlRenderCard } from "../../../Web/src/html-render-card";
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

it("draws its own line of the steps, the conclusion last, and each opens its small report", () => {
  open();
  const nodes = [...document.querySelectorAll<HTMLButtonElement>(".ticket-line .ticket-node")];
  expect(nodes.map(node => node.textContent)).toEqual(["T-03", "T-04", "T-02"]);
  nodes[1]!.click();
  expect(post).toHaveBeenCalledWith({ type: "openTicketStep", ticket: "T-02", step: "T-04" });
});

it("puts the pinned chart first and answers its nodes for that ticket only", async () => {
  const panel = open();
  panel.setCards("B", [card]);
  await settle();
  const pinned = document.querySelector<HTMLElement>(".ticket-detail .ticket-card")!;
  expect(pinned.nextElementSibling!.className).toBe("ticket-line");
  const frame = pinned.querySelector<HTMLIFrameElement>("iframe")!;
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
