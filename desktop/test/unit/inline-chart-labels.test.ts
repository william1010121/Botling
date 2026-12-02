// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
// @ts-expect-error jsdom ships without .d.ts
import { JSDOM } from "jsdom";
import { expect, it } from "vitest";
import { messageElement } from "../../../Web/src/messages";
import { message } from "../../../Web/test/helpers/plugin-host";
import { parsePlot, plotImage, prepareChartImage } from "../../../Web/src/plotly-chart";
import { PLOTLY_RENDER_SOURCE } from "../../builtin-plugins/botling.report/src/lib/plotly-runtime.mjs";
import { desktop } from "../helpers";

const labels = [
  "Botling 角色與規則", "工具定義（13 個）", "CLAUDE.md、記憶索引、skill 清單", "壓縮後的摘要",
  "worker 最終報告", "我寫給 worker 的交辦", "Bash 查詢結果", "截圖（12 張，估計）",
  "我的回覆文字", "Bash 指令本身", "我追加給 worker 的訊息", "其他工具", "你的訊息",
];
const values = [11.6, 11.1, 7.6, 7.1, 71, 37.6, 26.2, 19, 13.7, 12.2, 9.5, 6, 4.7];

function translation(element: Element): [number, number] {
  const xy = element.getAttribute("transform")?.match(/^translate\(([-.\d]+),([-.\d]+)\)$/);
  if (!xy) throw new Error("Expected a Plotly SVG translation");
  return [Number(xy[1]), Number(xy[2])];
}

