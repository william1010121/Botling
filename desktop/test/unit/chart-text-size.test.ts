// Chart text size and placement (user, 2026-12-10, in the board layout: 「那一個圖表我覺得有點小嗎…應該要致中嗎」, then chose
// "C: centred, and the chart's own text one step up"). The 728px frame stays and nothing is zoomed, so a bot's preview
// matches the chat; the chart is centred in its note or bubble, and every place that tells a model the label size says
// 13–16px (body text about 14.5px, next to the chat's 15px).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import { renderDocument } from "../../src/core/app-tools/html-render";
import { appTools } from "../../src/core/app-tools/registry";
import { declarations, parseCssRules } from "../helpers/css-rules";

const chart = join(__dirname, "../../common-skills/bundled/chart");
const read = (path: string) => readFileSync(join(chart, path), "utf8");
/** Every px font size a stylesheet sets (`font-size: 13px`, `font: 650 16px/1.4 …`). */
const fontSizes = (css: string) =>
  [...css.matchAll(/\bfont(?:-size)?\s*:\s*(?:[^;{}]*?\s)?(\d+(?:\.\d+)?)px/g)].map(match => Number(match[1]));
const examples = ["a103", "a104", "a105", "a106"];

describe("the chart's own text is 13–16px everywhere a model is told it", () => {
  it("gives every engine the same 13–16px label range in html_preview", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      const description = appTools(engine).find(tool => tool.name === "html_preview")?.description ?? "";
      expect(description).toContain("Keep labels readable at 13–16px.");
      expect(description).not.toContain("11–14");
    }
  });

  it("says 13–16px in the chart skill and keeps the shared parts and the four examples inside it", () => {
    const skill = read("SKILL.md");
    expect(skill).toContain("文字 13–16px");
    expect(skill).not.toContain("11–14");
    for (const [name, css] of [["chart.css", read("assets/chart.css")],
      ...examples.map(id => [id, read(`assets/fixtures/${id}.html`)])]) {
      const sizes = fontSizes(css);
      expect(sizes.length, name).toBeGreaterThan(0);
      expect(sizes.filter(size => size < 13 || size > 16), name).toEqual([]);
    }
    for (const id of examples) {
      expect(declarations(parseCssRules(read(`assets/fixtures/${id}.html`).replace(/^[\s\S]*?<style>|<\/style>[\s\S]*$/g, "")), ".chart")
        .get("font"), id).toMatch(/^14\.5px\//);
    }
  });

  it("gives attachments a 14.5px body and 13–16px title styles by default", () => {
    const base = renderDocument("<p>x</p>").match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
    expect(declarations(parseCssRules(base), "body").get("font")).toBe("14.5px var(--font)");
    expect(fontSizes(base).filter(size => size < 13 || size > 16)).toEqual([]);
  });
});

describe("the chart card in chat", () => {
  const rules = parseCssRules(readChatCss());

  it("is centred at up to 728px in a note or bubble, and its toolbar and loading state follow it", () => {
    const card = declarations(rules, ".chat-html-render");
    expect([card.get("width"), card.get("max-width"), card.get("position")]).toEqual(["100%", "728px", "relative"]);
    // The card is always a wide part of its bubble (message-body.ts appendWide), whose reset zeroes the side margins
    // (`.bubble.wide > .wide-part`): the centring is as specific as that reset and comes after it, so it wins.
    const at = (selector: string) => rules.findIndex(rule => rule.selectors.includes(selector));
    for (const [centred, reset] of [[".bubble.wide > .chat-html-render", ".bubble.wide > .wide-part"],
      [".bubble.wide > .figure-grid > .chat-html-render", ".bubble.wide > .figure-grid > .wide-part"]]) {
      expect(declarations(rules, centred).get("margin-inline"), centred).toBe("auto");
      expect(at(centred), centred).toBeGreaterThan(at(reset));
    }
    // The toolbar and the loading skeleton are placed inside the card, so they move with it.
    expect(declarations(rules, ".chat-html-render > .md-plot-actions").get("right")).toBe("0");
    expect(declarations(rules, ".chat-html-render > .md-plot-skeleton").get("inset")).toBe("10px 0");
    const boardSelectors = rules.flatMap(rule => rule.selectors).filter(selector => /\.chat-board\b/.test(selector));
    expect(boardSelectors.length).toBeGreaterThan(0);
    expect(boardSelectors.filter(selector => /\.(?:chat-html-render|wide-part)\b/.test(selector))).toEqual([]);
  });
});
