// @vitest-environment jsdom
// A bot's Markdown on the Remote v1 page (web-remote/src/markdown.ts): the blocks and inline marks a reply uses, built as
// nodes (reply text is never parsed as HTML), only http(s) links open, half-written and malformed text never throws and
// long hostile input is read in linear time. In the chat: bot lines are formatted, the user's own words and relay notes
// are not, a growing reply keeps the blocks already there, and one-line previews carry no block symbols.
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inline, markdown, plain, webUrl } from "../../web-remote/src/markdown";
import { morph } from "../../web-remote/src/dom";
import { edgeSwipe } from "../../web-remote/src/back";
import { RenderCards } from "../../web-remote/src/render-card";

const render = (text: string, streaming = false): HTMLDivElement => {
  const box = document.createElement("div");
  box.append(...markdown(text, streaming));
  return box;
};
const words = (nodes: Node[]): HTMLDivElement => {
  const box = document.createElement("div");
  box.append(...nodes);
  return box;
};
const texts = (box: Element, selector: string) => [...box.querySelectorAll(selector)].map((el) => el.textContent);

afterEach(() => { document.body.replaceChildren(); });

describe("remote page markdown: blocks", () => {
  it("reads paragraphs, line breaks, headings, rules and quotes", () => {
    const box = render("# 標題 #\n\n## 小標\n第一行\n第二行\n\n---\n> 引言\n> - 清單\n接著寫\n\n下一段\n===");
    expect(texts(box, "h1")).toEqual(["標題", "下一段"]);
    expect(texts(box, "h2")).toEqual(["小標"]);
    expect(box.querySelector("p")!.textContent).toBe("第一行第二行");
    expect(box.querySelectorAll("p > br")).toHaveLength(1);
    expect(box.querySelectorAll("hr")).toHaveLength(1);
    expect(texts(box, "blockquote li")).toEqual(["清單接著寫"]);
  });

  it("reads bullet, numbered, nested and task lists", () => {
    const box = render("- 甲\n  - 甲一\n    1. 深\n- 乙\n\n3. 三\n4. 四\n  - 兩格縮排也是子清單\n\n- [ ] 待辦\n- [x] 完成");
    const [bullets, numbers] = [box.querySelector(":scope > ul")!, box.querySelector(":scope > ol")!];
    expect(bullets.querySelectorAll(":scope > li")).toHaveLength(2);
    expect(texts(bullets, ":scope > li > ul > li > ol > li")).toEqual(["深"]);
    expect(numbers.getAttribute("start")).toBe("3");
    expect(texts(numbers, ":scope > li > ul > li")).toEqual(["兩格縮排也是子清單"]);
    expect(box.querySelector("li > p")).toBeNull();
    expect([...box.querySelectorAll<HTMLElement>(".md-check")].map((el) => el.dataset.checked)).toEqual(["false", "true"]);
    expect(texts(box, ".md-task")).toEqual(["待辦", "完成"]);
  });

  it("reads tables with alignment, escaped bars and short rows", () => {
    const box = render("| 名稱 | 說明 | 數 |\n|:--|:-:|--:|\n| **a** | 這是一段很長很長很長的說明文字 | 1 |\n| b \\| c |\n\n後面");
    expect(texts(box, "th")).toEqual(["名稱", "說明", "數"]);
    expect(texts(box, "tbody td")).toEqual(["a", "這是一段很長很長很長的說明文字", "1", "b | c", "", ""]);
    expect(box.querySelector(".md-table > table td > strong")!.textContent).toBe("a");
    expect([...box.querySelectorAll("th")].map((el) => el.className)).toEqual(["md-short", "md-center", "md-right md-short"]);
    expect(box.querySelectorAll(".md-cell")).toHaveLength(3);
    expect(box.querySelector(":scope > p")!.textContent).toBe("後面");
    // Not tables: no delimiter row, or cells that do not match it.
    for (const text of ["a | b\nc | d", "| a | b |\n|---|\n"]) expect(render(text).querySelector("table")).toBeNull();
    expect(render(`${"|a".repeat(60)}|\n${"|-".repeat(60)}|`).querySelector("table")).toBeNull();
  });

  it("keeps code as written: fenced, indented and inside a list", () => {
    const box = render("```ts\nconst a = \"**x** <b>\";\n  | not | a table |\n```\n\n~~~\n```\n~~~\n\n    indented\n\n- 項\n  ```\n  in list\n  ```");
    expect(texts(box, "pre > code")).toEqual(["const a = \"**x** <b>\";\n  | not | a table |", "```", "indented", "in list"]);
    expect(box.querySelector("strong, b, table")).toBeNull();
    expect(box.querySelector("li > pre")).not.toBeNull();
  });
});

