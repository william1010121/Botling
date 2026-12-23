// Ticket mode's controls and list (tickets.ts): what the composer's ticket says, labels only with the mode on, the list
// folded in a narrow window, and one report per press.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setComposerHost } from "../src/composer-host";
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

  it("asks for a report once however fast it is pressed, on that ticket", async () => {
    new TicketPanel(box).update(state(), list());
    const button = () => document.querySelector<HTMLButtonElement>(".ticket-row > .ticket-icon")!;
    button().click();
    button().click();
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect(send).toHaveBeenCalledTimes(1);
    expect(configureModels).toHaveBeenCalledWith("B", { ticketTarget: "T-05" });
  });
});
