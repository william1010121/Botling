// Kit chart SVGs embedded with data-chart: inlined and sanitised (scripts, handlers, external links, at-rules,
// foreign fonts), ids prefixed, <style> scoped, light/dark pairs toggled; hand-written <svg> still warns.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildReport } from "../../builtin-plugins/botling.report/src/build-report";
import { sanitizeChartSvg } from "../../builtin-plugins/botling.report/src/lib/chart-svg";
import { desktop, tempDir } from "../helpers";

const SHELL = join(desktop, "builtin-plugins", "botling.report", "skills", "report", "shell.html");

function page(inner: string): string {
  return `<main class="rp" lang="zh-Hant"><header class="rp-head"><h1>圖表內嵌</h1></header>
<section class="sec"><h2>圖</h2><figure class="blk blk-figure figure-card">${inner}<figcaption>說明。</figcaption></figure></section></main>`;
}

function build(dir: string, inner: string) {
  const bodyPath = join(dir, "body.html");
  writeFileSync(bodyPath, page(inner));
  return buildReport({ bodyPath, shellPath: SHELL });
}

/** Shaped like mkplotly.py output (colours are CSS variables), plus everything a sanitiser must remove. */
const PLOTLY_LIKE = `<?xml version="1.0"?><!DOCTYPE svg><!-- c -->
<svg data-botling-chart="plotly" class="main-svg" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="640" height="400" viewBox="0 0 640 400" onload="alert(1)">
<defs id="defs-1"><clipPath id="clip1"><rect width="10" height="10"/></clipPath></defs>
<script>alert(2)</script><SCRIPT type="x">alert(3)</SCRIPT>
<foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml"><iframe src="https://evil.example"></iframe></div></foreignObject>
<image href="https://evil.example/a.png" width="1" height="1"/>
<a href="javascript:alert(4)"><text x="1" y="1">link</text></a>
<g clip-path="url('#clip1')" style="fill: var(--blue); background: url(https://evil.example/x); font-family: Comic Sans MS, sans-serif">
<path d="M0,0L10,10" style="stroke: var(--text); stroke-width: 2" onclick="alert(5)"/>
<use xlink:href="#clip1"/><use href="https://evil.example/s.svg#x"/>
<text class="gtitle" style="font-family: 'PingFang TC'; font-size: 17px; fill: var(--text)">方案 A &amp; B</text>
</g></svg>`;