describe("remote page markdown: inline", () => {
  it("reads bold, italic, strikethrough, code and escapes, with Chinese around them", () => {
    const box = words(inline("**說明：**可以，*斜* _也斜_ ~~刪~~ `a*b` \\*原樣\\* ***兩者*** snake_case_name 約 1~2 天 2 * 3 * 4"));
    expect(texts(box, "strong")).toEqual(["說明：", "兩者"]);
    expect(texts(box, "em")).toEqual(["斜", "也斜", "兩者"]);
    expect(texts(box, "del")).toEqual(["刪"]);
    expect(texts(box, "code")).toEqual(["a*b"]);
    expect(box.textContent).toBe("說明：可以，斜 也斜 刪 a*b *原樣* 兩者 snake_case_name 約 1~2 天 2 * 3 * 4");
  });

  // Full-width punctuation touches the run and a Latin letter or digit is on its other side. The same lines as
  // markdown-cjk-emphasis.test.ts, so the two parsers agree.
  it.each([
    ["**心理狀態：**EEGNet 和", "<strong>心理狀態：</strong>EEGNet 和"],
    ["**誘發電位＋睡眠：**5 個模型", "<strong>誘發電位＋睡眠：</strong>5 個模型"],
    ["**Oracle 是什麼：**B 的流程", "<strong>Oracle 是什麼：</strong>B 的流程"],
    ["*強調：*EEG", "<em>強調：</em>EEG"],
    ["~~刪除：~~B", "<del>刪除：</del>B"],
    ["EEG**「重點」**", "EEG<strong>「重點」</strong>"],
    ["EEG*（斜）*", "EEG<em>（斜）</em>"],
    ["B~~（舊）~~", "B<del>（舊）</del>"],
    ["**甲：**EEG 和 **乙：**B", "<strong>甲：</strong>EEG 和 <strong>乙：</strong>B"],
    ["結果：**EEG 較好**，但", "結果：<strong>EEG 較好</strong>，但"],
    ["**甲**，結果：**EEG**", "<strong>甲</strong>，結果：<strong>EEG</strong>"],
    ["**重點：*EEG* 很好**", "<strong>重點：<em>EEG</em> 很好</strong>"],
    // The rule of 3 passes over an opener, not the closer: an earlier one still pairs.
    ["甲**乙*丙**", "甲<strong>乙*丙</strong>"],
    ["中：**「（*a**」，中", "中：<strong>「（*a</strong>」，中"],
  ])("closes and opens beside full-width punctuation: %s", (source, html) => {
    expect(words(inline(source)).innerHTML).toBe(html);
  });

  it.each(["**Note:**B", "foo**(bar)**", "2 ** 3 ** 4", "snake_case_name", "**心理狀態：", "結果：**EEG", "__甲：__B"])(
    "keeps %s as written", (source) => {
      expect(words(inline(source)).innerHTML).toBe(source);
    });

  it("reads no emphasis inside code", () => {
    expect(words(inline("`**甲：**B`")).innerHTML).toBe("<code>**甲：**B</code>");
  });

  it("leaves math (its source, until it is typeset) and raw HTML as written", () => {
    const source = "$a*b*c$ 和 $$x_1 + y_2$$ 與 <img src=x onerror=alert(1)> <script>alert(1)</script>";
    const box = render(source);
    expect(box.textContent).toBe(source);
    expect(box.querySelector("img, script, em")).toBeNull();
  });

  it("opens only http(s) links, safely in a new tab; a local file is its name, a picture its caption", () => {
    const box = words(inline("[站](https://example.com/a_(b) \"t\") <http://example.com/x> [報告](file:///Users/me/%E5%A0%B1.pdf) [](file:///tmp/%E5%9C%96.png) [file:///tmp/a.txt](file:///tmp/a.txt) ![截圖](</Users/me/a b.png>) ![](file:///tmp/shot.png) [![圖](file:///p.png)](https://example.com/p)"));
    const links = [...box.querySelectorAll("a")];
    expect(links.map((a) => [a.getAttribute("href"), a.textContent])).toEqual([["https://example.com/a_(b)", "站"], ["http://example.com/x", "http://example.com/x"], ["https://example.com/p", "圖"]]);
    for (const a of links) expect([a.target, a.rel]).toEqual(["_blank", "noopener noreferrer"]);
    expect(box.textContent).toBe("站 http://example.com/x 報告 圖.png a.txt 截圖 shot.png 圖");
    expect(box.querySelector("img")).toBeNull();
  });

  it("makes no link of a hostile address", () => {
    for (const url of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:x", "file:///etc/passwd", "//evil.example", "/pair#x", "https:evil", "http://a b", "botling://x", "http://a.example/ b", "\u0001javascript:alert(1)"]) {
      expect(webUrl(url)).toBeNull();
      expect(words(inline(`[x](${url}) [y](<${url}>) <${url}>`)).querySelector("a")).toBeNull();
    }
    // Inside a button (a preview) a link is only its words.
    expect(words(inline("[x](https://example.com)", false)).innerHTML).toBe("x");
  });

  it("does not lose or reorder words around crossed marks", () => {
    const linked = words(inline("*a [b* c](https://example.com) d"));
    expect([linked.textContent, linked.querySelector("a")!.textContent]).toEqual(["*a b* c d", "b* c"]);
    const bold = words(inline("**a [b** c](https://example.com)"));
    expect([bold.textContent, bold.querySelector("a")!.textContent]).toEqual(["**a b** c", "b** c"]);
    expect(words(inline("[a **b](https://example.com) c**")).textContent).toBe("a **b c**");
    expect(words(inline("*a **b* c** ] [ ![")).textContent!.replace(/\*/g, "")).toBe("a b c ] [ ![");
  });
});

