// @vitest-environment jsdom
// The pinned card in the ticket pane (Web/src/tickets.ts): the chat's own card, kept through the pane's redraws so its page
// never loads again, told when its data changed, and left out when there is none or it cannot be drawn.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as bridge from "../../../Web/src/bridge";
import { setHtmlRenderCard } from "../../../Web/src/html-render-card";
import { setLanguage } from "../../../Web/src/i18n";
import { TicketPanel } from "../../../Web/src/tickets";
import type { ChatState, ComponentInfo } from "../../../Web/src/types";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO } from "../../src/contract/html-render";
import { drainMicrotasks } from "../helpers/wait-c";

const info: ComponentInfo = { ...HTML_RENDER_INFO, sizes: ["4x2"], working: false, hasPrevious: false };
const box = { text: "", setText() {}, append() {}, focus() {} };
const card = { key: "run-1", messageId: "reply", renderId: "1".repeat(64), rev: "a" };
const run = { id: "run-1", kind: "run", state: "running", name: "train", current: 1, total: 10 };
const ticket = { id: "T-01", title: "Evolution", state: "open", parent: null, conclusion: null, replies: [], parts: [], open: [] };
const state = (current = 1, more: object = {}) => ({ botID: "B", ticketMode: true, tickets: { items: [ticket], target: null, picked: false,
  running: [{ matter: "g:a", title: "A", rows: [{ ...run, current }] }], ...more } }) as unknown as ChatState;
const list = () => document.createElement("div");
const read = vi.fn(async (): Promise<string | null> => "PCFkb2N0eXBlIGh0bWw+");

beforeEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  setLanguage("en");
  read.mockClear();
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, read);
  vi.spyOn(bridge, "post").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const settle = () => drainMicrotasks();
const frame = () => document.querySelector<HTMLIFrameElement>(".ticket-card iframe")!;

it("keeps the same frame while the row's numbers change, and tells it when the data did", async () => {
  const panel = new TicketPanel(box);
  panel.update(state(), list());
  expect(document.querySelector(".ticket-card")).toBeNull();
  panel.setCards("B", [card]);
  await settle();
  const first = frame();
  expect(first).toBeTruthy();
  const told = vi.spyOn(first.contentWindow!, "postMessage");
  panel.update(state(2), list());
  panel.setCards("B", [card]);
  expect(frame()).toBe(first);
  expect(document.querySelector(".run-value")!.textContent).toBe("2／10");
  expect(told).not.toHaveBeenCalled();
  panel.setCards("B", [{ ...card, rev: "b" }]);
  expect(told).toHaveBeenCalledWith({ ccbChanged: true }, "*");
  expect(frame()).toBe(first);
  expect(read).toHaveBeenCalledOnce();
  // Another bot's late answer is not this chat's.
  panel.setCards("C", []);
  expect(frame()).toBe(first);
  panel.setCards("B", []);
  expect(document.querySelector(".ticket-card")).toBeNull();
  expect(document.querySelector(".run-row .run-name")!.textContent).toBe("train");
});

it("leaves only the row for a card that cannot be drawn, and pins one on a ticket's details", async () => {
  const panel = new TicketPanel(box);
  panel.update(state(), list());
  read.mockResolvedValue(null);
  panel.setCards("B", [card]);
  await settle();
  expect(document.querySelector(".ticket-card > [data-failed]")).toBeTruthy();
  read.mockResolvedValue("PCFkb2N0eXBlIGh0bWw+");
  panel.setCards("B", [{ ...card, key: "T-01", renderId: "2".repeat(64) }]);
  document.querySelector<HTMLButtonElement>(".ticket-main")!.click();
  await settle();
  expect(document.querySelector(".ticket-detail .ticket-card iframe")).toBeTruthy();
});

it("shows why a script could not be read, and asks to run one by its command", () => {
  const panel = new TicketPanel(box);
  panel.update(state(1, { running: [{ matter: "g:a", title: "A", rows: [
    { ...run, state: "unreadable", note: "The command failed (exit code 3)." },
    { ...run, id: "run-2", state: "approve", host: "node .bot/card-scripts/m.cjs" },
  ] }] }), list());
  expect(document.querySelector(".run-why")!.textContent).toContain("exit code 3");
  expect(document.querySelector('[aria-label="Allow running node .bot/card-scripts/m.cjs"]')).toBeTruthy();
});

it("leaves only the row for a card whose page throws or cannot read, and draws it anew with new data", async () => {
  const data = vi.fn(async (): Promise<Blob | null> => null);
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, read, data);
  const panel = new TicketPanel(box);
  panel.update(state(), list());
  panel.setCards("B", [card]);
  await settle();
  const failed = () => document.querySelector(".ticket-card > [data-failed]");
  expect(failed()).toBeNull();
  // The card's frame passes on that its page threw.
  const thrown = frame();
  window.dispatchEvent(new MessageEvent("message", { source: thrown.contentWindow, data: { ccb: "html-failed" } }));
  expect(failed()).toBeTruthy();
  panel.setCards("B", [{ ...card, rev: "b" }]);
  await settle();
  expect(frame()).not.toBe(thrown);
  expect(failed()).toBeNull();
  // A file it asks for that cannot be read.
  await (frame() as HTMLIFrameElement & { ccbFile(name: string): Promise<unknown> }).ccbFile("data.json");
  expect(failed()).toBeTruthy();
});

it("removes the last chat's card when the next chat has no ticket mode", async () => {
  const panel = new TicketPanel(box);
  panel.update(state(), list());
  panel.setCards("B", [card]);
  await settle();
  expect(frame()).toBeTruthy();
  panel.update({ ...state(), botID: "C", ticketMode: false } as ChatState, list());
  expect(document.querySelector("iframe")).toBeNull();
});
