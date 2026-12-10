// @vitest-environment jsdom
// Chart width (user, 2026-12-10, reading in the board layout: 「我想要的是圖表的寬度應該要跟我的對話一樣吧。」). An html_render
// chart is as wide as the text column of its reply: in the bubble and the board style, at any window width (every
// `@media` rule counts), alone or beside another chart. No 728px cap, no centring, no side inset of its own.
import { afterEach, describe, expect, it } from "vitest";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import { setHtmlRenderCard } from "../../../Web/src/html-render-card";
import { botBody } from "../../../Web/src/message-body";
import type { ComponentInfo, MessageView } from "../../../Web/src/types";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO } from "../../src/contract/html-render";
import { parseCssRules } from "../helpers/css-rules";

const rules = parseCssRules(readChatCss());
const info: ComponentInfo = { ...HTML_RENDER_INFO, sizes: ["4x2"], working: false, hasPrevious: false };
const first = { id: "1".repeat(64), title: "Sales" };
const second = { id: "2".repeat(64), title: "Costs" };

afterEach(() => {
  document.body.replaceChildren();
  document.body.className = "";
});

function reply(text: string, htmlRenders: MessageView["htmlRenders"]): HTMLElement {
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async () => null);
  const bubble = botBody({
    id: "width", role: "bot", text, stamp: null, avatar: null,
    choices: null, chosen: null, answer: null, open: false, htmlRenders,
    attachments: null, replyTo: null, replyPreview: null, openable: false,
  }, {}, "bot");
  document.body.append(bubble);
  return bubble;
}

const zero = (value: string) => /^0(?:px)?$/.test(value);
/** The left and right parts of a `margin` / `padding` shorthand. */
const sides = (value: string) => {
  const parts = value.split(/\s+/);
  return [parts[parts.length === 4 ? 3 : parts.length > 1 ? 1 : 0]!, parts[1] ?? parts[0]!];
};

/**
 * Every declaration of the chat stylesheet that could move `element`'s left or right edge off its parent's content
 * edges, from any rule whose selector matches it (all media at once: the narrow window too). `[]`: it spans its parent.
 */
function edgeMovers(element: Element): string[] {
  const found: string[] = [];
  for (const rule of rules) {
    const selectors = rule.selectors.filter(selector => {
      if (selector.includes("::")) return false;
      try { return element.matches(selector); } catch { return false; }
    });
    if (!selectors.length) continue;
    for (const [property, value] of rule.decls) {
      const moves =
        property === "width" ? value !== "100%" && value !== "auto"
        : property === "max-width" ? value !== "none" && value !== "100%"
        : /^(?:margin|padding)$/.test(property) ? !sides(value).every(zero)
        : /^(?:margin|padding)-(?:left|right|inline|inline-start|inline-end)$/.test(property) ? !value.split(/\s+/).every(zero)
        : property === "justify-self" ? value !== "stretch" && value !== "auto"
        : false;
      if (moves) found.push(`${selectors.join(", ")} { ${property}: ${value} }`);
    }
  }
  return found;
}

/** The chain from `element` up to (not including) the bubble: each must span its parent for the edges to match. */
function chain(element: Element, bubble: Element): Element[] {
  const out: Element[] = [];
  for (let node: Element | null = element; node && node !== bubble; node = node.parentElement) out.push(node);
  return out;
}

describe.each([["bubble", ""], ["board", "chat-board"]])("an html_render chart in the %s style", (_style, bodyClass) => {
  it("spans the reply's text column: same left and right edges as the text, no cap and no centring", () => {
    if (bodyClass) document.body.classList.add(bodyClass);
    const bubble = reply(`Opening paragraph.\n<render id="${first.id}"/>\nClosing paragraph.`, [first]);
    const card = bubble.querySelector(".chat-html-render")!;
    expect(card.parentElement).toBe(bubble);
    const text = [...bubble.querySelectorAll(".markdown")];
    expect(text.length).toBeGreaterThan(0);
    for (const piece of text) expect(chain(piece, bubble).flatMap(edgeMovers), "text").toEqual([]);
    expect(edgeMovers(card), "chart").toEqual([]);
  });

  it("spans the whole row beside another chart, so both are as wide as the text", () => {
    if (bodyClass) document.body.classList.add(bodyClass);
    const bubble = reply(`Opening.\n<render id="${first.id}"/>\n<render id="${second.id}"/>\nClosing.`, [first, second]);
    const cards = [...bubble.querySelectorAll(".chat-html-render")];
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(chain(card, bubble).flatMap(edgeMovers), "chart").toEqual([]);
      if (card.parentElement === bubble) continue;
      // In a figure grid: the card takes every column, so the grid's width is its width.
      expect(card.parentElement!.matches(".figure-grid")).toBe(true);
      const spans = rules.filter(rule => rule.selectors.some(selector => {
        try { return card.matches(selector); } catch { return false; }
      })).map(rule => rule.decls.get("grid-column")).filter(Boolean);
      expect(spans.at(-1)).toBe("1 / -1");
    }
  });
});
