import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { desktop } from "../helpers";

type MathApi = { typesetHtml(html: string): string; mathCss(body: string): string };

/** The math module as build.mjs bundles the chat diagram worker (cssAsText + base64 woff2), loaded from a temp CommonJS file. */
async function loadMath(): Promise<MathApi> {
  const temp = mkdtempSync(join(tmpdir(), "chat-visual-math-"));
  try {
    const outfile = join(temp, "math.cjs");
    const source = join(desktop, "src/chat-visual/lib/math.ts");
    await build({
      stdin: { contents: `export { typesetHtml, mathCss } from ${JSON.stringify(source)};`, resolveDir: temp, loader: "ts" },
      outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
      nodePaths: [join(desktop, "node_modules")],
      loader: { ".css": "text", ".woff2": "base64" },
    });
    return createRequire(import.meta.url)(outfile) as MathApi;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

describe("chat-visual math: LaTeX typeset as KaTeX HTML with embedded fonts", () => {
  let api: MathApi;
  beforeAll(async () => { api = await loadMath(); });

  const typeset = (html: string) => api.typesetHtml(html);
  const count = (html: string, needle: RegExp) => (html.match(needle) ?? []).length;

  it("typesets inline $…$ and \\(…\\) as KaTeX with MathML", () => {
    const html = typeset("<p>能量 $E = mc^2$ 與 \\(a^2+b^2\\) 都要排好。</p>");
    expect(count(html, /class="katex"/g)).toBe(2);
    expect(html).toContain("<math");
    expect(html).toContain("<annotation");
    expect(html).not.toContain("$E = mc^2$");
  });

  it("typesets display $$…$$ and \\[…\\] as display math", () => {
    const html = typeset("<p>如下：$$\\frac{a}{b}$$ 再來 \\[x_i\\]。</p>");
    expect(count(html, /class="katex-display"/g)).toBe(2);
  });

  it("keeps a multiline display equation separate from prices and HTML attributes", () => {
    const html = typeset(String.raw`<p title="> $attribute$">Limit $20
$$
\begin{aligned}
x &amp;= a + b \\

y &amp;= a - b
\end{aligned}
$$
</p><!-- > $comment$ -->`);
    expect(count(html, /class="katex-display"/g)).toBe(1);
    expect(html).toContain('title="> $attribute$"');
    expect(html).toContain('Limit $20');
    expect(html).toContain('<!-- > $comment$ -->');
    expect(html).not.toContain('class="math-error"');
  });

  it("does not turn currency like \"$4 and $20\" into math", () => {
    const html = typeset("<p>價格是 $4 and $20，也可能是 $5 to $10。</p>");
    expect(html).not.toContain("katex");
    expect(html).toContain("$4 and $20");
  });

  it("never lets an unclosed dollar reach a formula in a later paragraph", () => {
    const html = typeset("<div>價錢 $4 and $20 都是錢。\n\n後面的 $x^2$ 才是公式，$\\frac{a}{$ 壞掉。</div>");
    expect(html).toContain("價錢 $4 and $20 都是錢。");
    expect(count(html, /class="katex"/g)).toBe(1);
    expect(count(html, /class="math-error"/g)).toBe(1);
  });

  it("keeps an escaped \\$ as a literal dollar, also inside a table cell", () => {
    const html = typeset("<p>付 \\$a 再付 b\\$ 就好。</p><table><tr><td>\\$3 與 \\$4</td></tr></table>");
    expect(html).not.toContain("katex");
    expect(html).toContain("付 $a 再付 b$ 就好");
    expect(html).toContain("$3 與 $4");
    expect(html).not.toContain("\\$");
  });

  it("typesets math in table cells, callouts and headings alike", () => {
    const html = typeset("<table><tr><td>$x^2$</td></tr></table><div class=\"callout\">注意 $\\alpha$ 的範圍</div><h2>$\\sum_{i=1}^n i$</h2>");
    expect(count(html, /class="katex"/g)).toBe(3);
  });

  it("shows invalid TeX as its source in a muted error style, without breaking the page", () => {
    const html = typeset("<p>壞公式 $\\frac{a}{$ 與好公式 $x^2$ 並存。這個 $\\undefinedmacro{x}$ 也壞。</p>");
    expect(html).toContain('class="math-error"');
    expect(html).toContain("\\undefinedmacro{x}");
    expect(html).not.toContain("katex-error");
    expect(html).toContain('class="katex"');
  });

  it("escapes HTML inside TeX and never lets it become markup", () => {
    const html = typeset("<p>看 $a &lt; b$ 與 $\\text{&lt;img src=x onerror=alert(1)&gt;}$ 。</p>");
    expect(html).not.toContain("<img");
  });

  it("leaves code, SVG, attributes and script alone", () => {
    const html = typeset("<p>程式 <code>$x$</code> 與 <code>\\$</code> 保持原樣，$y$ 才是數學。</p><svg><text>$z$</text></svg><a title=\"$w$\">連結</a><script>var a = '$q$';</script>");
    expect(html).toContain("<code>$x$</code>");
    expect(html).toContain("<code>\\$</code>");
    expect(html).toContain("<text>$z$</text>");
    expect(html).toContain('title="$w$"');
    expect(html).toContain("var a = '$q$';");
    expect(count(html, /class="katex"/g)).toBe(1);
  });

  it("adds no KaTeX CSS or fonts to a page without math", () => {
    const body = typeset("<p>只有 <strong>文字</strong> 與 $5 的價格。</p>");
    expect(api.mathCss(body)).toBe("");
  });

  it("inlines only the needed KaTeX CSS and fonts when the page has math", () => {
    const css = api.mathCss(typeset("<p>$x^2$</p>"));
    expect(css).toContain(".katex");
    expect(css).toMatch(/@font-face\{[^}]*KaTeX_Main[^}]*data:font\/woff2;base64,/);
    expect(css).toMatch(/@font-face\{[^}]*KaTeX_Math/);
    expect(css).not.toMatch(/@font-face\{[^}]*KaTeX_(Caligraphic|Fraktur|Script|Typewriter|AMS)/);
    expect(count(css, /@font-face/g)).toBeLessThanOrEqual(4);
    expect(css).not.toMatch(/url\(fonts\//);
    expect(css).not.toMatch(/url\(["']?https?:/);
    expect(css.length).toBeLessThan(160_000);
  });
});
