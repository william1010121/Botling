// @vitest-environment jsdom
// The pane's rows of what is at work (Web/src/waits.ts in tickets.ts): with ticket mode off it opens by itself only when
// something waits, stays while anything is at work, keeps a fold you made, and each row can be quoted into the input box.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as bridge from "../../../Web/src/bridge";
import { setLanguage } from "../../../Web/src/i18n";
import { TicketPanel } from "../../../Web/src/tickets";
import type { Action, ChatState } from "../../../Web/src/types";
import type { WaitRow } from "../../src/contract/waits";
import { excerptState } from "../../src/renderer/chat-frame/excerpt-state";
import { postToChat } from "../../src/renderer/editor-surface";

const box = { text: "", setText() {}, append() {}, focus() {} };
let posted: Action[] = [];
beforeEach(() => {
  document.body.innerHTML = "";
  document.body.className = "";
  localStorage.clear();
  setLanguage("en");
  posted = [];
  vi.spyOn(bridge, "post").mockImplementation(action => { posted.push(action); });
});
afterEach(() => vi.restoreAllMocks());

const state = (waits: { rows: number; real: number } | undefined, more: object = {}) =>
  ({ botID: "B", messages: [], ...(waits ? { waits } : {}), ...more }) as Partial<ChatState> as ChatState;
const update = (panel: TicketPanel, next: ChatState) => panel.update(next, document.createElement("div"));
const pane = () => document.querySelector<HTMLElement>(".ticket-panel")!;
const folded = () => pane().classList.contains("folded");
/** The chat counts something and the app answers with these rows. */
const answer = (panel: TicketPanel, rows: WaitRow[], more: object = {}) => {
  update(panel, state({ rows: rows.length, real: rows.filter(each => each.real).length }, more));
  panel.setWaits("B", rows);
};
const row = (more: Partial<WaitRow> = {}): WaitRow => ({ id: "w1", kind: "worker", name: "Trainer", real: true, on: { type: "command", text: "npm run train" },
  startedAt: Date.now() - 180_000, output: true, line: "epoch 3/10", changedAt: Date.now() - 120_000, ...more });

const idle = (more: Partial<WaitRow> = {}) => row({ id: "w2", real: false, on: { type: "working", text: "Read main.ts" }, output: undefined, line: undefined, changedAt: undefined, ...more });

it("opens by itself when something waits, shows the row, and goes away when nothing is at work", () => {
  const panel = new TicketPanel(box);
  update(panel, state(undefined));
  expect(pane().hidden).toBe(true);
  update(panel, state({ rows: 1, real: 1 }));
  expect(posted).toEqual([{ type: "waitRows", peek: true }]);
  panel.setWaits("B", [row()]);
  expect(folded()).toBe(false);
  expect(document.body.classList.contains("tickets-open")).toBe(true);
  // Now open: the rows are asked for with their output.
  expect(posted.at(-1)).toEqual({ type: "waitRows" });
  const text = document.querySelector(".wait-row")!.textContent!;
  expect(text).toContain("Trainer");
  expect(text).toContain("Waiting for a command · npm run train");
  expect(text).toContain("epoch 3/10");
  expect(text).toContain("No new output for");
  update(panel, state(undefined));
  expect(pane().hidden).toBe(true);
  expect(document.body.classList.contains("tickets-open")).toBe(false);
});

it("shows the bot's own command while the reply is still being written, before the chat counts it", () => {
  const panel = new TicketPanel(box);
  update(panel, state(undefined, { working: true }));
  expect(posted).toEqual([{ type: "waitRows", peek: true }]);
  panel.setWaits("B", []);
  expect(pane().hidden).toBe(true);
  panel.setWaits("B", [row({ id: "task:t", kind: "command" })]);
  expect(pane().hidden).toBe(false);
  expect(folded()).toBe(false);
});

