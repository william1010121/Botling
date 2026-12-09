// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { htmlRenderCard, setHtmlRenderCard } from "../../../Web/src/html-render-card";
import type { ComponentInfo } from "../../../Web/src/types";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO } from "../../src/contract/html-render";

const ref = { id: "1".repeat(64), title: "Sales" };
const info: ComponentInfo = { ...HTML_RENDER_INFO, sizes: ["4x2"], working: false, hasPrevious: false };

afterEach(() => {
  document.body.replaceChildren();
});

function mount(messageId = "reply") {
  const card = htmlRenderCard("bot", messageId, ref);
  document.body.append(card);
  return card;
}

it("keeps the measured height on remount, with a skeleton until the document resolves", async () => {
  const read = async () => "PCFkb2N0eXBlIGh0bWw+";
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, read);
  const first = mount();
  expect(first.querySelector(".md-plot-skeleton")).not.toBeNull();
  await Promise.resolve();
  const frame = first.querySelector("iframe")!;
  window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { ccb: "size", height: 287 } }));
  await Promise.resolve();
  expect(first.querySelector(".md-plot-skeleton")).toBeNull();
  first.remove();
  const redraw = mount();
  expect(redraw.style.minHeight).toBe("287px");
  expect(redraw.querySelector(".md-plot-skeleton")).not.toBeNull();
  expect(mount("another-reply").style.minHeight).not.toBe("287px");
});

it("adds an icon toolbar in the host and closes the enlarged document on Escape", async () => {
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => "PCFkb2N0eXBlIGh0bWw+");
  const card = mount();
  await Promise.resolve();
  const frame = card.querySelector("iframe")!;
  window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { ccb: "size", height: 287 } }));
  await Promise.resolve();

  const hover = (on: boolean) => {
    window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { ccb: "hover", on } }));
  };
  hover(true);
  expect(card.classList.contains("hovered")).toBe(true);
  hover(false);
  expect(card.classList.contains("hovered")).toBe(false);
  const button = card.querySelector<HTMLButtonElement>(":scope > .md-plot-actions button")!;
  expect(button.querySelector("svg")).not.toBeNull();
  expect(button.title).toBe(button.getAttribute("aria-label"));

  // jsdom has a dialog element but no native top-layer or Escape-to-cancel implementation.
  const dialog = HTMLDialogElement.prototype;
  Object.defineProperties(dialog, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event("close")); } },
  });
  try {
    button.click();
    const opened = document.querySelector("dialog[open]")!;
    expect(opened.getAttribute("aria-label")).toBe(ref.title);
    expect(opened.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
    const sendEscape = (source: Window | null) => {
      window.dispatchEvent(new MessageEvent("message", { source, data: { ccb: "html-render-escape" } }));
    };
    sendEscape(frame.contentWindow);
    expect(document.querySelector("dialog[open]")).toBe(opened);
    sendEscape(opened.querySelector("iframe")!.contentWindow);
    expect(document.querySelector("dialog")).toBeNull();
    expect(card.querySelector("iframe")).toBe(frame);
  } finally {
    Reflect.deleteProperty(dialog, "showModal");
    Reflect.deleteProperty(dialog, "close");
  }
});

it.each([
  "../../../desktop/common-skills/bundled/chart/",
  "../../../core-v5/plugins/botling.cards/skills/chart/",
])("uses runtime colors in the native bar chart example under %s", (base) => {
  const example = readFileSync(new URL(base + "assets/fixtures/a001.json", import.meta.url), "utf8");
  const recipe = readFileSync(new URL(base + "references/a001.md", import.meta.url), "utf8");
  expect(example).toContain("var(--c1)");
  expect(recipe).toContain("var(--fg");
  expect(example + recipe).not.toMatch(/#[\da-f]{3,8}\b|rgba?\(/i);
});