describe("botling.report: kit chart SVGs embedded with data-chart", () => {
  it("inlines a theme-following kit SVG once, sanitised, with prefixed ids and real page-font text", async () => {
    const dir = tempDir("report-chart-themed");
    writeFileSync(join(dir, "lines.svg"), PLOTLY_LIKE);
    const result = await build(dir, '<div class="fg" data-chart="lines.svg" aria-label="三條準確率曲線"></div>');
    expect(result.errors).toEqual([]);
    const html = result.html ?? "";
    const main = html.slice(html.indexOf('<main class="rp"'), html.indexOf("</main>"));
    expect(main).toContain('<svg data-botling-theme="vars"');
    expect(main).toContain('data-botling-chart="plotly"');
    expect(main).toContain('aria-label="三條準確率曲線"');
    expect(main).toContain('data-chart-kind="themed"');
    expect(main).toMatch(/<div class="fg"[^>]*data-zoom/);
    for (const banned of ["<script", "<SCRIPT", "alert(", "onload", "onclick", "foreignObject", "<iframe", "<image", "evil.example", "javascript:", "Comic Sans", "PingFang", "<?xml", "<!--"]) {
      expect(main, banned).not.toContain(banned);
    }
    expect(main).toContain('id="bc1-clip1"');
    expect(main).toContain("url('#bc1-clip1')");
    expect(main).toContain('xlink:href="#bc1-clip1"');
    expect(main).toContain('<text class="gtitle" style="font-size:17px;fill:var(--text)">方案 A &amp; B</text>');
    expect(main).toContain("<text x=\"1\" y=\"1\">link</text>");
    expect(result.stats.charts).toBe(1);
    const warnings = result.warnings.join("\n");
    expect(warnings).not.toContain("hand-written");
    expect(warnings).not.toContain("lacks its light");
    expect(warnings).not.toContain("fixed colours");
    expect(warnings).toContain("removed");
  });

  it("inlines a fixed-colour -light.svg with its -dark.svg twin as a toggled pair", async () => {
    const dir = tempDir("report-chart-pair");
    const vega = (fill: string) => `<svg data-botling-chart="vega" xmlns="http://www.w3.org/2000/svg" class="marks" width="300" height="200" viewBox="0 0 300 200"><g><text font-family="PingFang TC, sans-serif" fill="${fill}">值</text></g></svg>`;
    writeFileSync(join(dir, "bars-light.svg"), vega("#1C1C1F"));
    writeFileSync(join(dir, "bars-dark.svg"), vega("#EDEDF0"));
    const result = await build(dir, '<div class="fg" data-chart="bars-light.svg" aria-label="長條圖"></div>');
    expect(result.errors).toEqual([]);
    const html = result.html ?? "";
    expect(html).toContain('class="marks fg-l"');
    expect(html).toContain('class="marks fg-d"');
    expect(html).toContain('fill="#1C1C1F"');
    expect(html).toContain('fill="#EDEDF0"');
    expect(html).not.toContain("font-family=\"PingFang");
    expect(result.stats.charts).toBe(2);
    expect(result.warnings.join("\n")).not.toMatch(/lacks its light|hand-written|not marked/);
  });

  it("still warns on hand-written SVG: inline <svg> in the body, an unmarked file, a fixed-colour single file", async () => {
    const dir = tempDir("report-chart-hand");
    writeFileSync(join(dir, "hand.svg"), '<svg viewBox="0 0 10 10"><rect width="10" height="10" fill="#2F6FE0"/></svg>');
    const result = await build(dir, `<svg width="20" height="20"><rect width="20" height="20"/></svg>
      <div class="fg" data-chart="hand.svg"></div>`);
    expect(result.ok).toBe(true);
    const warnings = result.warnings.join("\n");
    expect(warnings).toContain("hand-written <svg>");
    expect(warnings).toContain('chart "hand.svg" is not marked as kit output');
    expect(warnings).toContain('chart "hand.svg" has fixed colours');
    expect(warnings).toContain('chart "hand.svg" has no aria-label');
    expect(result.html).toContain('id="bc1-root"');

    // A faked kit mark typed straight into the body is still hand-written.
    const faked = await build(dir, '<svg data-botling-chart="plotly" viewBox="0 0 1 1"></svg>');
    expect(faked.warnings.join("\n")).toContain("hand-written <svg>");
  });

  it("scopes a chart's <style> to its own root and drops at-rules and external url()s", () => {
    const svg = sanitizeChartSvg(`<svg id="hs" data-botling-chart="hand" viewBox="0 0 10 10"><style>
      @import url(https://evil.example/a.css);
      @font-face{font-family:X;src:url(https://evil.example/x.woff2)}
      @media (min-width:1px){.t{fill:red}}
      #hs{font-family:var(--sys)} #hs .t, .s{fill:var(--text)} .x{background:url(https://evil.example/b)} .y{fill:url(#g)}
      .z{font-family:Times}
    </style><text class="t">a</text></svg>`, "bc7-");
    expect(svg.svg).toContain("#bc7-hs{font-family:var(--sys)}");
    expect(svg.svg).toContain("#bc7-hs .t,#bc7-hs .s{fill:var(--text)}");
    expect(svg.svg).toContain("#bc7-hs .y{fill:url(#bc7-g)}");
    expect(svg.svg).not.toMatch(/@import|@font-face|@media|evil\.example|Times|fill:red/);
    expect(svg.themed).toBe(true);
    expect(svg.removed).toContain("CSS at-rule");
    expect(svg.engine).toBe("hand");
  });

  it("escapes literal text and quotes in attributes without turning labels into elements", () => {
    const raw = '<img/src=x/onerror=alert(1)>';
    const encoded = '&lt;img/src=x/onerror=alert(1)>';
    const { svg } = sanitizeChartSvg(`<svg><text title='標籤"甲'>${encoded} ${raw}</text></svg>`, "probe-");
    expect(svg).toContain(`<text title="標籤&quot;甲">${encoded} ${encoded}</text>`);
    expect(svg).not.toContain(raw);
  });

  it("refuses entity-encoded paint, external CSS functions and styles outside the SVG allowlist", () => {
    const { svg } = sanitizeChartSvg(`<svg id="chart"><style>
      #chart + .report{fill:blue}
      .label{stroke:<broken;fill:green}
    </style><path id="javascript:unsafe" fill="url&#40;https://e/x&#41;"
        style="cursor:url(https://e/c);position:fixed;z-index:9999;stroke:blue"/></svg>`, "probe-");
    expect(svg).not.toMatch(/https:|position:fixed|z-index|javascript:|fill:blue|<broken/);
    expect(svg).toContain('style="stroke:blue"');
    expect(svg).toContain("fill:green");
  });

  it("drops SVG-looking descendants of foreign and discarded elements", () => {
    const { svg } = sanitizeChartSvg('<svg><foreignObject><rect id="foreign-child"/></foreignObject>' +
      '<metadata><text id="metadata-child">hidden</text></metadata><text>visible</text></svg>', "probe-");
    expect(svg).not.toMatch(/foreign-child|metadata-child|hidden/);
    expect(svg).toContain("<text>visible</text>");
  });

  it("skips long brace-free style text and keeps the following valid rule", () => {
    const withoutRules = "x".repeat(400_000);
    const { svg } = sanitizeChartSvg(`<svg><style>${withoutRules}</style><style>.label{fill:blue}</style></svg>`, "probe-");
    expect(svg).not.toContain(withoutRules);
    expect(svg).toContain("#probe-root .label{fill:blue}");
  });

  it("scans a long CSS identifier with no function call", () => {
    const identifier = "x".repeat(400_000);
    const { svg } = sanitizeChartSvg(`<svg><style>.label{position:${identifier};fill:blue}</style></svg>`, "probe-");
    expect(svg).toContain("#probe-root .label{fill:blue}");
    expect(svg).not.toContain(identifier);
  });

  it("accepts a 4 MiB kit SVG and refuses an extra byte before sanitizing it", async () => {
    const dir = tempDir("report-chart-cap");
    const path = join(dir, "chart.svg");
    const placeholder = '<div class="fg" data-chart="chart.svg" aria-label="Chart"></div>';
    const svg = '<svg data-botling-chart="vega"><text fill="var(--text)">值</text></svg>';
    const limit = svg.padEnd(svg.length + (4 * 1024 * 1024 - Buffer.byteLength(svg)));
    writeFileSync(path, limit);
    expect((await build(dir, placeholder)).ok).toBe(true);
    writeFileSync(path, limit + " ");
    const report = await build(dir, placeholder);
    expect(report.ok).toBe(false);
    expect(report.errors).toContain("chart exceeds 4194304 bytes");
  });

  it("keeps the page intact around broken markup and refuses files outside the body folder or without a twin", async () => {
    const broken = sanitizeChartSvg('<svg viewBox="0 0 1 1"><g><text>a</svg></div><p>after</p><svg><text>second</text></svg>', "bc2-");
    expect(broken.svg).toBe('<svg viewBox="0 0 1 1" id="bc2-root" role="img"><g><text>a</text></g></svg>');
    expect(() => sanitizeChartSvg("<div>no svg</div>", "bc3-")).toThrow(/no <svg> root/);
    expect(sanitizeChartSvg('<svg data-botling-chart="Bad Engine!" viewBox="0 0 1 1"></svg>', "bc4-").engine).toBeNull();

    const dir = tempDir("report-chart-errors");
    writeFileSync(join(dir, "only-light.svg"), '<svg data-botling-chart="vega"></svg>');
    writeFileSync(join(dir, "chart.png"), "x");
    const result = await build(dir, `<div class="fg" data-chart="../outside.svg" aria-label="a"></div>
      <div class="fg" data-chart="only-light.svg" aria-label="b"></div>
      <div class="fg" data-chart="chart.png" aria-label="c"></div>
      <div class="fg" data-chart="https://evil.example/x.svg" aria-label="d"></div>`);
    expect(result.ok).toBe(false);
    const errors = result.errors.join("\n");
    expect(errors).toMatch(/chart (escapes the body directory|not found): "\.\.\/outside\.svg"/);
    expect(errors).toContain('chart not found: "only-dark.svg"');
    expect(errors).toContain('chart "chart.png" must be an .svg file');
    expect(errors).toContain("external or URI chart is not allowed");
  });
});