it("stays a small chip for ordinary running workers, without moving the chat, until pressed or revealed", () => {
  const panel = new TicketPanel(box);
  answer(panel, [idle(), idle({ id: "w3" })]);
  expect(folded()).toBe(true);
  expect(pane().classList.contains("chip")).toBe(true);
  expect(pane().querySelector(".ticket-count")!.textContent).toBe("2");
  expect(document.body.className).toBe("");
  expect(posted).toEqual([{ type: "waitRows", peek: true }]);
  pane().querySelector<HTMLButtonElement>("button")!.click();
  expect(folded()).toBe(false);
  const words = document.querySelector(".wait-row")!.textContent!;
  expect(words).toContain("Read main.ts");
  expect(words).not.toContain("Waiting");
  expect(document.querySelector(".wait-line, .wait-none")).toBeNull();
  expect(document.querySelector(".wait-ask")).toBeTruthy();
});

it("once open does not close when the bot replies or a wait ends while workers run", () => {
  const panel = new TicketPanel(box);
  answer(panel, [row(), idle()]);
  answer(panel, [idle(), idle({ id: "w3" })], { working: true });
  expect(folded()).toBe(false);
  update(panel, state(undefined));
  answer(panel, [idle()]);
  expect(folded()).toBe(true);
  panel.reveal();
  expect(folded()).toBe(false);
});

it("after an answer with no rows, a later worker only at work is a chip again, and a new wait opens the pane", () => {
  const panel = new TicketPanel(box);
  answer(panel, [row()]);
  expect(folded()).toBe(false);
  // A worker that ended lately keeps the chat asking with nothing counted (renderer/payload.ts).
  answer(panel, []);
  expect(pane().hidden).toBe(true);
  answer(panel, [idle()]);
  expect(folded()).toBe(true);
  expect(document.body.className).toBe("");
  answer(panel, []);
  answer(panel, [row()]);
  expect(folded()).toBe(false);
});

it("keeps an open pane through a short gap of a turn at work, a late answer and another chat's empty one", () => {
  const panel = new TicketPanel(box);
  answer(panel, [row()], { working: true });
  answer(panel, [], { working: true });
  answer(panel, [idle()], { working: true });
  expect(folded()).toBe(false);
  // Counted again before the rows are answered: the empty answer still held says nothing of them.
  answer(panel, [], { working: true });
  update(panel, state({ rows: 1, real: 0 }));
  panel.setWaits("B", [idle()]);
  expect(folded()).toBe(false);
  answer(panel, [], { botID: "C" });
  answer(panel, [idle()]);
  expect(folded()).toBe(false);
});

it("keeps a fold you made, also for a new wait and a new page, apart from the ticket pane's", () => {
  const press = () => pane().querySelector<HTMLButtonElement>(".ticket-head button")!.click();
  const tickets = { ticketMode: true, tickets: { items: [], target: null, picked: false, running: [] } };
  const panel = new TicketPanel(box);
  answer(panel, [row()]);
  press();
  expect(folded()).toBe(true);
  update(panel, state(undefined));
  answer(panel, [row()]);
  expect(folded()).toBe(true);
  // Ticket mode's pane was never folded.
  update(panel, state(undefined, tickets));
  expect(folded()).toBe(false);
  document.body.innerHTML = "";
  localStorage.clear();
  const again = new TicketPanel(box);
  update(again, state(undefined, tickets));
  press();
  answer(again, [row()]);
  expect(folded()).toBe(false);
});

it("shows no pane before an answer, and keeps the last rows when a read fails", () => {
  const panel = new TicketPanel(box);
  update(panel, state({ rows: 1, real: 1 }));
  panel.setWaits("B", null);
  expect(pane().hidden).toBe(true);
  expect(document.body.className).toBe("");
  panel.setWaits("B", [row()]);
  panel.setWaits("B", null);
  expect(document.querySelector(".wait-row")!.textContent).toContain("epoch 3/10");
});

