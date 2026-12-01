// Free-form report builder, native flowchart/sequence diagram tool, security boundaries (L-001/L-002/CS-01/CS-03),
// editorial checks, and --build-report app wiring.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildReport, parsePngInfo } from "../../builtin-plugins/botling.report/src/build-report";
import { runCli, writeFileAtomicSafe } from "../../builtin-plugins/botling.report/src/build-cli";
import { renderDiagram } from "../../builtin-plugins/botling.report/src/diagram";
import { layoutGraph } from "../../builtin-plugins/botling.report/src/lib/graph";
import { runBuildReportCommand } from "../../src/main-v3/report-cli";
import { desktop, tempDir } from "../helpers";

const SHELL = join(desktop, "builtin-plugins", "botling.report", "skills", "report", "shell.html");

/** Build a valid minimal PNG buffer with specified pixel dimensions and DPI in pHYs. */
function fakePng(width: number, height: number, dpi = 144): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const kind = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4); // parser only reads IHDR/pHYs fields
    return Buffer.concat([len, kind, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const phys = Buffer.alloc(9);
  const ppu = Math.round(dpi * 39.37007874);
  phys.writeUInt32BE(ppu, 0);
  phys.writeUInt32BE(ppu, 4);
  phys[8] = 1; // meters
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("pHYs", phys), chunk("IEND", Buffer.alloc(0))]);
}

function validBody(extra = "", verdictExtra = "", vline = "新版建置比舊版快 40%，而且保留完整 HTML 檢查。"): string {
  return `<main class="rp" lang="zh-Hant">
<header class="rp-head"><p class="eyebrow">Botling 報告 · 2026-11-30</p><h1>建置流程切換結果</h1><p class="subtitle">口徑：本機與 Linux 測試主機 20 支單元測試。</p></header>
<section class="verdict t-good" aria-label="結論">
  <p class="vlabel"><span>結論</span><span class="pill t-good">通過</span><span class="vreason">無迴歸</span></p>
  <p class="vline">${vline}</p>
  <dl class="vmore">
    <div class="vimpact"><dt>影響</dt><dd>頁面產出更快，不需手寫 JSON。</dd></div>
    <div class="vrisk"><dt>最大風險</dt><dd>舊版投影片模式不再支援。<span class="vplan">因應：保留舊指令給既有檔案。</span></dd></div>
    ${verdictExtra}
  </dl>
  <div class="plan"><span class="plabel">接下來</span><span class="pstep-wrap"><span class="pstep"><i>1</i>送交審查</span></span></div>
</section>
<section class="asks"><h2>需要你</h2><p class="noask">不需要你處理。</p></section>
${extra}
<footer class="rp-foot">Botling · 測試資料</footer>
</main>`;
}

async function captureCli(args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(args, { stdout: (s) => { stdout += s; }, stderr: (s) => { stderr += s; } });
  return { code, stdout, stderr };
}

