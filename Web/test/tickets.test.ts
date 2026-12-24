// Ticket mode's controls and list (tickets.ts): what the composer's ticket says, labels only with the mode on, the list
// folded in a narrow window, the arrow to the 研究工單 tab, and the pane's 在跑, width, details and filing buttons.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setComposerHost } from "../src/composer-host";
import * as bridge from "../src/bridge";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO } from "../../desktop/src/contract/html-render";
import { htmlRenderCard, setHtmlRenderCard } from "../src/html-render-card";
import { setLanguage } from "../src/i18n";
import { TicketControls, TicketPanel } from "../src/tickets";
import type { ChatState } from "../src/types";

const item = (id: string, title: string) => ({ id, title, state: "open", parent: null, conclusion: null, replies: ["r1"], parts: [], open: [] });
const state = (more: object = {}) => ({
  botID: "B", ticketMode: true, tickets: { items: [item("T-05", "Dark mode")], target: "T-05", picked: false }, ...more,
}) as unknown as ChatState;
const list = () => {
  const made = document.createElement("div");
  made.innerHTML = '<div class="row bot" data-id="r1"><div class="bot-bubble">Hi</div></div>';
  return made;
};
const box = { text: "", setText() {}, append() {}, focus() {} };
const configureModels = vi.fn(async () => {});
const send = vi.fn(async () => {});

beforeEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  setLanguage("zh-Hant");
  configureModels.mockClear();
  send.mockClear();
  setComposerHost({ configureModels, send } as unknown as Parameters<typeof setComposerHost>[0]);
});
afterEach(() => vi.unstubAllGlobals());

describe("the composer's ticket", () => {
  it("says what it is: a guess while automatic, the number and title once picked", () => {
    const controls = new TicketControls();
    controls.update(state());
    expect(controls.target.selectedOptions[0]!.text).toBe("自動（可能是 T-05 Dark mode）");
    controls.update(state({ tickets: { items: [item("T-05", "Dark mode")], target: "T-05", picked: true } }));
    expect(controls.target.selectedOptions[0]!.text).toBe("T-05 Dark mode");
    expect(controls.target.title).toContain("下一則訊息會歸到「T-05 Dark mode」");
  });
});

describe("the list", () => {
  it("puts an open question on a line of its own, once", () => {
    const input = { text: "Mine", setText(text: string) { this.text = text; }, append(text: string) { this.text += text; }, focus() {} };
    const panel = new TicketPanel(input);
    panel.update(state({ tickets: { items: [{ ...item("T-05", "Dark mode"), replies: [], open: ["Why?"] }], target: null, picked: false } }), list());
    document.querySelector<HTMLButtonElement>(".ticket-main")!.click();
    for (let press = 0; press < 2; press++) document.querySelector<HTMLButtonElement>(".ticket-detail .ticket-step")!.click();
    expect(input.text).toBe("Mine\nWhy?");
  });

  it("labels replies only with the mode on", () => {
    const panel = new TicketPanel(box);
    const replies = list();
    panel.update(state(), replies);
    expect(replies.querySelector(".ticket-label")?.textContent).toBe("T-05");
    panel.update(state({ ticketMode: false }), replies);
    expect(replies.querySelector(".ticket-label")).toBeNull();
  });

  it("starts as a strip in a narrow window", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {} }));
    new TicketPanel(box).update(state(), list());
    expect(document.querySelector(".ticket-panel")!.classList.contains("folded")).toBe(true);
    document.querySelector<HTMLButtonElement>(".ticket-panel button")!.click();
    expect(document.querySelector(".ticket-panel")!.classList.contains("folded")).toBe(false);
  });

  it("opens a ticket in the 研究工單 tab with its arrow, and offers no report of its own", () => {
    const post = vi.spyOn(bridge, "post").mockImplementation(() => {});
    new TicketPanel(box).update(state(), list());
    document.querySelector<HTMLButtonElement>('.ticket-row [aria-label="到研究工單打開"]')!.click();
    expect(post).toHaveBeenCalledWith({ type: "ticketPane", do: "open", row: "T-05" });
    expect(document.querySelector(".ticket-panel")!.textContent).not.toContain("整理成報告");
    expect(document.querySelector(".ticket-panel input[type=checkbox]")).toBeNull();
    post.mockRestore();
  });
});