it("claims nothing about output from a peek, and a late peek does not take a full read away", () => {
  const panel = new TicketPanel(box);
  const peeked = row({ unread: true, output: undefined, line: undefined, changedAt: undefined });
  answer(panel, [peeked]);
  expect(folded()).toBe(false);
  expect(document.querySelector(".wait-line, .wait-none, .wait-since")).toBeNull();
  panel.setWaits("B", [row({ stalled: true })]);
  panel.setWaits("B", [peeked]);
  expect(document.querySelector(".wait-line")!.textContent).toBe("epoch 3/10");
  expect(document.querySelector(".wait-since")!.textContent).toContain("Possibly stuck");
});

it("drops the old output when the same row now waits for something else", () => {
  const panel = new TicketPanel(box);
  const other = row({ on: { type: "command", text: "npm run eval" }, unread: true, output: undefined, line: undefined, changedAt: undefined });
  answer(panel, [row({ stalled: true })]);
  panel.setWaits("B", [other]);
  expect(document.querySelector(".wait-row")!.textContent).toContain("npm run eval");
  expect(document.querySelector(".wait-line, .wait-since")).toBeNull();
});

it("is not on the read-only excerpt", () => {
  const chat = { ...state({ rows: 1, real: 1 }), messages: [] } as ChatState;
  expect(excerptState(chat, [], () => null).waits).toBeUndefined();
});

it("quotes the row on a press, sending nothing and leaving the box alone, and opens the worker on a press elsewhere", () => {
  const touched = vi.fn();
  const panel = new TicketPanel({ ...box, setText: touched, append: touched });
  answer(panel, [row({ stalled: true, progress: { current: 93, total: 288, percent: 32.3 }, label: "runs done", said: "Next: angles." })]);
  const quote = document.querySelector<HTMLButtonElement>(".wait-ask")!;
  expect(quote.title).toBe("Quote this");
  expect(quote.getAttribute("aria-label")).toBe(quote.title);
  posted = [];
  quote.click();
  expect(quote.disabled).toBe(false);
  expect(posted).toEqual([{ type: "quoteWaiting", id: "w1", name: "Trainer", shown: expect.any(String) }]);
  expect((posted[0] as { shown: string }).shown.split("\n")).toEqual([
    "Waiting for a command · npm run train", "Progress: runs done 93 / 288", "Newest output: epoch 3/10", "Latest words: Next: angles.",
    expect.stringContaining("Possibly stuck"),
  ]);
  expect(touched).not.toHaveBeenCalled();
  posted = [];
  document.querySelector<HTMLElement>(".wait-what")!.click();
  expect(posted).toEqual([{ type: "peekWorker", id: "w1", name: "Trainer" }]);
});

it("marks a command's row as a command, and says a progress that could not be read", () => {
  const panel = new TicketPanel(box);
  answer(panel, [row({ id: "task:r:t", kind: "command", name: "Sweep", label: "runs done", unreadable: true, line: undefined, changedAt: undefined })]);
  posted = [];
  document.querySelector<HTMLButtonElement>(".wait-ask")!.click();
  expect(posted).toEqual([{ type: "quoteWaiting", id: "task:r:t", name: "Sweep", command: true,
    shown: "Waiting for a command · npm run train\nruns done Progress could not be read" }]);
});

it("adds the details to ticket mode's own worker row and lists nothing twice", () => {
  const panel = new TicketPanel(box);
  update(panel, state({ rows: 2, real: 2 }, { ticketMode: true, tickets: { items: [], target: null, picked: false,
    running: [{ matter: "g:a", title: "A", rows: [{ id: "w1", kind: "worker", state: "running", name: "Trainer" }] }] } }));
  panel.setWaits("B", [row(), row({ id: "task:r:t", kind: "command", name: "Sweep" })]);
  expect(document.querySelectorAll(".run-row")).toHaveLength(1);
  expect(document.querySelector(".run-row")!.textContent).toContain("epoch 3/10");
  expect(document.querySelector(".run-row .wait-ask")).toBeTruthy();
  expect([...document.querySelectorAll<HTMLElement>(".wait-row")].map(each => each.dataset.wait)).toEqual(["task:r:t"]);
});