describe("botling.report free-form builder and native diagram tool", () => {
  it("builds a complete self-contained HTML with base64 PNGs, offline KaTeX math, native diagram SVG, lightbox, and zero warnings", async () => {
    const dir = tempDir("report-build-full");
    mkdirSync(join(dir, "figs"), { recursive: true });
    writeFileSync(join(dir, "figs", "perf-light.png"), fakePng(1224, 480, 144)); // 8.5 in at 144 dpi -> est text ~17.2px
    writeFileSync(join(dir, "figs", "perf-dark.png"), fakePng(1224, 480, 144));
    writeFileSync(join(dir, "figs", "arch.json"), JSON.stringify({
      type: "flowchart",
      title: "建置管線",
      dir: "LR",
      nodes: [
        { id: "body", label: "寫 body.html", status: "done" },
        { id: "build", label: "建置與檢查", status: "active" },
        { id: "out", label: "單一 HTML", kind: "end" },
      ],
      edges: [{ from: "body", to: "build" }, { from: "build", to: "out", label: "輸出" }],
    }));
    const bodyPath = join(dir, "body.html");
    const outPath = join(dir, "artifacts", "demo.html");
    writeFileSync(bodyPath, validBody(`
<section class="sec"><header class="sh"><p class="kicker">效能</p><h2>平均檔案大小降 65%，延遲從 $1.8\\text{s}$ 降到 $0.6\\text{s}$</h2></header>
  <figure class="blk blk-figure"><header class="bh"><h3>單頁產出體積比較</h3></header>
    <div class="fg"><img class="fg-l" alt="體積比較淺色圖" src="figs/perf-light.png"><img class="fg-d" alt="體積比較深色圖" src="figs/perf-dark.png"></div>
    <figcaption><p>藍條為新版，灰條為舊版；預算上限 $40 與 $20 保持純文字。</p></figcaption></figure>
  <div class="blk blk-prose"><div class="md"><p>套用量化公式 $$r = \\frac{s_{\\text{new}}}{s_{\\text{old}}}$$ 後體積明顯下降。</p></div></div>
</section>
<section class="sec"><header class="sh"><p class="kicker">架構</p><h2>流程圖改由工具從 JSON 產生</h2></header>
  <figure class="blk blk-figure"><header class="bh"><h3>建置管線</h3></header>
    <div class="fl-wrap" data-diagram="figs/arch.json"></div>
    <figcaption><p>由原生工具自動排版。</p></figcaption></figure>
</section>
<section class="sec"><header class="sh"><p class="kicker">能力</p><h2>三引擎功能矩陣</h2></header>
  <div class="blk"><div class="tbl-scroll"><table class="tbl"><thead><tr><th>項目</th><th class="c">Claude</th><th class="c">Codex</th><th class="c">Agy</th></tr></thead>
  <tbody><tr><th scope="row">自由 HTML 報告</th><td class="c">●</td><td class="c">●</td><td class="c">◐</td></tr></tbody></table></div></div>
</section>
<details class="more"><summary><span class="kicker">明細</span><h2>精確數值表</h2></summary>
  <section class="sec"><div class="blk"><table class="tbl"><thead><tr><th>項</th><th class="r">值</th></tr></thead><tbody><tr><th>大小</th><td class="r">120 KB</td></tr></tbody></table></div></section>
</details>
`));

    const res = await captureCli([bodyPath, outPath, "--shell", SHELL]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("built ");
    expect(res.stdout).toContain("link: [建置流程切換結果](file://");
    expect(res.stdout).not.toContain("warn:");

    const html = readFileSync(outPath, "utf8");
    expect(html).toContain("data:image/png;base64,");
    expect(html).toContain('data-botling-diagram="flowchart"');
    expect(html).not.toContain('data-diagram="figs/arch.json"');
    expect(html).toContain('class="katex"');
    // The KaTeX stylesheet and its embedded WOFF2 fonts come from the esbuild bundle (cssAsText/.woff2 loaders); vitest
    // stubs `.css` imports, so the font data URLs are checked against the built build-report.cjs, not here.
    expect(html).toContain("$40 與 $20");
    expect(html).toContain('data-zoom=""');
    expect(html).toContain('aria-label="放大檢視：體積比較淺色圖"');
    expect(html).toContain("className='lb'");
  });

  it("renders flowchart and sequence JSON via --diagram (string names, 0-based indices, and prototype-key safety)", async () => {
    const dir = tempDir("report-diagram-cli");
    const seqPath = join(dir, "seq.json");
    const seqOut = join(dir, "seq.svg");
    writeFileSync(seqPath, JSON.stringify({
      actors: ["constructor", "toString", "__proto__"],
      steps: [
        { from: 0, to: 1, label: "請求" },
        { from: "toString", to: "__proto__", label: "轉交", tone: "warn" },
        { from: 2, to: 0, label: "回覆", reply: true },
      ],
    }));

    const res = await captureCli(["--diagram", seqPath, seqOut]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    const svg = readFileSync(seqOut, "utf8");
    expect(svg).toContain('data-botling-diagram="sequence"');
    expect(svg).toContain('data-zoom=""');
    expect(svg).toContain("constructor");
    expect(svg).toContain("__proto__");
    expect(svg).toContain("sq-arr dash");

    // Prototype-key flowchart node IDs work safely (CS-01).
    const flow = renderDiagram({
      nodes: [{ id: "constructor", label: "Start", kind: "start" }, { id: "toString", label: "End", status: "done" }],
      edges: [{ from: "constructor", to: "toString", label: "ok" }],
    });
    expect(flow.kind).toBe("flowchart");
    expect(flow.svg).toContain('data-botling-diagram="flowchart"');

    // Unknown edge target fails clearly.
    expect(() => renderDiagram({
      nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
      edges: [{ from: "a", to: "missing" }],
    })).toThrow(/unknown node id "missing"/);
  });

  it("builds a plain explainer in strict mode with visible numeric evidence and no decision template", async () => {
    const dir = tempDir("report-explainer");
    const bodyPath = join(dir, "body.html");
    writeFileSync(bodyPath, `<main class="rp"><header class="rp-head"><h1>How the codec scores $x$</h1></header>
      <section class="sec"><h2>What it measures</h2>
        <p>The comparison uses a shared example.</p>
        <table><tbody><tr><th>Rate</th><td>0.15 bpp</td></tr></tbody></table>
        <ol><li>One</li><li>Two</li><li>Three</li><li>Four</li></ol>
      </section></main>`);
    const result = await buildReport({ bodyPath, shellPath: SHELL, strict: true });
    expect(result).toMatchObject({ ok: true, warnings: [], title: "How the codec scores $x$" });
    expect(result.html).toContain("<title>How the codec scores $x$</title>");
    expect(result.html).toContain('class="katex"');
    expect(result.html).not.toContain('<section class="verdict');
  });

  it("warns about long visible prose and missing visuals without blocking a normal build", async () => {
    const dir = tempDir("report-figure-first");
    const bodyPath = join(dir, "body.html");
    const prose = "腦".repeat(120);
    const offscreen = "𠀀".repeat(500);
    writeFileSync(bodyPath, `<main class="rp"><h1>EEG</h1>
      <section class="sec" id="at-limit"><p>${prose}</p><table><tr><td>${offscreen}</td></tr></table></section>
      <section class="sec" id="over-limit"><p>${prose}<strong>&#x20000;</strong></p>
        <figure><table><tr><td>${offscreen}</td></tr></table><figcaption>圖說</figcaption></figure></section>
      <section class="sec" id="empty"><p>結果</p>
        <!-- <figure>placeholder</figure> -->
        <details class="more"><summary>細節</summary><figure>${offscreen}</figure>
          <section class="sec" id="hidden-section"><p>${offscreen}</p></section>
        </details>
        <div hidden><figure>${offscreen}</figure></div>
      </section>
      <section class="sec" id="nested"><section class="sec" id="child"><figure><table><tr><td>證據</td></tr></table></figure></section></section>
      <p>${"字 ".repeat(400)}</p>
    </main>`);
    const outPath = join(dir, "page.html");
    const report = await captureCli([bodyPath, outPath, "--shell", SHELL]);
    expect(report.code).toBe(0);
    expect(existsSync(outPath)).toBe(true);
    const warnings = report.stdout.split("\n").filter(line => line.includes("warn:"));
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatch(/over-limit.*121.*120.*figure labels.*details\.more/);
    expect(warnings[1]).toMatch(/empty.*no visible figure/);
    expect(warnings[2]).toMatch(/report.*643.*600.*figure labels.*details\.more/);
  });

  it("caps visible captions and counts open details, while empty figures do not qualify", async () => {
    const dir = tempDir("report-caption-prose");
    const bodyPath = join(dir, "body.html");
    writeFileSync(bodyPath, `<main class="rp"><h1>EEG</h1>
      <section class="sec" id="captions">
        <figure><table><tr><td>證據</td></tr></table><figcaption>${"𠀀 ".repeat(90)}<span hidden>長標籤</span></figcaption></figure>
        <figure><table><tr><td>證據</td></tr></table><figcaption>${"字".repeat(90)}<strong>&#x20000;</strong></figcaption></figure>
        <figure><table><tr><td>證據</td></tr></table><figcaption>第一句。第二句！第三句？</figcaption></figure>
      </section>
      <section class="sec" id="open"><figure><table><tr><td>證據</td></tr></table></figure>
        <details open><summary>細節</summary><p>${"腦".repeat(119)}</p></details>
        <details><summary>細節</summary><figcaption>${"字".repeat(900)}</figcaption></details>
      </section>
      <section class="sec" id="empty-figure"><figure></figure></section>
      <section class="sec" id="hidden-figure"><figure><div hidden><table><tr><td>證據</td></tr></table></div></figure></section>
      <p>${"字".repeat(480)}</p>
    </main>`);
    const report = await captureCli(["--check", bodyPath, "--shell", SHELL]);
    expect(report.code).toBe(0);
    const warnings = report.stdout.split("\n").filter(line => line.startsWith("warn:"));
    expect(warnings).toHaveLength(6);
    expect(warnings[0]).toMatch(/caption.*91.*90.*details\.more/);
    expect(warnings[1]).toMatch(/caption.*3 sentences.*2.*details\.more/);
    expect(warnings[2]).toMatch(/"open".*121 visible prose/);
    expect(warnings[3]).toMatch(/"empty-figure".*no visible figure/);
    expect(warnings[4]).toMatch(/"hidden-figure".*no visible figure/);
    expect(warnings[5]).toMatch(/report.*601.*600/);
  });

  it("keeps control characters from section ids out of CLI warning lines", async () => {
    const dir = tempDir("report-section-id");
    const bodyPath = join(dir, "body.html");
    writeFileSync(bodyPath, '<main><h1>EEG</h1><section class="sec" id="bad&#10;&#27;&#x202E;name"></section></main>');
    const report = await captureCli(["--check", bodyPath, "--shell", SHELL]);
    const warnings = report.stdout.split("\n").filter(line => line.startsWith("warn:"));
    expect(warnings).toEqual([expect.stringContaining('section 1 "bad   name" has no visible figure')]);
    expect(report.stdout).not.toMatch(/[\x1b\u202e]/u);
  });

  it("counts a key-number row as a visual and caps its labels separately from prose", async () => {
    const dir = tempDir("report-key-numbers");
    const bodyPath = join(dir, "body.html");
    const label = "腦 ".repeat(40);
    writeFileSync(bodyPath, `<main class="rp"><h1>EEG</h1>
      <section class="sec" id="key-numbers"><div class="blk blk-kpi"><dl class="kpis">
        <div class="kpi t-info"><dt>${label}<span hidden>淡</span></dt><dd class="kv"><b>86%</b><small>／83%</small></dd></div>
        <div class="kpi"><dt>${label}<strong>&#x20000;</strong></dt><dd class="kv"><b>6.1×</b><small>／1.8×</small></dd></div>
        <div class="kpi"><dt>${label}</dt><dd class="kv"><b>+6.5</b><small>pp</small></dd></div>
      </dl></div></section>
      <section class="sec" id="grid"><div class="kpi-grid">
        <dl class="kpi"><dt>${label}</dt><dd class="kv"><b>+11.3</b><small>pp</small></dd></dl>
      </div></section>
      <section class="sec" id="fake-row"><div class="blk-kpi"><p>${"字".repeat(121)}</p></div></section>
      <p>${"字".repeat(479)}</p>
    </main>`);
    const report = await captureCli(["--check", bodyPath, "--shell", SHELL]);
    expect(report.code).toBe(0);
    const warnings = report.stdout.split("\n").filter(line => line.startsWith("warn:"));
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatch(/key-number card 2 "腦 腦.*" label.*41.*40.*details\.more/);
    expect(warnings[1]).toMatch(/fake-row.*121 visible prose/);
    expect(warnings[2]).toMatch(/fake-row.*no visible figure/);
  });

  it("warns about unreadable assets and unrendered math", async () => {
    const dir = tempDir("report-checks");
    writeFileSync(join(dir, "wide.png"), fakePng(2016, 400, 144));
    expect(parsePngInfo(readFileSync(join(dir, "wide.png")))).toMatchObject({ widthPx: 2016, heightPx: 400, hasPhys: true });

    const bodyPath = join(dir, "body.html");
    writeFileSync(bodyPath, validBody(`
      <div class="fg"><img src="wide.png"></div>
      <svg width="20" height="20"><rect width="20" height="20"/></svg>
      <p>$$\\frac{a}{}+\\undefinedmacro$$</p>
    `));
    const result = await buildReport({ bodyPath, shellPath: SHELL });
    expect(result.ok).toBe(true);
    const warnings = result.warnings.join("\n");
    expect(warnings).toContain("hand-written <svg>");
    expect(warnings).toContain("14.0 in wide");
    expect(warnings).toContain("< 12 px at page width");
    expect(warnings).toContain("no alt text");
    expect(warnings).toContain("lacks its light");
    expect(warnings).toContain("LaTeX formula could not be rendered");
  });

  it("routes branches, a long edge, and feedback orthogonally outside node interiors", () => {
    const nodes = ["start", "a", "b", "end"].map(id => ({ id, label: id }));
    const edges = [
      { from: "start", to: "a" },
      { from: "start", to: "b", label: "文字很長時仍然保留完整的分支標籤" },
      { from: "a", to: "end" },
      { from: "b", to: "end" },
      { from: "start", to: "end" },
      { from: "end", to: "start", kind: "dashed" },
      { from: "b", to: "b" },
    ];
    for (const dir of ["LR", "TB"] as const) {
      const layout = layoutGraph(nodes, edges, dir);
      const { labelBox } = layout.edges[1];
      expect(labelBox?.lines.join("")).toBe(edges[1].label);
      for (const edge of layout.edges) {
        expect(edge.points.length).toBeGreaterThanOrEqual(2);
        for (let i = 1; i < edge.points.length; i++) {
          const [x1, y1] = edge.points[i - 1];
          const [x2, y2] = edge.points[i];
          expect(x1 === x2 || y1 === y2).toBe(true);
          for (const node of layout.nodes) {
            const throughNode = x1 === x2
              ? x1 > node.x && x1 < node.x + node.w && Math.min(y1, y2) < node.y + node.h && Math.max(y1, y2) > node.y
              : y1 > node.y && y1 < node.y + node.h && Math.min(x1, x2) < node.x + node.w && Math.max(x1, x2) > node.x;
            expect(throughNode, `${dir} ${edge.from} → ${edge.to} through ${node.id}`).toBe(false);
          }
        }
      }
    }
  });

  it("fits wider vertical nodes and two skip routes in a narrow diagram column", () => {
    const nodes = ["input", "encode", "features", "side", "prior", "residuals", "stream"]
      .map(id => ({ id, label: id }));
    const edges = [
      { from: "input", to: "encode" },
      { from: "encode", to: "features" },
      { from: "features", to: "side" },
      { from: "side", to: "prior" },
      { from: "features", to: "residuals" },
      { from: "prior", to: "residuals" },
      { from: "side", to: "stream" },
      { from: "residuals", to: "stream" },
    ];
    const layout = layoutGraph(nodes, edges, "TB", 184);
    expect(layout.nodes.map(node => node.w)).toEqual(nodes.map(() => 184));
    expect(layout.w).toBeLessThanOrEqual(275);
    for (const id of ["features", "side"]) {
      const ports = layout.edges.filter(edge => edge.from === id).map(edge => edge.points[0]);
      expect(new Set(ports.map(([x]) => x)).size).toBe(ports.length);
    }
    for (const id of ["residuals", "stream"]) {
      const ports = layout.edges.filter(edge => edge.to === id).map(edge => edge.points.at(-1)?.[0]);
      expect(new Set(ports).size).toBe(ports.length);
    }
    const figure = renderDiagram({ dir: "TB", minNodeWidth: 184, nodes, edges });
    expect(figure.svg).toContain('<rect class="nb" width="184"');
  });

  it("routes a grid detour, preserves label math and embeds both handwriting subsets offline", async () => {
    const raw = {
      layout: "grid",
      nodes: [
        { id: "a", at: [0, 0], label: "主特徵 $y$", shape: "[B,256,h,w]", group: "tensor" },
        { id: "b", at: [0, 1], label: "中間節點" },
        { id: "c", at: [0, 2], label: "rANS 寫入" },
      ],
      edges: [{ from: "a", to: "c", via: [[-.5, 0], [-.5, 2]] }],
      legend: [{ id: "tensor", label: "張量", tone: "purple" }],
    };
    const diagram = renderDiagram(raw);
    expect(renderDiagram(raw).svg).toBe(diagram.svg);
    expect(diagram.svg).toContain('class="sk-box sk-purple"');
    expect(diagram.svg).toContain("<foreignObject");
    expect(diagram.svg).toContain('class="katex"');
    expect(diagram.svg).toContain("[B,256,h,w]");
    expect(() => renderDiagram({ ...raw, edges: [{ from: "a", to: "c" }] })).toThrow(/crosses a node/);
    expect(() => renderDiagram({ ...raw, edges: [{ from: "a", to: "c", via: [[-.5, .5]] }] })).toThrow(/orthogonal waypoints/);

    const dir = tempDir("report-sketch");
    const bodyPath = join(dir, "body.html");
    writeFileSync(join(dir, "flow.json"), JSON.stringify(raw));
    writeFileSync(bodyPath, validBody('<div class="fl-wrap" data-diagram="flow.json"></div>'));
    const report = await buildReport({ bodyPath, shellPath: SHELL, strict: true });
    expect(report.warnings).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.html?.split("data:font/ttf;base64,")).toHaveLength(3);
    expect(report.html).toContain('font-family:"Report WenKai"');
    expect(report.html).toContain('font-family:"Report Kalam"');
  });

  it("draws grid regions behind their nodes and positions edge labels beside a route", () => {
    const raw = {
      layout: "grid",
      gridGap: [96, 72],
      nodes: [{ id: "a", at: [0, 0], label: "① 編碼" }, { id: "b", at: [1, 0], label: "② 殘差" }],
      regions: [{ kind: "lane", label: "編碼端", nodes: ["a", "b"] }, { label: "超先驗", nodes: ["a"] }],
      edges: [{ from: "a", to: "b", label: "[B,64,h,w]", labelAt: [.5, -.18] }],
    };
    const { svg } = renderDiagram(raw);
    expect(svg.indexOf("sk-region-lane")).toBeLessThan(svg.indexOf('class="edge"'));
    expect(svg).toContain("sk-region-group");
    expect(svg).toContain("[B,64,h,w]");
    expect(() => renderDiagram({ ...raw, layout: "auto" })).toThrow(/require layout/);
    expect(() => renderDiagram({ ...raw, regions: [{ label: "missing", nodes: ["c"] }] })).toThrow(/unknown node/);
    expect(() => renderDiagram({ ...raw, edges: [{ ...raw.edges[0], labelAt: [0, 0] }] })).toThrow(/label overlaps a node/);
  });

  it("blocks security violations: author <script>, external URLs, file:// img src, path traversal, symlink escapes, and symlink overwrite (L-001/L-002)", async () => {
    const dir = tempDir("report-security");
    const outside = tempDir("report-security-outside");
    writeFileSync(join(outside, "secret.png"), fakePng(400, 200, 144));
    writeFileSync(join(outside, "secret.json"), JSON.stringify({ nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }], edges: [] }));
    mkdirSync(join(dir, "figs"), { recursive: true });
    symlinkSync(join(outside, "secret.png"), join(dir, "figs", "link.png"));
    symlinkSync(join(outside, "secret.json"), join(dir, "figs", "link.json"));

    const cases: Array<[string, string, RegExp]> = [
      ["script", validBody("<script>alert(1)</script>"), /author <script> tag is not allowed/],
      ["https img", validBody('<img alt="x" src="https://example.com/a.png">'), /external or unsafe URL/],
      ["protocol-relative", validBody('<a href="//evil.example/x">x</a>'), /external or unsafe URL/],
      ["javascript href", validBody('<a href="javascript:alert(1)">x</a>'), /external or unsafe URL/],
      ["file img", validBody('<img alt="x" src="file:///tmp/a.png">'), /file:\/\/ URL in src/],
      ["css url", validBody('<div style="background:url(https://evil.example/bg.png)"></div>'), /external or unsafe CSS url/],
      ["img traversal", validBody('<img alt="x" src="../report-security-outside/secret.png">'), /escapes the body directory|not found/],
      ["img symlink escape", validBody('<img alt="x" src="figs/link.png">'), /escapes the body directory/],
      ["diagram symlink escape", validBody('<div data-diagram="figs/link.json"></div>'), /escapes the body directory/],
    ];
    for (const [name, html, pattern] of cases) {
      const bodyPath = join(dir, `bad-${name.replace(/\s+/g, "-")}.html`);
      const outPath = join(dir, `out-${name.replace(/\s+/g, "-")}.html`);
      writeFileSync(bodyPath, html);
      const res = await captureCli([bodyPath, outPath, "--shell", SHELL]);
      expect(res.code, name).toBe(1);
      expect(res.stderr, name).toMatch(pattern);
      expect(existsSync(outPath), `${name} must not write output`).toBe(false);
    }

    // L-002: refuse non-.html output and refuse overwriting a pre-existing symlink.
    const victim = join(outside, "victim.html");
    writeFileSync(victim, "KEEP");
    const linkDest = join(dir, "out-link.html");
    symlinkSync(victim, linkDest);
    expect(() => writeFileAtomicSafe(join(dir, "bad.txt"), "hi", [".html"])).toThrow(/must end with \.html/);
    expect(() => writeFileAtomicSafe(linkDest, "OVERWRITE", [".html"])).toThrow(/refusing to overwrite symlink/);
    expect(readFileSync(victim, "utf8")).toBe("KEEP");
  });

  it("inlines only regular image files inside the body folder: sibling-prefix folders, other extensions, folders, FIFOs, bad data URIs and bad diagram JSON fail", async () => {
    const parent = tempDir("report-reads");
    const dir = join(parent, "rep");
    const sibling = join(parent, "rep-x");
    mkdirSync(join(dir, "figs", "dir.png"), { recursive: true });
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, "secret.png"), fakePng(400, 200, 144));
    writeFileSync(join(dir, "notes.txt"), "TOKEN=not-an-image");
    writeFileSync(join(dir, "figs", "bad.json"), "{");
    const fifo = join(dir, "figs", "pipe.png");
    const madeFifo = spawnSync("mkfifo", [fifo]).status === 0;
    const cases: Array<[string, string, RegExp]> = [
      ["sibling prefix folder", '<img alt="x" src="../rep-x/secret.png">', /escapes the body directory/],
      ["non-image extension", '<img alt="x" src="notes.txt">', /unsupported image format "\.txt"/],
      ["folder named like an image", '<img alt="x" src="figs/dir.png">', /image is not a regular file/],
      ["non-image data URI", '<img alt="x" src="data:text/html;base64,PHA+">', /unsupported data URI/],
      ["invalid diagram JSON", '<div class="fl-wrap" data-diagram="figs/bad.json"></div>', /diagram "figs\/bad\.json" failed/],
      ...(madeFifo ? [["FIFO named like an image", '<img alt="x" src="figs/pipe.png">', /image is not a regular file/] as [string, string, RegExp]] : []),
    ];
    for (const [name, extra, pattern] of cases) {
      const bodyPath = join(dir, "body.html");
      writeFileSync(bodyPath, validBody(extra));
      const result = await buildReport({ bodyPath, shellPath: SHELL });
      expect(result.ok, name).toBe(false);
      expect(result.html, name).toBeUndefined();
      expect(result.errors.join("\n"), name).toMatch(pattern);
    }
    expect(madeFifo || process.platform === "win32").toBe(true);
  });

  it("writes output safely: never through a link planted at the temp name, only a missing artifacts folder is made, and a failed --strict build writes nothing", async () => {
    const dir = tempDir("report-writes");
    const outside = tempDir("report-writes-outside");
    const victim = join(outside, "victim.html");
    writeFileSync(victim, "KEEP");
    symlinkSync(victim, join(dir, ".planted.tmp"));
    expect(() => writeFileAtomicSafe(join(dir, "page.html"), "OVERWRITE", [".html"], () => ".planted.tmp")).toThrow();
    expect(readFileSync(victim, "utf8")).toBe("KEEP");
    expect(existsSync(join(dir, "page.html"))).toBe(false);

    expect(() => writeFileAtomicSafe(join(dir, "elsewhere", "page.html"), "x", [".html"])).toThrow(/output directory does not exist/);
    expect(existsSync(join(dir, "elsewhere"))).toBe(false);
    writeFileAtomicSafe(join(dir, "artifacts", "page.html"), "made", [".html"]);
    expect(readFileSync(join(dir, "artifacts", "page.html"), "utf8")).toBe("made");

    const bodyPath = join(dir, "body.html");
    writeFileSync(bodyPath, validBody().replace(/<h1>.*?<\/h1>/, ""));
    const outPath = join(dir, "strict.html");
    const res = await captureCli([bodyPath, outPath, "--strict", "--shell", SHELL]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("--strict failed");
    expect(existsSync(outPath)).toBe(false);
  });

  it("wires --build-report through runBuildReportCommand (ignoring the old unstamped override folder)", async () => {
    const dir = tempDir("report-cli-wire");
    const builtIns = join(dir, "builtins");
    const pluginDir = join(builtIns, "botling.report");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "package.json"), JSON.stringify({
      name: "botling.report", version: "1.0.0",
      ccb: { contributes: { agentCommands: [{ id: "botling.report.build", script: "build-report.cjs", flag: "--build-report", docs: "skills/report/guide.md" }] } },
    }));
    writeFileSync(join(pluginDir, "build-report.cjs"), "module.exports = { runCli(args, io) { io.stdout('shipped:' + args.join(',')); return 0; } };");

    let out = "";
    const code1 = await runBuildReportCommand(["body.html", "out.html"], builtIns, {}, { stdout: (s) => { out += s; }, stderr: () => {} });
    expect(code1).toBe(0);
    expect(out).toBe("shipped:body.html,out.html");

    // The old override path has no stamp and must never supply executable code.
    const dataDir = join(dir, "data");
    const overDir = join(dataDir, "plugin-overrides", "botling.report");
    mkdirSync(overDir, { recursive: true });
    writeFileSync(join(overDir, "package.json"), JSON.stringify({
      name: "botling.report", version: "1.0.0",
      ccb: { contributes: { agentCommands: [{ id: "botling.report.build", script: "build-report.cjs", flag: "--build-report" }] } },
    }));
    writeFileSync(join(overDir, "build-report.cjs"), "module.exports = { runCli(args, io) { io.stdout('override:' + args.join(',')); return 0; } };");

    out = "";
    const code2 = await runBuildReportCommand(["--diagram", "a.json"], builtIns, { BOTLING_APP_DATA_DIR: dataDir }, { stdout: (s) => { out += s; }, stderr: () => {} });
    expect(code2).toBe(0);
    expect(out).toBe("shipped:--diagram,a.json");

    const hiddenSource = readFileSync(join(desktop, "src", "main", "hidden-mode.ts"), "utf8");
    expect(hiddenSource).toContain("--build-report");
    const mainV3Source = readFileSync(join(desktop, "src", "main-v3", "main.ts"), "utf8");
    expect(mainV3Source).toContain("--build-report");
  });
});
