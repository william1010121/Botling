// html_render cards typeset TeX the way the chat does (user report 2026-12-15, "他現在不可以用latex 嗎？": a
// derivation card had to hand-type Unicode formulas because `$…$` inside a card stayed as raw text).
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "parse5";
import { expect, it } from "vitest";
import { offlineDocument } from "../../src/contract/html-render";
import { attachHtmlRender, readHtmlRender, renderDocument } from "../../src/core/app-tools/html-render";
import { tempDir } from "../helpers";

const body = (html: string) => {
  const document = renderDocument(html);
  return document.slice(document.indexOf("<body>"));
};

it("typesets inline and display TeX in card text as native MathML", () => {
  const out = body(String.raw`<div class="box">共變異變成 $\tilde S_w = c^2\,\Omega\,S_w\,\Omega^\top$。</div>` +
    String.raw`<div class="box">$$\mathcal{F}(\Gamma X) = c\,\Omega\,\mathcal{F}(X)$$</div>` +
    String.raw`<p>\(c > 0\) 且 \[\Omega^\top\Omega = I_{15}\]</p>`);
  expect(out).not.toContain(String.raw`$\tilde S_w`);
  expect(out).not.toContain(String.raw`$$\mathcal`);
  expect(out).not.toContain(String.raw`\(c`);
  expect(out.match(/<math\b/g)).toHaveLength(4);
  expect(out.match(/<math\b[^>]*display="block"/g)).toHaveLength(2);
  expect(out).toContain(String.raw`<annotation encoding="application/x-tex">\tilde S_w = c^2\,\Omega\,S_w\,\Omega^\top</annotation>`);
  expect(out).toContain("共變異變成 ");
  // KaTeX's HTML layer needs its stylesheet and fonts, which the card's 128 KiB offline document does not carry.
  expect(out).not.toContain("katex-html");
});

it("leaves code, scripts, styles, attributes, SVG text, prices and escaped dollars as written", () => {
  const html = String.raw`<code>$x$</code><pre>$$y$$</pre><kbd>\(z\)</kbd><textarea>$t$</textarea>` +
    String.raw`<script>const a = "$s$";</script><style>.p::after{content:"$c$"}</style>` +
    String.raw`<span title="$a$">價格 $5 到 $10，\$x\$</span><svg><text>$v$</text></svg>`;
  const out = body(html);
  expect(out).not.toContain("<math");
  for (const kept of ["<code>$x$</code>", "<pre>$$y$$</pre>", String.raw`<kbd>\(z\)</kbd>`, "<textarea>$t$</textarea>",
    'const a = "$s$";', '.p::after{content:"$c$"}', 'title="$a$"', "<text>$v$</text>"]) expect(out).toContain(kept);
  expect(out).toContain("價格 $5 到 $10，$x$");
});

it("does not rewrite hand-typed Unicode formulas", () => {
  const formula = "𝓕(ΓX) = c · Ω · 𝓕(X)，　c &gt; 0，　ΩᵀΩ = I₁₅";
  expect(body(`<span class="m">${formula}</span>`)).toContain(`<span class="m">${formula}</span>`);
});

it("shows TeX KaTeX rejects as its source, and keeps the stored card offline", () => {
  const out = body(String.raw`<p>$\frac{1}{$ 和 $\badmacro{x}$</p>`);
  expect(out).not.toContain("<script");
  const dir = tempDir("chat-html-render-math");
  const directory = join(dir, "chat");
  mkdirSync(directory);
  const ref = attachHtmlRender(directory, "m1", [], { requestId: "deriv", title: "第 0 步", html: String.raw`<p>$c^2\Omega$</p>` });
  const stored = readHtmlRender(directory, "m1", ref.id);
  expect(stored).not.toBeNull();
  const document = Buffer.from(stored!, "base64");
  expect(offlineDocument(document)).not.toBeNull();
  // The MathML lands in the MathML namespace, not as HTML elements named "math".
  const tree = parse(document.toString("utf8"));
  const find = (node: { nodeName: string; namespaceURI?: string; childNodes?: unknown[] }): string | undefined =>
    node.nodeName === "math" ? node.namespaceURI
      : (node.childNodes as typeof node[] | undefined)?.map(find).find(Boolean);
  expect(find(tree)).toBe("http://www.w3.org/1998/Math/MathML");
});

it("draws KaTeX's font variants with Unicode math letters, which Chromium's MathML Core keeps", () => {
  const out = body(String.raw`<p>$\mathcal{F}(X)$ $\mathbb{R}^{15}$ $\mathbf{x}_2$ $\boldsymbol{\mu}$ $\mathfrak{g}$ $\mathbb{1}$ $\operatorname{polar}$</p>`);
  for (const char of ["ℱ", "ℝ", "𝐱", "𝝁", "𝔤", "𝟙"]) expect(out).toContain(char);
  expect(out.match(/mathvariant="([^"]*)"/g)?.every(attr => attr === 'mathvariant="normal"')).toBe(true);
  expect(out).toContain(">polar<");
});

it("keeps a price before a formula as text and still typesets the formula", () => {
  const text = (html: string) => html.replace(/<span class="katex">.*?<annotation encoding="application\/x-tex">(.*?)<\/annotation>.*?<\/math><\/span>/g, "«$1»");
  const cases: [string, string][] = [
    // A price followed by a formula used to swallow both into one red KaTeX error.
    ["$5 到 $10。$x$", "$5 到 $10。«x»"],
    ["$5、$10。$x$", "$5、$10。«x»"],
    ["成本 $5，公式 $c^2$。", "成本 $5，公式 «c^2»。"],
    ["$5 和 $x$", "$5 和 «x»"],
    // Prices alone.
    ["價格 $5 到 $10。", "價格 $5 到 $10。"],
    ["從 $5 漲到 $10", "從 $5 漲到 $10"],
    ["$5,$10 與 $20", "$5,$10 與 $20"],
    // Ordinary formulas.
    ["$x$ 和 $y$", "«x» 和 «y»"],
    [String.raw`$\tilde S_w = c^2\,\Omega$。`, String.raw`«\tilde S_w = c^2\,\Omega»。`],
    ["$2^n$ 種，$x$-axis", "«2^n» 種，«x»-axis"],
    [String.raw`$a\$b$`, String.raw`«a\$b»`],
  ];
  for (const [input, expected] of cases) {
    const out = body(`<p>${input}</p>`);
    expect(out, input).not.toContain("katex-error");
    expect(text(out), input).toContain(`<p>${expected}</p>`);
  }
});
