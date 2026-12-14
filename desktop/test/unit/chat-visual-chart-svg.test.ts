// The chart SVG sanitiser the chat's Plotly charts and diagrams use (Web/src/plotly-chart.ts, src/chat-visual/chat-diagram.ts):
// scripts, handlers, external links, at-rules and foreign fonts removed, ids prefixed, <style> scoped to the chart's root.
import { describe, expect, it } from "vitest";
import { sanitizeChartSvg } from "../../src/chat-visual/lib/chart-svg";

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

describe("sanitizeChartSvg", () => {
  it("sanitises a Plotly-shaped SVG: prefixed ids, theme variables kept, page-font text", () => {
    const chart = sanitizeChartSvg(PLOTLY_LIKE, "bc1-", { label: "三條準確率曲線" });
    for (const banned of ["<script", "<SCRIPT", "alert(", "onload", "onclick", "foreignObject", "<iframe", "<image", "evil.example", "javascript:", "Comic Sans", "PingFang", "<?xml", "<!--"]) {
      expect(chart.svg, banned).not.toContain(banned);
    }
    expect(chart.svg).toContain('data-botling-chart="plotly"');
    expect(chart.svg).toContain('id="bc1-clip1"');
    expect(chart.svg).toContain("url('#bc1-clip1')");
    expect(chart.svg).toContain('xlink:href="#bc1-clip1"');
    expect(chart.svg).toContain('<text class="gtitle" style="font-size:17px;fill:var(--text)">方案 A &amp; B</text>');
    expect(chart.svg).toContain('<text x="1" y="1">link</text>');
    expect(chart.themed).toBe(true);
    expect(chart.engine).toBe("plotly");
    expect(chart.removed.length).toBeGreaterThan(0);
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

  it("keeps the page intact around broken markup and refuses a source with no <svg> root", () => {
    const broken = sanitizeChartSvg('<svg viewBox="0 0 1 1"><g><text>a</svg></div><p>after</p><svg><text>second</text></svg>', "bc2-");
    expect(broken.svg).toBe('<svg viewBox="0 0 1 1" id="bc2-root" role="img"><g><text>a</text></g></svg>');
    expect(() => sanitizeChartSvg("<div>no svg</div>", "bc3-")).toThrow(/no <svg> root/);
    expect(sanitizeChartSvg('<svg data-botling-chart="Bad Engine!" viewBox="0 0 1 1"></svg>', "bc4-").engine).toBeNull();
  });
});