it("shows a wait's label, a bar with its numbers and the worker's last words, the command only in the tooltip", () => {
  const panel = new TicketPanel(box);
  answer(panel, [row({ on: { type: "check", text: "288 runs on 5090-1" }, output: undefined, line: undefined, changedAt: undefined, lastCheck: Date.now() - 120_000,
    progress: { current: 93, total: 288, percent: 32.3 }, said: "I collect the angles next.", command: "ssh 5090-1 ./check.sh" })]);
  const what = document.querySelector<HTMLElement>(".wait-what")!;
  expect(what.textContent).toBe("288 runs on 5090-1");
  expect(what.title).toBe("ssh 5090-1 ./check.sh");
  expect(document.querySelector<HTMLElement>(".wait-progress .run-bar i")!.style.width).toBe("32.3%");
  expect(document.querySelector(".wait-count")!.textContent).toBe("93 / 288");
  expect(document.querySelector(".wait-said")!.textContent).toBe("I collect the angles next.");
  expect(document.querySelector(".wait-row")!.textContent).not.toContain("ssh 5090-1");
});

it("says there is no progress, or that it could not be read, and draws no bar", () => {
  const panel = new TicketPanel(box);
  answer(panel, [row({ on: { type: "working", text: "Run all 144 runs" }, command: "ssh box run", output: undefined, line: undefined, changedAt: undefined })]);
  expect(document.querySelector(".wait-row")!.textContent).toContain("No progress info");
  expect(document.querySelector(".run-bar")).toBeNull();
  answer(panel, [row({ label: "runs done", unreadable: true })]);
  expect(document.querySelector(".wait-row")!.textContent).toContain("Progress could not be read");
  expect(document.querySelector(".wait-row")!.textContent).not.toContain("No progress info");
  expect(document.querySelector(".wait-label")!.textContent).toBe("runs done");
  expect(document.querySelector(".run-bar")).toBeNull();
});

it("keeps the current step as the headline: a registered label goes with its numbers, or with the printed line", () => {
  const panel = new TicketPanel(box);
  const now = { on: { type: "working", text: "Write the report" } as const, label: "runs done", command: "ls done | wc -l", output: undefined, changedAt: undefined };
  answer(panel, [row({ ...now, line: undefined, progress: { current: 55, total: 144, percent: 38.2 } })]);
  expect(document.querySelector(".wait-what")!.textContent).toBe("Write the report");
  expect(document.querySelector<HTMLElement>(".wait-what")!.title).toBe("Write the report");
  expect(document.querySelector(".wait-progress .wait-label")!.textContent).toBe("runs done");
  expect(document.querySelector<HTMLElement>(".wait-label")!.title).toBe("ls done | wc -l");
  answer(panel, [row({ ...now, line: "55" })]);
  expect(document.querySelector(".wait-label")!.textContent).toBe("runs done");
  expect(document.querySelector(".wait-line")!.textContent).toBe("55");
  expect(document.querySelector(".wait-row")!.textContent).not.toContain("No progress info");
});

it("an open pane's bar stays through a peek, but not past what a progress command says", () => {
  const panel = new TicketPanel(box);
  const bar = { current: 1, total: 4, percent: 25 };
  const peeked = row({ unread: true, output: undefined, line: undefined, changedAt: undefined });
  answer(panel, [row({ progress: bar })]);
  panel.setWaits("B", [peeked]);
  expect(document.querySelector(".wait-count")!.textContent).toBe("1 / 4");
  answer(panel, [row({ label: "runs done", progress: bar })]);
  panel.setWaits("B", [{ ...peeked, label: "runs done" }]);
  expect(document.querySelector(".wait-count")).toBeNull();
});

