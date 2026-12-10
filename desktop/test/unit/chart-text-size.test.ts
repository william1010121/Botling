// Chart text size (user, 2026-12-10, in the board layout: 「那一個圖表我覺得有點小嗎…應該要致中嗎」, then chose
// "C: centred, and the chart's own text one step up"): every place that tells a model the label size says 13–16px (body
// text about 14.5px, next to the chat's 15px). The width then followed the reply's text column (「我想要的是圖表的寬度
// 應該要跟我的對話一樣吧。」): the chat card itself is locked in chart-width.test.ts; here, what a model is told.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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

describe("what a model is told about the chart's width", () => {
  it("says the frame follows the reply's text column on every engine, previewed at 728px", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      const description = appTools(engine).find(tool => tool.name === "html_preview")?.description ?? "";
      expect(description, engine).toContain("as wide as the reply's text column");
      expect(description, engine).toContain("previews at 728px");
      expect(description, engine).toContain("Do not cap the width or center the outer element.");
      expect(description, engine).not.toContain("Frame width is 728px");
    }
  });

  it("gives the chart skill and its four examples a fluid width, with no 728px cap", () => {
    const skill = read("SKILL.md");
    expect(skill).toContain("寬度等於該則回覆的文字欄");
    expect(skill).not.toContain("最大寬度 728px");
    for (const id of examples) {
      const css = read(`assets/fixtures/${id}.html`).replace(/^[\s\S]*?<style>|<\/style>[\s\S]*$/g, "");
      const chart = declarations(parseCssRules(css), ".chart");
      expect(chart.get("max-width"), id).toBeUndefined();
      // The example is a <figure>: without this its browser margin (40px a side) would inset it from the text.
      expect(chart.get("margin"), id).toBe("0");
      expect(chart.get("padding"), id).toBe("4px 0");
    }
  });

  it("gives attachments no browser inset beside a figure, so a chart meets the text's edges", () => {
    const base = renderDocument("<p>x</p>").match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
    const figure = declarations(parseCssRules(base), "figure");
    expect(figure.get("margin-inline")).toBe("0");
    expect(figure.has("margin")).toBe(false);
  });
});
