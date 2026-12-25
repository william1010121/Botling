// @vitest-environment jsdom
// Formulas on the Remote v1 page (web-remote/src/math.ts): the Mac's delimiter rules in replies and in the user's own
// words, code and prices left alone, the source on screen until KaTeX has come (or when it cannot), a typeset formula
// that stays through a streaming redraw, and copying as TeX. KaTeX itself is the real one (katex-view.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formulas } from "../../builtin-plugins/ccb-latex/src/delimiters";
import { morph } from "../../web-remote/src/dom";
import * as view from "../../web-remote/src/katex-view";
import { inline, markdown, plain } from "../../web-remote/src/markdown";
import { onMathDraw, selectionText, useMathLoader } from "../../web-remote/src/math";
import { typed } from "../../web-remote/src/typed";
import { drainMicrotasks } from "../helpers/wait-c";

const box = (nodes: Node[]): HTMLDivElement => {
  const el = document.createElement("div");
  el.append(...nodes);
  document.body.append(el);
  return el;
};
const found = (el: Element) => [...el.querySelectorAll<HTMLElement>(".math")].map((math) => `${math.dataset.math}:${math.dataset.tex}`);
const reply = (text: string, streaming = false) => box(markdown(text, streaming));
const own = (text: string) => box(typed(text));
const flush = () => drainMicrotasks();

/** KaTeX has come: formulas are typeset as they are drawn. */
async function loaded(): Promise<void> {
  useMathLoader(async () => view);
  markdown("$x$");
  await flush();
}

beforeEach(() => { useMathLoader(() => new Promise(() => undefined)); onMathDraw((change) => change()); });
afterEach(() => { document.body.replaceChildren(); vi.useRealTimers(); });