async function exportChart(
  data: unknown[], layout: Record<string, unknown>,
  check: (svg: Document, image: HTMLImageElement) => void,
  drawWidth?: number,
): Promise<void> {
  const parsed = parsePlot(JSON.stringify({ data, layout }));
  if (!parsed.ok) throw new Error("Could not prepare regression figure");
  const figure = JSON.parse(parsed.figure.json);
  if (drawWidth !== undefined) figure.layout.width = drawWidth;

  const dom = new JSDOM('<div id="chart"></div>', { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  try {
    // Plotly initializes Web APIs for other trace types even though this chart is SVG-only.
    Object.assign(window, { TextEncoder, TextDecoder });
    Object.assign(window.URL, { createObjectURL: () => "blob:unused" });
    window.HTMLCanvasElement.prototype.getContext = () => null;
    if (drawWidth !== undefined) {
      // jsdom has no font layout. Supply deterministic SVG text metrics for Plotly's automargin.
      const textWidth = (text: Element) => Array.from(text.textContent ?? "").length * 8;
      Object.assign(window.SVGElement.prototype, {
        getBoundingClientRect(this: Element) {
          const text = this.matches("text") ? this : this.querySelector(":scope > text");
          if (!text) return new window.DOMRect();
          const [dx, dy] = text.hasAttribute("transform") ? translation(text) : [0, 0];
          const width = textWidth(text);
          const anchor = text.getAttribute("text-anchor");
          const x = Number(text.getAttribute("x")) + dx - (anchor === "end" ? width : anchor === "middle" ? width / 2 : 0);
          return new window.DOMRect(x, Number(text.getAttribute("y")) + dy - 10, width, 13);
        },
      });
    }
    const plotly = brotliDecompressSync(readFileSync(join(desktop, "builtin-plugins/botling.report/assets/plotly.min.js.br")));
    window.eval(plotly.toString("utf8") + "\n;" + PLOTLY_RENDER_SOURCE);
    const image: unknown = await window.eval(`renderPlotlySvg(${JSON.stringify(JSON.stringify(figure))})`);
    const cleaned = prepareChartImage(image);
    const svg = new window.DOMParser().parseFromString(cleaned, "image/svg+xml");
    check(svg, plotImage(cleaned, "Chart"));
  } finally {
    window.close();
  }
}

function expectCentredTicks(svg: Document, categories: string[], markSelector: string): void {
  const ticks = [...svg.querySelectorAll<SVGTextElement>(".ytick text")];
  const marks = [...svg.querySelectorAll(markSelector)];
  expect(ticks).toHaveLength(categories.length);
  expect(marks).toHaveLength(categories.length);
  const ticksByLabel = new Map(ticks.map(tick => [tick.textContent, tick]));
  for (const [index, label] of categories.entries()) {
    const tick = ticksByLabel.get(label);
    const mark = marks[index]!;
    if (!tick) throw new Error(`Missing category label ${label}`);

    // The SVG baseline sits 0.35em below the tick centre.
    const fontSize = Number(tick.style.fontSize.replace("px", ""));
    const labelY = translation(tick)[1] + Number(tick.getAttribute("y")) - 0.35 * fontSize;
    const edges = mark.getAttribute("d")?.match(/^M[-.\d]+,([-.\d]+)V([-.\d]+)/);
    const plot = mark.closest(".overplot > g");
    if (!edges || !plot) throw new Error("Expected a horizontal mark and its plot origin");
    const markY = translation(plot)[1] + (Number(edges[1]) + Number(edges[2])) / 2;
    expect(labelY, label).toBeCloseTo(markY, 1);
  }
}

it("exports all 13 reversed horizontal bar labels centred on their own bars", async () => {
  await exportChart(
    [{ type: "bar", orientation: "h", x: values, y: labels }],
    { yaxis: { autorange: "reversed" }, xaxis: { title: { text: "千 tokens" } } },
    (svg) => expectCentredTicks(svg, labels, ".barlayer .point path"),
  );
});

it.each([
  ["funnel", { type: "funnel", x: [9, 7], y: ["A", "B"] }, ".funnellayer .point path"],
  ["histogram", { type: "histogram", orientation: "h", y: ["A", "B", "B"] }, ".barlayer .point path"],
])("centres %s category labels on their marks", async (_name, trace, marks) => {
  await exportChart([trace], {}, (svg) => expectCentredTicks(svg, ["A", "B"], marks));
});

it("caps the tick margin at 40% of the drawn width and keeps the full labels in hover", async () => {
  const long = "An exceptionally long category label for this narrow horizontal chart!";
  const width = 320;
  await exportChart([{ type: "bar", orientation: "h", x: [7, 9], y: [long, "Short"] }], { width: 640 }, (svg, image) => {
    const ticks = [...svg.querySelectorAll(".ytick > text")].map((tick) => tick.textContent);
    expect(ticks).toEqual([expect.stringMatching(/^An exception.*…$/), "Short"]);
    expect(svg.querySelector(".ytick > title[data-full-category]")?.textContent).toBe(long);
    expect(image.title).toBe(long);
    const subplot = svg.querySelector(".overplot > g");
    if (!subplot) throw new Error("Expected a plot origin");
    const [left] = translation(subplot);
    expect(left).toBeGreaterThanOrEqual(ticks[0]!.length * 8);
    expect(left).toBeLessThanOrEqual(width * 0.4);
  }, width);
});

it("places both labels from the saved chat donut outside the ring in horizontal text", async () => {
  const source = '{"data":[{"type":"pie","hole":0.55,"labels":["Claude 工作階段暫存","其他專案暫存"],"values":[3.99,4.18],"textinfo":"label+value"}],"layout":{"title":{"text":"/private/tmp 用量（共 8.17 GiB）"},"showlegend":false}}';
  const parsed = parsePlot(source);
  if (!parsed.ok) throw new Error("Could not prepare saved donut");
  expect(parsed.figure.title).toBe("/private/tmp 用量（共 8.17 GiB）");
  expect(JSON.parse(parsed.figure.json).data[0]).toMatchObject({ textposition: "outside", automargin: true });

  const { data, layout } = JSON.parse(source);
  // jsdom has no font layout. Chromium verifies the automatic margins separately.
  await exportChart(data, { ...layout, margin: { autoexpand: false } }, (svg) => {
    const text = [...svg.querySelectorAll(".pielayer .slice text")];
    expect(text).toHaveLength(2);
    expect(text.map(label => label.textContent)).toEqual(expect.arrayContaining([
      expect.stringMatching(/Claude 工作階段暫存\s*3\.99/),
      expect.stringMatching(/其他專案暫存\s*4\.18/),
    ]));
    for (const label of text) expect(label.getAttribute("transform")).not.toMatch(/rotate\(/);
  });
});

it("keeps explicit pie placement and hidden text and leaves other traces alone", () => {
  const pie = { type: "pie", values: [2, 3] };
  const data = [
    { ...pie, textposition: "inside", insidetextorientation: "radial" },
    { ...pie, textposition: ["inside", "none"] },
    { ...pie, textposition: "auto" },
    { ...pie, insidetextorientation: "tangential" },
    { ...pie, textposition: "none" },
    { ...pie, textinfo: "none" },
    { type: "treemap", labels: ["A"], parents: [""] },
  ];
  const parsed = parsePlot(JSON.stringify({ data, layout: {} }));
  if (!parsed.ok) throw new Error("Could not prepare explicit trace options");
  expect(JSON.parse(parsed.figure.json).data).toEqual(data);
});

const savedStackedBar = {
  data: [
    { type: "bar", orientation: "h", name: "舊 SQLite 日誌", y: ["Antigravity", "對話附件"], x: [4.87, 0] },
    { type: "bar", orientation: "h", name: "MP4 快照", y: ["Antigravity", "對話附件"], x: [0, 5.31] },
    { type: "bar", orientation: "h", name: "其他", y: ["Antigravity", "對話附件"], x: [3.36, 0.94] },
  ],
  layout: {
    title: { text: "兩個資料目錄的用量（GiB）" },
    barmode: "stack",
    yaxis: { automargin: true },
    legend: { orientation: "h", y: -0.24 },
  },
};

function pathFill(path: Element | null | undefined): string | undefined {
  return path?.getAttribute("style")?.match(/(?:^|;)\s*fill:\s*([^;]+)/)?.[1];
}

it("exports all three named legend swatches from the saved stacked bar chart", async () => {
  const { data, layout } = savedStackedBar;
  await exportChart(data, layout, (svg) => {
    const entries = [...svg.querySelectorAll(".legend .traces")];
    expect(entries).toHaveLength(data.length);
    const traces = [...svg.querySelectorAll(".barlayer .trace")];
    for (const [index, { name }] of data.entries()) {
      const entry = entries.find(item => item.querySelector(".legendtext")?.textContent === name);
      const swatch = pathFill(entry?.querySelector(".legendpoints path"));
      expect(swatch, name).toBeTruthy();
      expect(swatch, name).toBe(pathFill(traces[index]?.querySelector(".point path")));
    }
  });
});

it("prints only the four nonzero values on the saved stacked bar segments", async () => {
  const { data, layout } = savedStackedBar;
  await exportChart(data, layout, (svg) => {
    const traces = [...svg.querySelectorAll(".barlayer .trace")];
    const labels = traces.map(trace => [...trace.querySelectorAll(".point text.bartext")]);
    expect(labels.map(group => group.map(text => text.textContent))).toEqual([["4.87"], ["5.31"], ["3.36", "0.94"]]);
    for (const text of labels.flat()) expect(text.getAttribute("transform")).not.toMatch(/rotate\(/);
    expect([...svg.querySelectorAll("text.bartext-outside")].map(text => text.textContent)).toEqual(["3.36", "0.94"]);
  }, 640);
});

it("preserves explicit stacked bar legend and label settings", async () => {
  const [sqlite, mp4, other] = savedStackedBar.data;
  const data = [
    { ...sqlite, showlegend: false, text: ["custom", ""] },
    { ...mp4, texttemplate: "%{x:.1f}" },
    { ...other, textposition: "none" },
    { ...sqlite, showlegend: false, textposition: ["inside", "none"] },
  ];
  const legend = { orientation: "h", x: 0.25, y: -0.24, yanchor: "bottom" };
  const layout = { ...savedStackedBar.layout, legend, showlegend: false };
  const parsed = parsePlot(JSON.stringify({ data, layout }));
  if (!parsed.ok) throw new Error("Could not prepare explicit stacked bar options");
  const prepared = JSON.parse(parsed.figure.json);
  expect(prepared.layout).toMatchObject({ legend, showlegend: false });
  expect(prepared.data).toEqual(data);

  const inferred = parsePlot(JSON.stringify({ data, layout: { ...savedStackedBar.layout, legend } }));
  if (!inferred.ok) throw new Error("Could not prepare customised stacked bar legend");
  expect(JSON.parse(inferred.figure.json).layout).toMatchObject({ legend, showlegend: true });

  await exportChart(data, { ...layout, showlegend: true }, (svg) => {
    expect([...svg.querySelectorAll(".legendtext")].map(text => text.textContent).sort())
      .toEqual(["MP4 快照", "其他"]);
  });
});

it("preserves an explicit stacked bar label angle and right margin", () => {
  const [sqlite, ...other] = savedStackedBar.data;
  const data = [{ ...sqlite, textangle: -45 }, ...other];
  const layout = { ...savedStackedBar.layout, margin: { r: 48 } };
  const parsed = parsePlot(JSON.stringify({ data, layout }));
  if (!parsed.ok) throw new Error("Could not prepare the angled stacked bar");
  const prepared = JSON.parse(parsed.figure.json);
  expect(prepared.data[0]).toMatchObject({ textangle: -45, textposition: "auto", text: ["4.87", ""] });
  expect(prepared.layout.margin.r).toBe(48);
});

const savedWaffle = {
  data: [{
    type: "heatmap",
    z: [
      [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1, 1, 0, 0, 0],
    ],
    zmin: 0, zmax: 1, colorscale: [[0, "#51C9A0"], [1, "#526C91"]],
    showscale: false, xgap: 4, ygap: 4, hoverinfo: "skip",
  }],
  layout: {
    title: { text: "內建碟容量（共 460.43 GiB）" },
    height: 310,
    margin: { t: 48, b: 12, l: 12, r: 12 },
    xaxis: { visible: false, fixedrange: true },
    yaxis: { visible: false, fixedrange: true, autorange: "reversed", scaleanchor: "x", scaleratio: 1 },
  },
};

it("exports the saved disk waffle as 100 vector squares in its original row order and colors", async () => {
  const source = JSON.stringify(savedWaffle);
  const row = waffleReply(source);
  expect(row.querySelector('[data-plot-state="pending"]')).not.toBeNull();
  expect(row.querySelector(".md-plot-source")).toBeNull();

  const parsed = parsePlot(source);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.figure.title).toBe(savedWaffle.layout.title.text);

  await exportChart(savedWaffle.data, savedWaffle.layout, (svg) => {
    const points = [...svg.querySelectorAll(".scatterlayer .points > path")];
    expect(points).toHaveLength(100);
    expect(svg.querySelector("image")).toBeNull();
    const rows = new Map<number, { x: number; fill: string | undefined }[]>();
    for (const point of points) {
      const [x, y] = translation(point);
      if (!rows.has(y)) rows.set(y, []);
      rows.get(y)!.push({ x, fill: pathFill(point) });
    }
    const actualColors = [...rows].sort(([a], [b]) => a - b)
      .map(([, row]) => row.sort((a, b) => a.x - b.x).map(point => point.fill));
    expect(actualColors).toEqual(savedWaffle.data[0]!.z.map(row =>
      row.map(value => value === 1 ? "rgb(82, 108, 145)" : "rgb(81, 201, 160)")));
  });
});

it("converts a different small waffle without requiring a title or a particular color split", async () => {
  const [trace] = savedWaffle.data;
  const { title: _title, ...layout } = savedWaffle.layout;
  const data = [{ ...trace, z: [[0, 1], [1, 0]], colorscale: [[0, "#123456"], [1, "#DEAB97"]], xgap: 2, ygap: 2 }];
  await exportChart(data, layout, (svg) => {
    const points = [...svg.querySelectorAll(".scatterlayer .points > path")];
    expect(points.map(pathFill)).toEqual(["rgb(18, 52, 86)", "rgb(222, 171, 151)", "rgb(222, 171, 151)", "rgb(18, 52, 86)"]);
  });
});

const [waffleTrace] = savedWaffle.data;
const { layout: waffleLayout } = savedWaffle;

it.each([
  ["continuous values", { ...waffleTrace, z: [[0, 0.5], [1, 0]] }],
  ["non-square grid", { ...waffleTrace, z: [[0, 1, 0], [1, 0, 1]] }],
  ["oversized grid", { ...waffleTrace, z: Array.from({ length: 21 }, () => Array<number>(21).fill(1)) }],
  ["different gaps", { ...waffleTrace, ygap: 2 }],
  ["gaps that consume the available space", { ...waffleTrace, xgap: 12, ygap: 12 }],
  ["non-color palette entry", { ...waffleTrace, colorscale: [[0, "url(https://example.invalid/x)"], [1, "#526C91"]] }],
  ["explicit cell coordinates", { ...waffleTrace, x: [4, 7] }],
  ["visible color scale", { ...waffleTrace, showscale: true }],
])("keeps the original Markdown fallback for a heatmap with %s", (_kind, trace) => {
  expectWaffleFallback(JSON.stringify({ data: [trace], layout: waffleLayout }));
});

it.each([
  ["multiple traces", { data: [waffleTrace, { type: "scatter", x: [1, 2], y: [1, 2] }], layout: waffleLayout }],
  ["visible axes", { data: [waffleTrace], layout: { ...waffleLayout, xaxis: { ...waffleLayout.xaxis, visible: true } } }],
  ["an image layer", { data: [waffleTrace], layout: { ...waffleLayout, images: [{ source: "https://example.invalid/x" }] } }],
  ["invalid chart dimensions", { data: [waffleTrace], layout: { ...waffleLayout, width: 100 } }],
])("keeps the original Markdown fallback for a heatmap with %s", (_kind, figure) => {
  expectWaffleFallback(JSON.stringify(figure));
});

const waffleLegend = "每格代表約 1%，藍色是已用，綠色是可用。";

function waffleReply(source: string): HTMLElement {
  return messageElement(message({ text: waffleLegend + "\n\n```plotly\n" + source + "\n```" }), {});
}

function expectWaffleFallback(source: string): void {
  const row = waffleReply(source);
  expect(row.querySelector(".md-plot-source")?.textContent).toBe(source);
  expect(row.textContent).toContain(waffleLegend);
  expect(row.querySelector(".md-plot-card img")).toBeNull();
}