describe("the pane", () => {
  const posted = () => vi.spyOn(bridge, "post").mockImplementation(() => {});
  const press = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click();
  const running = [{ matter: "g:spdim", title: "SPDIM", rows: [
    { id: "w1", kind: "worker", state: "running", name: "check", startedAt: Date.now() - 38 * 60_000 },
    { id: "run-1", kind: "run", state: "running", name: "train", current: 569, total: 800 },
    { id: "run-2", kind: "run", state: "approve", name: "far", host: "lab" },
    { id: "next:g:spdim", kind: "next", state: "waiting", name: "put it in the paper" },
  ] }];
  const tickets = (more: object = {}) => state({ tickets: { items: [item("T-05", "Dark mode")], target: null, picked: false, running }, ...more });

  it("shows what runs, with a bar only for numbers, and sends its buttons", () => {
    const post = posted();
    new TicketPanel(box).update(tickets(), list());
    expect([...document.querySelectorAll(".run-value")].map(value => value.textContent)).toEqual(["已 38 分", "569／800", "尚未允許讀取", ""]);
    expect(document.querySelectorAll(".run-bar")).toHaveLength(1);
    press('.run-row.approve [aria-label="允許讀取 lab"]');
    press('.run-row.next [aria-label="從清單移除"]');
    expect(post.mock.calls.map(call => call[0]).filter(message => (message as { do?: string }).do !== "watch")).toEqual([{ type: "ticketPane", do: "allow", host: "lab" }, { type: "ticketPane", do: "dismiss", row: "next:g:spdim" }]);
    post.mockRestore();
  });

  it("asks again after a turn that only drew and pinned a chart, so the reply's copy opens its steps", async () => {
    const post = posted(), renderId = "1".repeat(64);
    const sent = (type: string) => post.mock.calls.map(call => call[0] as { type: string; do?: string }).filter(message => message.type === type);
    setHtmlRenderCard(HTML_RENDER_COMPONENT, { ...HTML_RENDER_INFO, sizes: ["4x2"], working: false, hasPrevious: false }, async () => "PCFkb2N0eXBlIGh0bWw+");
    const panel = new TicketPanel(box);
    const turn = (working: boolean) => panel.update(tickets({ working, messages: [{ id: "reply", htmlRenders: [{ id: renderId, title: "c" }] }] }), list());
    turn(true);
    const reply = htmlRenderCard("B", "reply", { id: renderId, title: "c" });
    document.body.append(reply);
    await new Promise(resolve => setTimeout(resolve));
    const frame = reply.querySelector("iframe")!;
    const node = () => window.dispatchEvent(new MessageEvent("message", { data: { ccb: "open-step", step: "T-05" }, source: frame.contentWindow }));
    node();
    expect(sent("openTicketStep")).toEqual([]);
    post.mockClear();
    turn(false);
    expect(sent("ticketPane")).toContainEqual({ type: "ticketPane", do: "watch" });
    // The answer to that watch.
    panel.setCards("B", [{ key: "T-05", messageId: "reply", renderId, rev: "a" }]);
    node();
    expect(sent("openTicketStep")).toEqual([{ type: "openTicketStep", ticket: "T-05", step: "T-05" }]);
    post.mockRestore();
  });

  it("asks for its runs to be read only while it shows them", () => {
    vi.useFakeTimers();
    const post = posted();
    const panel = new TicketPanel(box);
    panel.update(tickets(), list());
    vi.advanceTimersByTime(10_000);
    expect(post.mock.calls.filter(call => (call[0] as { do?: string }).do === "watch").length).toBeGreaterThanOrEqual(2);
    press('[aria-label="收起"]');
    post.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(post).not.toHaveBeenCalled();
    expect(document.querySelector(".ticket-count.live")?.textContent).toBe("1");
    post.mockRestore();
    vi.useRealTimers();
  });

  it("is dragged wider and remembers it", () => {
    new TicketPanel(box).update(tickets(), list());
    const handle = document.querySelector(".ticket-resize")!;
    const pointer = (type: string, x: number) => handle.dispatchEvent(new MouseEvent(type, { clientX: x, button: 0, bubbles: true }));
    pointer("pointerdown", window.innerWidth - 280);
    pointer("pointermove", window.innerWidth - 400);
    pointer("pointerup", window.innerWidth - 400);
    expect(localStorage.getItem("botling.tickets.width")).toBe("400");
    document.body.innerHTML = "";
    new TicketPanel(box);
    expect(document.body.style.getPropertyValue("--ticket-w")).toBe("400px");
  });

  it("opens a ticket's details in place, with its report and each merged part's", () => {
    const post = posted();
    const merged = { ...item("T-05", "Dark mode"), replies: [], conclusion: "Follow the system.", report: "file:///p/.bot/tickets/T-05/report.md",
      parts: [{ id: "T-02", title: "Old", conclusion: null, replies: [], report: "file:///p/.bot/tickets/T-05/merged/T-02/report.html" }] };
    new TicketPanel(box).update(state({ tickets: { items: [merged], target: null, picked: false } }), list());
    press(".ticket-main");
    expect(document.querySelector(".ticket-text")!.textContent).toBe("Follow the system.");
    for (const button of document.querySelectorAll<HTMLButtonElement>('[aria-label="打開報告"]')) button.click();
    // Each opens the floating small report on its step (opening a ticket also asks for its pinned card).
    expect(post.mock.calls.map(call => call[0]).filter(action => (action as { type: string }).type === "openTicketStep")).toEqual([
      { type: "openTicketStep", ticket: "T-05", step: "T-05" }, { type: "openTicketStep", ticket: "T-05", step: "T-02" },
    ]);
    press('[aria-label="接著問"]');
    expect(configureModels).toHaveBeenCalledWith("B", { ticketTarget: "T-05" });
    press('[aria-label="返回"]');
    expect(document.querySelector(".ticket-main")).not.toBeNull();
    post.mockRestore();
  });

  it("offers to take a filing back on the reply, and a ticket of its own only for an old one", () => {
    const post = posted();
    const replies = list();
    const filed = (made: boolean) => state({ tickets: { items: [{ ...item("T-05", "Dark mode"), filed: [{ reply: "r1", made }] }], target: null, picked: false } });
    const panel = new TicketPanel(box);
    panel.update(filed(true), replies);
    expect(replies.querySelectorAll(".ticket-filed .ticket-icon")).toHaveLength(1);
    panel.update(filed(false), replies);
    const buttons = replies.querySelectorAll<HTMLButtonElement>(".ticket-filed .ticket-icon");
    expect(buttons).toHaveLength(2);
    buttons.forEach(button => button.click());
    expect(post.mock.calls.map(call => call[0]).filter(message => (message as { do?: string }).do !== "watch")).toEqual([{ type: "ticketPane", do: "unfile", reply: "r1" }, { type: "ticketPane", do: "split", reply: "r1" }]);
    post.mockRestore();
  });

  it("takes a picked ticket off the composer", () => {
    const controls = new TicketControls();
    controls.update(state());
    expect(controls.clear.hidden).toBe(true);
    controls.update(state({ tickets: { items: [item("T-05", "Dark mode")], target: "T-05", picked: true } }));
    controls.clear.click();
    expect(configureModels).toHaveBeenCalledWith("B", { ticketTarget: null });
  });
});