describe("remote page formulas: what is one", () => {
  it("reads $, $$, \\( \\) and \\[ \\] in replies and in the user's words", () => {
    const text = "The gradient is $\\frac{a}{b} = p_i$, inline \\(a^2\\) and \\[b^2\\], $$c^2$$";
    const expected = ["inline:\\frac{a}{b} = p_i", "inline:a^2", "display:b^2", "display:c^2"];
    expect(found(reply(text))).toEqual(expected);
    expect(found(own(text))).toEqual(expected);
  });

  it("reads display math on lines of its own, in lists and quotes too", () => {
    const el = reply("前面\n$$\n\\sum_i p_i = 1\n- y\n$$\n後面\n\n- 項\n  \\[\n  x\n  \\]\n> $$z$$");
    expect(found(el)).toEqual(["display:\n\\sum_i p_i = 1\n- y\n", "display:\nx\n", "display:z"]);
    expect([...el.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["前面", "後面"]);
    expect(el.querySelectorAll("ul")).toHaveLength(1);
    expect(el.querySelector("li > .math")).not.toBeNull();
    expect(el.querySelector("blockquote > .math")).not.toBeNull();
  });

  it("leaves prices and \\$ alone", () => {
    for (const render of [reply, own]) {
      for (const text of ["tickets between $5 and $10", "$5, $10 and $20", "$ x$", "$x $"]) expect(found(render(text)), text).toEqual([]);
      const el = render("spent \\$3 on $x$");
      expect(found(el)).toEqual(["inline:x"]);
      expect(el.textContent).toContain("spent $3 on");
    }
  });

  it("does not touch code, even after a price", () => {
    for (const text of ["`$x$` and $y", "```\necho $HOME$\n```", "    $a$", "價格 $5 和 $10 不是公式，`$x$` 是程式", "``a $x$ b``"]) expect(found(reply(text)), text).toEqual([]);
    // Only the backtick rule refuses these: the dollar in the code could close.
    for (const render of [reply, own]) expect(found(render("$5 和 `a$` 是程式"))).toEqual([]);
    for (const text of ["`$x$` and $y", "```\necho $HOME$ **b**\n```\n", "~~~\n$$a$$", "價格 $5 和 $10 不是公式，`$x$` 是程式"]) expect(found(own(text)), text).toEqual([]);
    expect(own("```\n$a$\n```\n$b$ `c`").textContent).toBe("```\n$a$\n```\n$b$ c");
  });

  it("reads nothing inside a formula as Markdown", () => {
    const el = reply("$a*b*c_1 + d_2$ and **$x$** and [$y$](https://example.com)");
    expect(found(el)).toEqual(["inline:a*b*c_1 + d_2", "inline:x", "inline:y"]);
    expect(el.querySelector("em")).toBeNull();
    expect(el.querySelector("strong > .math")).not.toBeNull();
    expect(el.querySelector("a > .math")).not.toBeNull();
  });

  it("keeps the user's words as written around formulas, and a relayed note's altogether", () => {
    const el = own("**see $x$**\n$$y$$\nnext <b>");
    expect(el.querySelector("strong > .math")).not.toBeNull();
    expect(el.querySelector("b")).toBeNull();
    expect([...el.childNodes].map((node) => node.textContent)).toEqual(["see $x$", "$$y$$", "next <b>"]);
    expect(found(box(typed("$x$ and \\$", false)))).toEqual([]);
    expect(document.body.lastElementChild!.textContent).toBe("$x$ and \\$");
  });

  it("shows a preview's formulas as their source", () => {
    for (const text of ["答案是 $$\\sum_{i=1}^{n} \\frac{1}{i^2}$$", "\\(a_1\\) 與 \\[b\\,c\\] 及 $x*y*z$"]) {
      const el = box(inline(plain(text), false));
      expect(el.querySelector(".math, em"), text).toBeNull();
      expect(el.textContent).toBe(text);
    }
  });

  it("loses no words after a closing $$ or \\] on its line", () => {
    for (const [open, close] of [["$$", "$$"], ["\\[", "\\]"]]) {
      const el = reply(`${open}\nx = 1\n${close} 其中 x 是解，請照做。\n\n${open}\ny\n${close}`);
      expect(el.textContent).toContain("其中 x 是解，請照做。");
      expect(found(el)).toEqual(["display:\nx = 1\n", "display:\ny\n"]);
    }
    const el = reply("$$ 在 shell 是目前的 PID\n\n```\necho hi\n```\n\n- 建暫存檔 `tmp.$$`，之後刪掉");
    expect(found(el)).toEqual([]);
    expect(el.querySelector("pre")!.textContent).toBe("echo hi");
    expect(el.querySelector("li")!.textContent).toBe("建暫存檔 tmp.$$，之後刪掉");
    expect(el.querySelector("p")!.textContent).toBe("$$ 在 shell 是目前的 PID");
  });

  it("pairs no $$ with one in code further on, in the user's words either", () => {
    const text = "$$ 在 shell 是目前的 PID\n```\necho hi\n```\n建暫存檔 `tmp.$$`，之後刪掉";
    for (const render of [reply, own]) expect(found(render(text))).toEqual([]);
    expect(own(text).textContent).toContain("$$ 在 shell 是目前的 PID\n```\necho hi");
    expect(found(reply("$$ 是 PID，用 `kill $$` 結束"))).toEqual([]);
  });

  it("leaves shell variables, and a link after one, alone", () => {
    for (const render of [reply, own]) {
      for (const text of ["$HOME/$USER", "${HOME}/bin:${PATH}", "cd $A/$_b", "$HOME/$USER 和 ${x}"]) {
        const el = render(text);
        expect(found(el), text).toEqual([]);
        expect(el.textContent).toBe(text);
      }
      expect(found(render("$HOME/$USER 和 $x$"))).toEqual(["inline:x"]);
    }
    const el = reply("$PATH 與 [文件](https://example.com/?x=$)");
    expect(found(el)).toEqual([]);
    expect(el.querySelector("a")!.textContent).toBe("文件");
    expect(found(own("$PATH 與 [文件](https://example.com/?x=$)"))).toEqual([]);
  });

  it("still reads a formula followed by Chinese or punctuation", () => {
    const text = "設$x$為解，$y^2$。($a$) $b$, $c$：$f(x)$!$E[X](t)$「$d$」$e$-$f$";
    const expected = ["x", "y^2", "a", "b", "c", "f(x)", "E[X](t)", "d", "e", "f"].map((tex) => `inline:${tex}`);
    expect(found(reply(text))).toEqual(expected);
    expect(found(own(text))).toEqual(expected);
  });

  it("closes no formula at an escaped dollar, and reads an empty one as text", () => {
    for (const text of ["$a\\$", "前 $$  $$ 後", "\\[ \\] 與 \\(  \\)", "\\[\n\n\\]"]) {
      for (const render of [reply, own]) expect(found(render(text)), text).toEqual([]);
    }
    expect(found(reply("\\[1\\] \\[x\\]"))).toEqual(["display:1", "display:x"]);
  });

  it("reads long rows of openers that never close in linear time", () => {
    const n = 20_000;
    // (Openers on lines of their own as paragraphs: thousands of lines in one paragraph only times the test's DOM.)
    for (const text of ["$a ".repeat(n), "\\(".repeat(n), "\\[ a\n\n".repeat(n / 10), "$$ a\n\nb\n\n" + "c\n\n".repeat(n / 10)]) {
      const started = performance.now();
      markdown(text);
      typed(text);
      expect(performance.now() - started, text.slice(0, 8)).toBeLessThan(2_000);
    }
    const at = formulas("$a$ `b` $c$");
    expect([at(8)?.tex, at(0)?.tex]).toEqual(["c", "a"]);
  });

  it("shows an unfinished formula as text until it closes", () => {
    for (const text of ["和 $\\frac{1}{2", "$$\n\\sum_i", "\\[ a", "\\(a"]) expect(found(reply(text, true)), text).toEqual([]);
    expect(reply("和 $\\frac{1}{2", true).textContent).toBe("和 $\\frac{1}{2");
    expect(found(reply("$$\n\\sum_i\n$$", true))).toEqual(["display:\n\\sum_i\n"]);
  });
});

describe("remote page formulas: typesetting", () => {
  it("shows the source until KaTeX has come, then typesets what is on screen inside the given wrapper", async () => {
    let come!: (value: typeof view) => void;
    useMathLoader(() => new Promise((resolve) => { come = resolve; }));
    const wrapped = vi.fn((change: () => void) => change());
    onMathDraw(wrapped);
    const el = reply("a $x^2$ b\n\n$$y$$");
    expect(el.textContent).toBe("a $x^2$ b$$y$$");
    expect(el.querySelector("[data-done]")).toBeNull();
    come(view);
    await flush();
    expect(el.querySelectorAll(".math[data-done] .katex")).toHaveLength(2);
    expect(el.querySelector(".katex-display")).not.toBeNull();
    expect(wrapped).toHaveBeenCalledTimes(1);
  });

  it("keeps the source when KaTeX does not come, and tries again with a later formula", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let works = false;
    const load = vi.fn(async () => { if (!works) throw new Error("offline"); return view; });
    useMathLoader(load);
    const el = reply("$a$");
    await flush();
    expect(el.textContent).toBe("$a$");
    reply("$b$");
    expect(load).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 6_000);
    works = true;
    reply("$c$");
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(el.querySelector(".math[data-done]")).not.toBeNull();
  });

  it("shows a formula that cannot be typeset as its source, with the rest of the message", async () => {
    await loaded();
    const el = reply("broken $\\frac{1}{$ and $\\def\\a{\\a}\\a$ then $z$");
    expect([...el.querySelectorAll(".math[data-bad]")].map((math) => math.textContent)).toEqual(["$\\frac{1}{$", "$\\def\\a{\\a}\\a$"]);
    expect(el.textContent).toContain("broken $\\frac{1}{$ and ");
    expect(el.querySelectorAll(".math[data-done]")).toHaveLength(1);
  });

  it("keeps the source of a formula too long or too deep to lay out", async () => {
    await loaded();
    const nest = (open: string, n: number) => `$${open.repeat(n)}x${"}".repeat(n)}$`;
    // Either side of the length limit, as text: a few elements, so the case costs the test's DOM next to nothing.
    const long = (length: number) => `$\\text{${"a".repeat(length - "\\text{}".length)}}$`;
    for (const source of [nest("\\sqrt{", 140), nest("\\frac{1}{", 150), long(5_001)]) {
      const math = reply(source).querySelector(".math")!;
      expect(math.getAttribute("data-bad"), source.slice(0, 12)).toBe("");
      expect(math.textContent).toBe(source);
    }
    for (const source of [nest("\\sqrt{", 40), nest("\\frac{1}{", 40), long(5_000)]) {
      expect(reply(source).querySelector(".math[data-done]"), source.slice(0, 12)).not.toBeNull();
    }
  });

  it("refuses a formula's own definitions, whose expansion no limit bounds", async () => {
    await loaded();
    for (const tex of ["\\def\\a#1{#1#1}\\a{x}", "\\gdef\\a{x}", "\\edef\\a{x}", "\\xdef\\a{x}", "\\global\\def\\a{x}", "\\let\\a=x", "\\futurelet\\a\\b c",
      "\\newcommand\\a{x}", "\\renewcommand\\frac{x}", "\\providecommand{\\a}{x}", "x\\\\\\def\\a{x}",
      // With `\` as \verb's delimiter, the first backslash of what looks like a row break closes it: a real \def follows.
      "\\verb\\x\\\\def\\a{y}\\a", "\\verb\\x\\\\gdef\\a{y}\\a",
      // The price of reading no TeX here: a row break with the word right after it is refused too.
      "\\begin{matrix}a\\\\let\\\\def\\end{matrix}"]) {
      expect(reply(`$${tex}$`).querySelector(".math[data-bad]"), tex).not.toBeNull();
    }
    // Commands that only start alike, and ordinary row breaks, define nothing.
    for (const tex of ["\\leftarrow \\left(x\\right)", "\\begin{matrix}a\\\\b\\\\ let\\end{matrix}"]) {
      expect(reply(`$${tex}$`).querySelector(".math[data-done]"), tex).not.toBeNull();
    }
  });

  it("stops macros that expand too often and caps what TeX sizes itself", async () => {
    await loaded();
    expect(reply(`$${"\\iff".repeat(600)}$`).querySelector(".math[data-bad]")).not.toBeNull();
    const huge = reply("$\\rule{9999em}{1em}$").querySelector(".katex-html")!.innerHTML;
    expect(huge).toContain("50em");
    expect(huge).not.toContain("9999em");
  });

  it("builds no links from a formula and gives drawings their width without a style attribute's help", async () => {
    await loaded();
    const el = reply("$\\href{javascript:alert(1)}{x} \\url{https://example.com}$ $\\vec{v}$");
    expect(el.querySelector("a")).toBeNull();
    const arrow = el.querySelector<SVGElement>("svg[width$='em']")!;
    expect(arrow.style.width).toBe(arrow.getAttribute("width"));
  });

  it("leaves the width of braces, arrows and roots to katex.css", async () => {
    await loaded();
    const el = reply("$$\\overbrace{a+b}^{3} \\underbrace{c}_{1} \\overrightarrow{AB} \\xrightarrow{long} \\widehat{ABCD} \\sqrt{x} \\vec{v}$$");
    const drawings = [...el.querySelectorAll<SVGElement>("svg")];
    const wide = drawings.filter((svg) => svg.getAttribute("width") === "400em" || svg.getAttribute("width") === "100%");
    expect(wide.length).toBeGreaterThan(5);
    expect(wide.map((svg) => svg.style.width).filter(Boolean)).toEqual([]);
    // \vec alone says its own width.
    expect(drawings.filter((svg) => svg.style.width).map((svg) => svg.style.width)).toEqual(["0.471em"]);
  });

  it("stays the same typeset nodes through a streaming redraw", async () => {
    await loaded();
    const line = reply("a $x$", true);
    const math = line.querySelector(".math")!, inner = math.firstChild;
    const next = document.createElement("div");
    next.append(...markdown("a $x$ b $y$", true));
    morph(line, next);
    expect(line.querySelector(".math")).toBe(math);
    expect(math.firstChild).toBe(inner);
    expect(line.querySelectorAll(".math[data-done]")).toHaveLength(2);
    const changed = document.createElement("div");
    changed.append(...markdown("a $z$"));
    morph(line, changed);
    expect(line.querySelector(".math")!.getAttribute("data-tex")).toBe("z");
  });

  it("copies and quotes a formula as its TeX", async () => {
    await loaded();
    const el = reply("甲 $x^2$ 乙\n\n\\[y\\]");
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selectionText(selection)).toBe("甲 $x^2$ 乙\n\n\\[y\\]");
    const setData = vi.fn();
    const event = Object.assign(new Event("copy", { cancelable: true }), { clipboardData: { setData } });
    document.dispatchEvent(event);
    expect(setData).toHaveBeenCalledWith("text/plain", "甲 $x^2$ 乙\n\n\\[y\\]");
    expect(event.defaultPrevented).toBe(true);
    range.selectNodeContents(el.querySelector(".katex-html")!);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selectionText(selection)).toBe("$x^2$");
    range.selectNodeContents(el.querySelector("p")!.firstChild!);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selectionText(selection)).toBeNull();
  });
});