describe("remote page markdown: half-written and hostile text", () => {
  const reply = "# 標題\n\n說明 **重點** 和 [連結](https://example.com) `碼`。\n\n| 甲 | 乙 |\n|---|---|\n| 1 | 2 |\n\n- [x] 一\n  - 二\n\n```js\nlet a = 1;\n```\n> 引\n![圖](file:///a.png) ~~x~~ $y$";

  it("never throws at any cut of a reply", () => {
    for (let at = 0; at <= reply.length; at++) expect(() => render(reply.slice(0, at), true)).not.toThrow();
  });

  it("draws a table whose delimiter row has not all come as the table, never as bars", () => {
    for (const text of ["前言\n\n| 甲 | 乙 |", "前言\n\n| 甲 | 乙 |\n", "前言\n\n| 甲 | 乙 |\n|", "前言\n\n| 甲 | 乙 |\n|--"]) {
      const box = render(text, true);
      expect(texts(box, "th")).toEqual(["甲", "乙"]);
      expect(box.textContent).not.toContain("|");
    }
    // A finished reply keeps it as written; a data row of bars, or one in a code block, is not taken for a header.
    expect(render("| 甲 | 乙 |").querySelector("table")).toBeNull();
    expect(texts(render("| a |\n|---|\n| - |", true), "td")).toEqual(["-"]);
    expect(texts(render("```\n| a |", true), "code")).toEqual(["| a |"]);
    expect(texts(render("```\ncode", true), "code")).toEqual(["code"]);
  });

  it("keeps the finished blocks' nodes while a reply grows", () => {
    const shown = render("第一段\n\n| 甲 |\n|---|\n| 1 |\n\n```\nab", true);
    const [p, table, pre] = [...shown.children];
    const text = p!.firstChild, code = pre!.querySelector("code")!.firstChild;
    morph(shown, render("第一段\n\n| 甲 |\n|---|\n| 1 |\n| 2 |\n\n```\nabc\n```\n\n- 新的", true));
    expect([...shown.children].slice(0, 3)).toEqual([p, table, pre]);
    expect(p!.firstChild).toBe(text);
    expect(pre!.querySelector("code")!.firstChild).toBe(code);
    expect(shown.querySelectorAll("td")).toHaveLength(2);
  });

  it("does not fill out the short rows of an enormous table", () => {
    const names = `|${"a|".repeat(40)}\n|${"-|".repeat(40)}\n`;
    expect(render(`${names}${"|\n".repeat(101)}`).querySelectorAll("tbody td")).toHaveLength(101);
    expect(render(`${names}${"|\n".repeat(100)}`).querySelectorAll("tbody td")).toHaveLength(100 * 40);
  });

  it("morphs same-named children in order, adding and dropping the rest", () => {
    const shown = render("a\n\nb\n\n- x\n\nc");
    const [a, b, ul, c] = [...shown.children];
    morph(shown, render("a\n\n- y\n\nb2"));
    expect([...shown.children]).toEqual([a, ul, b]);
    expect(shown.textContent).toBe("ayb2");
    expect(c!.parentNode).toBeNull();
  });

  it("reads long hostile input quickly and nests no deeper than its cap", () => {
    // (jsdom moves many nodes in quadratic time, so this size stays modest; a browser does not.)
    const n = 5_000;
    const inputs = ["*a ".repeat(n), "a* ".repeat(n), "**a _b ".repeat(n) + "c_ d** ".repeat(n), "[".repeat(n), "[a](".repeat(n), "![a](<".repeat(n), "[a](b \"".repeat(n),
      "<http://".repeat(n), "`".repeat(n), "` ``".repeat(n), "$a ".repeat(n), "$$a ".repeat(n), "> ".repeat(n), "- ".repeat(n), Array.from({ length: 2000 }, (_, i) => `${" ".repeat(i)}- x`).join("\n"),
      "|".repeat(n), `|a|\n|-|\n${"|b|\n".repeat(n / 4)}`, `${"#".repeat(n)} x`, `# ${"#".repeat(n)}x`, `- ${" ".repeat(n)}`, "a\n".repeat(n), "~~a ".repeat(n)];
    const started = performance.now();
    for (const input of inputs) {
      const box = render(input, true);
      let deepest = 0;
      for (const el of box.querySelectorAll("em, strong, del, blockquote, ul")) {
        let depth = 0;
        for (let at: Element | null = el; at && at !== box; at = at.parentElement) depth++;
        deepest = Math.max(deepest, depth);
      }
      expect(deepest).toBeLessThan(200);
    }
    expect(performance.now() - started).toBeLessThan(20_000);
  });
});

