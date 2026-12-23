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

  // Full-width punctuation touches the run and a Latin letter or digit is on its other side. The same lines as
  // remote-markdown.test.ts, so the two parsers agree.
  it.each([
    ["**心理狀態：**EEGNet 和", "<strong>心理狀態：</strong>EEGNet 和"],
    ["**誘發電位＋睡眠：**5 個模型", "<strong>誘發電位＋睡眠：</strong>5 個模型"],
    ["**Oracle 是什麼：**B 的流程", "<strong>Oracle 是什麼：</strong>B 的流程"],
    ["*強調：*EEG", "<em>強調：</em>EEG"],
    ["~~刪除：~~B", "<s>刪除：</s>B"],
    ["EEG**「重點」**", "EEG<strong>「重點」</strong>"],
    ["EEG*（斜）*", "EEG<em>（斜）</em>"],
    ["B~~（舊）~~", "B<s>（舊）</s>"],
    ["**甲：**EEG 和 **乙：**B", "<strong>甲：</strong>EEG 和 <strong>乙：</strong>B"],
    ["結果：**EEG 較好**，但", "結果：<strong>EEG 較好</strong>，但"],
    ["**甲**，結果：**EEG**", "<strong>甲</strong>，結果：<strong>EEG</strong>"],
    ["**重點：*EEG* 很好**", "<strong>重點：<em>EEG</em> 很好</strong>"],
    // The rule of 3 passes over an opener, not the closer: an earlier one still pairs.
    ["甲**乙*丙**", "甲<strong>乙*丙</strong>"],
    ["中：**「（*a**」，中", "中：<strong>「（*a</strong>」，中"],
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
    "**Note:**B",
    "foo**(bar)**",
    "2 ** 3 ** 4",
    "`**甲：**B`",
    "**心理狀態：",
    "**心理狀態：*",
    "結果：**EEG",
    "__甲：__B",
  ])("parses %s as markdown-it does", (source) => {
    expect(md.renderInline(source)).toBe(plain.renderInline(source));
  });
});
