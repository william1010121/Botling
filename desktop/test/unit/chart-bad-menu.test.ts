// @vitest-environment jsdom
// A chat chart's ⋯ → 「這張不好」 (Web/src/html-render-card.ts): only where the chat offers it, one optional line of words, one
// `badChart` action per box; the payload offers it only in a chat that can be used, never while a subagent is watched.
import { afterEach, describe, expect, it, vi } from "vitest";
import { sent } from "../../../Web/src/bridge";
import { badChart, htmlRenderCard, setHtmlRenderCard } from "../../../Web/src/html-render-card";
import { setLanguage } from "../../../Web/src/i18n";
import { feedback, replyTools } from "../../../Web/src/messages";
import type { ChatState, ComponentInfo } from "../../../Web/src/types";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO } from "../../src/contract/html-render";
import type { BotView } from "../../src/contract";
import { chatState } from "../../src/renderer/payload";

const ref = { id: "a".repeat(64), title: "Sales" };
const info: ComponentInfo = { ...HTML_RENDER_INFO, sizes: ["4x2"], working: false, hasPrevious: false };

afterEach(() => {
  document.body.replaceChildren();
  sent.length = 0;
  badChart.enabled = false;
  feedback.enabled = false;
  vi.restoreAllMocks();
});

async function mount(html: string | null = "PCFkb2N0eXBlIGh0bWw+") {
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => html);
  const card = htmlRenderCard("bot", "reply", ref);
  document.body.append(card);
  await vi.waitFor(() => { if (!card.querySelector(".md-plot-actions")) throw new Error("not shown yet"); });
  return card;
}

describe("a chart card's ⋯ → 「這張不好」", () => {
  it("opens a one-line box from the menu and sends the chart, its reply and the words once", async () => {
    setLanguage("zh-Hant");
    badChart.enabled = true;
    const card = await mount();
    const more = card.querySelector<HTMLButtonElement>(".md-plot-actions .chart-more")!;
    expect(more.getAttribute("aria-label")).toBe("更多");
    expect(more.querySelector("svg")).not.toBeNull();
    more.click();
    const menu = document.querySelector<HTMLElement>(".chart-menu")!;
    expect(menu.getAttribute("role")).toBe("menu");
    expect(card.classList.contains("hovered")).toBe(true);
    const item = menu.querySelector<HTMLButtonElement>("[role=menuitem]")!;
    expect(item.textContent).toBe("這張不好");
    item.click();
    expect(document.querySelector(".chart-menu")).toBeNull();
    const box = document.querySelector<HTMLElement>(".report")!;
    expect(box.querySelector(".report-title")!.textContent).toBe("這張圖哪裡不好？");
    const field = box.querySelector("textarea")!;
    expect(field.rows).toBe(1);
    field.value = "  標籤重疊 ";
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(sent).toEqual([{ type: "badChart", messageID: "reply", renderID: ref.id, text: "標籤重疊" }]);
    expect(document.querySelector(".report")).toBeNull();
    expect(card.classList.contains("hovered")).toBe(false);
  });

  it("sends with no words from the Send button too, once for a double click", async () => {
    badChart.enabled = true;
    const card = await mount();
    card.querySelector<HTMLButtonElement>(".chart-more")!.click();
    document.querySelector<HTMLButtonElement>(".chart-menu [role=menuitem]")!.click();
    const send = document.querySelector<HTMLButtonElement>(".report .send")!;
    send.click();
    send.click();
    expect(sent).toEqual([{ type: "badChart", messageID: "reply", renderID: ref.id, text: "" }]);
  });

  it("Escape, a press outside or ⋯ again closes the menu without sending", async () => {
    badChart.enabled = true;
    const card = await mount();
    const more = card.querySelector<HTMLButtonElement>(".chart-more")!;
    more.click();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(document.querySelector(".chart-menu")).toBeNull();
    more.click();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(document.querySelector(".chart-menu")).toBeNull();
    more.click();
    more.click();
    expect(document.querySelector(".chart-menu")).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(sent).toEqual([]);
  });

  it("is not offered where the chat does not offer it, nor on a chart whose document could not be read", async () => {
    expect((await mount()).querySelector(".chart-more")).toBeNull();
    badChart.enabled = true;
    expect((await mount(null)).querySelector(".chart-more")).toBeNull();
  });

  it("replyTools turns it on only for a chat that offers it, and off while a subagent is watched; a change redraws", () => {
    const base = { botID: "bot", messages: [] } as unknown as ChatState;
    expect(replyTools({ ...base, badChart: true })).toBe(true);
    expect(badChart.enabled).toBe(true);
    expect(replyTools({ ...base, badChart: true })).toBe(false);
    expect(replyTools({ ...base, badChart: true, subagent: { id: "s" } } as ChatState)).toBe(true);
    expect(badChart.enabled).toBe(false);
    expect(replyTools({ ...base })).toBe(false);
  });

  it("the chat payload offers it in a chat that can be used, not in one with a problem (read-only)", () => {
    const bot: BotView = { id: "B", name: "shop", role: "manager", avatar: "circle", folder: "/x", phase: "awake", working: false, approvals: 0, unread: 0,
      subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
    const chat = { botId: "B", messages: [], running: null, live: [] };
    expect(chatState(bot, chat).state.badChart).toBe(true);
    expect(chatState({ ...bot, problem: "Its chat file cannot be read." }, chat).state.badChart).toBe(false);
  });
});