describe("remote page markdown: on the page", () => {
  const cards = () => new RenderCards(() => null);
  const read = () => new Promise<never>(() => undefined);

  it("formats a bot's lines, keeps the user's, a notice and a relay note as written", () => {
    for (const [role, formatted] of [["bot", true], ["relay", false], ["user", false], ["notice", false], ["error", false]] as const) {
      const [el] = cards().lineBody({ text: "- a **b** *c*", role }, "k", read);
      expect(el!.querySelector("li") !== null).toBe(formatted);
      expect(el!.textContent).toBe(formatted ? "a b c" : "- a b *c*");
    }
  });

  it("formats the text around a chart, which stays where its line is", () => {
    const parts = cards().lineBody({ text: "## 前\n<render id=\"r1\"/>\n| 甲 |\n|---|", role: "bot", renders: [{ id: "r1", title: "圖", height: 100 }] }, "k", read);
    expect(parts.map((el) => el.className)).toEqual(["text md", "render-card loading", "text md"]);
    expect([parts[0]!.querySelector("h2")!.textContent, parts[2]!.querySelector("th")!.textContent]).toEqual(["前", "甲"]);
  });

  it("strips block symbols from a one-line preview", () => {
    expect(plain("## 結果\n\n> - [x] 完成 **一**\n| 甲 | 乙 |\n|---|---|\n```\n1. 好")).toBe("結果 完成 **一** 甲 · 乙 好");
  });

  it("does not take a right swipe inside a sideways-scrolled box as leaving the chat", () => {
    const area = document.body.appendChild(document.createElement("div"));
    const box = area.appendChild(document.createElement("pre"));
    let left = 0;
    edgeSwipe(area, area, () => true, () => left++);
    const swipe = () => {
      for (const [type, x] of [["touchstart", 20], ["touchmove", 200], ["touchend", 200]] as const) {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: 100 }] });
        box.dispatchEvent(event);
      }
    };
    Object.defineProperty(box, "scrollLeft", { value: 40, configurable: true });
    swipe();
    expect(left).toBe(0);
    Object.defineProperty(box, "scrollLeft", { value: 0, configurable: true });
    swipe();
    expect(left).toBe(1);
  });

  it("scrolls wide tables and code in their own box, never the page", () => {
    const css = readFileSync(join(__dirname, "../../web-remote/remote.css"), "utf8");
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = css;
    try {
      const box = document.body.appendChild(render("| 甲 |\n|---|\n| 1 |\n\n```\nx\n```"));
      box.className = "text md";
      expect(getComputedStyle(box.querySelector(".md-table")!).overflowX).toBe("auto");
      expect(getComputedStyle(box.querySelector("pre")!).overflowX).toBe("auto");
      expect(getComputedStyle(box.querySelector("pre code")!).whiteSpace).toBe("pre");
    } finally { style.remove(); }
  });
});