describe("what the pane says about a run and the step waiting on it", () => {
  const rows = (more: object[]) => state({ tickets: { items: [{ ...item("T-05", "Dark mode"), fresh: true, conclusion: "Yes." }], target: null, picked: false,
    running: [{ matter: "g:spdim", title: "SPDIM", rows: more }] } });
  const run = { id: "run-1", kind: "run", state: "running", name: "train" };

  it("says what the step waits for, that taking a run off does not stop it, and marks what was just filed", () => {
    new TicketPanel(box).update(rows([run, { id: "next:g:spdim", kind: "next", state: "waiting", name: "put it in", note: "train" }]), list());
    expect(document.querySelector(".run-after")!.textContent).toBe("等 train 跑完");
    expect(document.querySelector('.run-row.run [aria-label="不再追蹤（不會停掉這個工作）"]')).not.toBeNull();
    expect(document.querySelector(".ticket-row.fresh .ticket-conclusion")!.textContent).toBe("剛收進來 · Yes.");
  });

  it("shows a step that was not done as that", () => {
    new TicketPanel(box).update(rows([{ id: "next:g:spdim", kind: "next", state: "undone", name: "put it in" }]), list());
    expect(document.querySelector(".run-row.undone .run-value")!.textContent).toBe("未完成");
    expect(document.querySelector(".run-after")).toBeNull();
  });

  it("shows on the folded strip that a host still needs allowing", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {} }));
    new TicketPanel(box).update(rows([{ ...run, state: "approve", host: "lab" }]), list());
    expect(document.querySelector('.ticket-panel.folded .ticket-need[aria-label="需要你：有主機還沒允許讀取"]')).not.toBeNull();
    document.body.innerHTML = "";
    new TicketPanel(box).update(rows([run]), list());
    expect(document.querySelector(".ticket-need")).toBeNull();
  });
});
