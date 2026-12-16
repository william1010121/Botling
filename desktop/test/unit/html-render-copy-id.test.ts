// @vitest-environment jsdom
// An html_render card's copy icon (Web/src/html-render-card.ts): copies exactly the card's render id (what the bot wrote as
// `<render id="…"/>`), shows ✓ briefly, and is absent when the card has no id.
import { afterEach, describe, expect, it, vi } from "vitest";
import { htmlRenderCard, setHtmlRenderCard } from "../../../Web/src/html-render-card";
import { setLanguage } from "../../../Web/src/i18n";
import type { ComponentInfo } from "../../../Web/src/types";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO } from "../../src/contract/html-render";

const info: ComponentInfo = { ...HTML_RENDER_INFO, sizes: ["4x2"], working: false, hasPrevious: false };
const id = "9f".repeat(32);

afterEach(() => {
  document.body.replaceChildren();
  setLanguage("en");
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "clipboard");
});

async function mount(ref: { id: string; title: string }, html: string | null = "PCFkb2N0eXBlIGh0bWw+") {
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => html);
  const card = htmlRenderCard("bot", "reply", ref);
  document.body.append(card);
  await vi.waitFor(() => { if (!card.querySelector(".md-plot-actions")) throw new Error("not shown yet"); });
  return card;
}

function stubClipboard() {
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  return writeText;
}

describe("an html_render card's copy-id icon", () => {
  it("is an icon (no text) in the card's toolbar, named in en and zh-Hant", async () => {
    const card = await mount({ id, title: "Sales" });
    const button = card.querySelector<HTMLButtonElement>(".md-plot-actions .chart-copy-id")!;
    expect(button).not.toBeNull();
    expect(button.querySelector("svg")).not.toBeNull();
    expect(button.textContent).toBe("");
    expect(button.getAttribute("aria-label")).toBe("Copy render ID");
    expect(button.title).toBe("Copy render ID");
    // First in the toolbar, before Enlarge.
    expect(card.querySelector(".md-plot-actions")!.firstElementChild).toBe(button);
    document.body.replaceChildren();
    setLanguage("zh-Hant");
    const zh = await mount({ id, title: "Sales" });
    expect(zh.querySelector(".chart-copy-id")!.getAttribute("aria-label")).toBe("複製 render id");
  });

  it("copies exactly the render id and shows ✓, then goes back to the copy icon", async () => {
    const writeText = stubClipboard();
    const card = await mount({ id, title: "Sales" });
    const button = card.querySelector<HTMLButtonElement>(".chart-copy-id")!;
    const resting = button.innerHTML;
    vi.useFakeTimers();
    try {
      button.click();
      await vi.waitFor(() => { if (!button.classList.contains("copied")) throw new Error("not copied yet"); });
      expect(writeText.mock.calls).toEqual([[id]]);
      expect(button.innerHTML).not.toBe(resting);
      vi.advanceTimersByTime(1_600);
      expect(button.classList.contains("copied")).toBe(false);
      expect(button.innerHTML).toBe(resting);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays on a card whose page could not be read (the id still names it)", async () => {
    const card = await mount({ id, title: "Sales" }, null);
    expect(card.querySelector(".chart-copy-id")).not.toBeNull();
    expect(card.querySelector('[aria-label="Enlarge"]')).toBeNull();
  });

  it("is absent when the card has no render id", async () => {
    const card = await mount({ id: "", title: "Sales" });
    expect(card.querySelector(".chart-copy-id")).toBeNull();
    expect(card.querySelector(".md-card-copy")).toBeNull();
  });
});
