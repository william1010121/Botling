// @vitest-environment jsdom
// Bold and italic in Chinese text: a closing `**` after full-width punctuation that CJK text follows closes, as
// CJK-friendly renderers draw it; text with no CJK beside the run parses exactly as plain markdown-it.
import MarkdownIt from "markdown-it";
import { describe, expect, it } from "vitest";
import { createMarkdown } from "../../../Web/src/markdown";
import { renderMarkdownBody } from "../../src/main/markdown-page";

const md = createMarkdown();
const plain = new MarkdownIt({ html: false, linkify: false, breaks: true, typographer: false });

describe("CJK-friendly emphasis", () => {
  it.each([
    ["**Description：**可以空著", "<strong>Description：</strong>可以空著"],
    ["**Allow full file access：**不要勾", "<strong>Allow full file access：</strong>不要勾"],
    ["這是**「重點」**的部分", "這是<strong>「重點」</strong>的部分"],
    ["中文*強調：*中文", "中文<em>強調：</em>中文"],
    ["~~刪除：~~之後", "<s>刪除：</s>之後"],
  ])("%s", (source, html) => {
    expect(md.renderInline(source)).toBe(html);
  });

  it("closes the same way on a Markdown result page", () => {
    expect(renderMarkdownBody("**Description：**可以空著")).toContain("<strong>Description：</strong>可以空著");
  });

  it.each([
    "**bold** and *em*",
    "snake_case_name",
    "2*3*4",
    "a * b * c",
    "__init__",
    "**foo,**bar",
    "*(*foo*)*",
    "foo**bar**",
    "_foo_bar_",
    "中_文_字",
    "**粗體**",
    "說**粗體**說",
  ])("parses %s as markdown-it does", (source) => {
    expect(md.renderInline(source)).toBe(plain.renderInline(source));
  });
});