// A registered progress is something to see (2026-12-27: 「他寫進度條登記了。但是我沒看到啊」): the worker is only at work,
// so nothing "waits", yet its bar must not sit unseen behind the clock chip.
const bar = (current: number, total: number) => ({ current, total, percent: Math.round(1000 * current / total) / 10 });
const counted = (current: number, more: Partial<WaitRow> = {}) => idle({ label: "main runs", command: "ls | wc -l", progress: bar(current, 146), ...more });
const unfold = () => pane().querySelector<HTMLButtonElement>("button")!.click();
const fold = () => pane().querySelector<HTMLButtonElement>(".ticket-head button")!.click();
const far = () => pane().querySelector<HTMLElement>(".wait-chip-far");

it("opens by itself for a running worker with a registered progress, also from a peek", () => {
  const panel = new TicketPanel(box);
  answer(panel, [idle()]);
  expect(folded()).toBe(true);
  answer(panel, [counted(1, { unread: true })]);
  expect(folded()).toBe(false);
  expect(document.body.classList.contains("tickets-open")).toBe(true);
  expect(document.querySelector(".wait-count")!.textContent).toBe("1 / 146");
  // Still not something that waits.
  expect(document.querySelector(".wait-row.real")).toBeNull();
});

it("stays folded once you fold it, through new progress and a new page", () => {
  const panel = new TicketPanel(box);
  answer(panel, [counted(1)]);
  fold();
  answer(panel, [counted(2)]);
  answer(panel, [counted(3), idle({ id: "w3" })]);
  expect(folded()).toBe(true);
  answer(panel, []);
  answer(panel, [counted(4)]);
  expect(folded()).toBe(true);
  document.body.innerHTML = "";
  const again = new TicketPanel(box);
  answer(again, [counted(5)]);
  expect(folded()).toBe(true);
});

it("shows on the folded chip how far the first row with a progress is, updated by a peek, naming the job", () => {
  const panel = new TicketPanel(box);
  answer(panel, [counted(1)]);
  fold();
  expect(far()!.textContent).toBe("1/146");
  expect(far()!.title).toBe("main runs · 1 / 146");
  panel.setWaits("B", [idle({ id: "w3" }), counted(2, { unread: true }), counted(90, { id: "w4", label: "other" })]);
  expect(far()!.textContent).toBe("2/146");
  // Too long for the chip, or no total: a whole percent.
  panel.setWaits("B", [counted(1, { progress: bar(1234, 3000) })]);
  expect(far()!.textContent).toBe("41%");
  panel.setWaits("B", [counted(1, { progress: { percent: 39.6 } })]);
  expect(far()!.textContent).toBe("39%");
  expect(far()!.title).toBe("main runs · 39.6%");
  unfold();
  expect(far()).toBeNull();
});

it("keeps the chip as it was without a number to show", () => {
  const panel = new TicketPanel(box);
  answer(panel, [idle()]);
  const plain = pane().innerHTML;
  expect(pane().classList.contains("counted")).toBe(false);
  answer(panel, [counted(1)]);
  fold();
  expect(pane().classList.contains("counted")).toBe(true);
  panel.setWaits("B", [idle({ label: "main runs", unreadable: true })]);
  expect(far()).toBeNull();
  expect(pane().classList.contains("counted")).toBe(false);
  expect(pane().innerHTML).toBe(plain);
});

it("says so when the shell's bridge refuses a message for the chat page, not while it is unbound", () => {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  let stamp: object | null = {};
  Object.defineProperty(window, "botling", { value: { editorHost: { current: () => stamp, post: () => false } }, configurable: true });
  try {
    postToChat({ botling: "waitRows", botID: "B", rows: null });
    expect(said.mock.calls).toEqual([["Botling chat bridge refused a waitRows message"]]);
    stamp = null;
    postToChat({ botling: "waitRows", botID: "B", rows: null });
    expect(said).toHaveBeenCalledTimes(1);
  } finally {
    delete (window as { botling?: unknown }).botling;
  }
});
