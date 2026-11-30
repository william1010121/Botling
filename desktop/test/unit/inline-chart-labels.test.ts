import { readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { JSDOM } from "jsdom";
import { expect, it } from "vitest";
import { parsePlot, prepareChartImage } from "../../../Web/src/plotly-chart";
import { PLOTLY_RENDER_SOURCE } from "../../builtin-plugins/botling.report/src/lib/plotly-runtime.mjs";
import { desktop } from "../helpers";

const labels = [
  "Botling 角色與規則", "工具定義（13 個）", "CLAUDE.md、記憶索引、skill 清單", "壓縮後的摘要",
  "worker 最終報告", "我寫給 worker 的交辦", "Bash 查詢結果", "截圖（12 張，估計）",
  "我的回覆文字", "Bash 指令本身", "我追加給 worker 的訊息", "其他工具", "你的訊息",
];
const values = [11.6, 11.1, 7.6, 7.1, 71, 37.6, 26.2, 19, 13.7, 12.2, 9.5, 6, 4.7];

function translationY(element: Element): number {
  const xy = element.getAttribute("transform")?.match(/^translate\(([-.\d]+),([-.\d]+)\)$/);
  if (!xy) throw new Error("Expected a Plotly SVG translation");
  return Number(xy[2]);
}

it("exports all 13 reversed horizontal bar labels centred on their own bars", async () => {
  const parsed = parsePlot(JSON.stringify({
    data: [{ type: "bar", orientation: "h", x: values, y: labels }],
    layout: { yaxis: { autorange: "reversed" }, xaxis: { title: { text: "千 tokens" } } },
  }));
  if (!parsed.ok) throw new Error("Could not prepare regression figure");

  const dom = new JSDOM('<div id="chart"></div>', { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  try {
    // Plotly initializes Web APIs for other trace types even though this chart is SVG-only.
    Object.assign(window, { TextEncoder, TextDecoder });
    Object.assign(window.URL, { createObjectURL: () => "blob:unused" });
    window.HTMLCanvasElement.prototype.getContext = () => null;
    const plotly = brotliDecompressSync(readFileSync(join(desktop, "builtin-plugins/botling.report/assets/plotly.min.js.br")));
    window.eval(plotly.toString("utf8") + "\n;" + PLOTLY_RENDER_SOURCE);
    const image: unknown = await window.eval(`renderPlotlySvg(${JSON.stringify(parsed.figure.json)})`);
    const svg = new window.DOMParser().parseFromString(prepareChartImage(image), "image/svg+xml");

    const ticks = [...svg.querySelectorAll(".ytick text")];
    const bars = [...svg.querySelectorAll(".barlayer .point path")];
    expect(ticks).toHaveLength(labels.length);
    expect(bars).toHaveLength(labels.length);
    const ticksByLabel = new Map(ticks.map(tick => [tick.textContent, tick]));
    for (const [index, label] of labels.entries()) {
      const tick = ticksByLabel.get(label);
      const bar = bars[index]!;
      if (!tick) throw new Error(`Missing category label ${label}`);

      // The SVG uses a baseline at 0.35em below the tick centre. jsdom can
      // read the exported geometry but does not lay out the glyphs.
      const fontSize = Number((tick as SVGTextElement).style.fontSize.replace("px", ""));
      const labelY = translationY(tick) + Number(tick.getAttribute("y")) - 0.35 * fontSize;
      const edges = bar.getAttribute("d")?.match(/^M[-.\d]+,([-.\d]+)V([-.\d]+)/);
      const plot = bar.closest(".overplot > g");
      if (!edges || !plot) throw new Error("Expected a horizontal bar and its plot origin");
      const barY = translationY(plot) + (Number(edges[1]) + Number(edges[2])) / 2;
      expect(labelY, label).toBeCloseTo(barY, 1);
    }
  } finally {
    window.close();
  }
});
