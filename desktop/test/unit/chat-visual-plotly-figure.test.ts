// The Plotly figure rules the chat's Plotly charts use (Web/src/plotly-chart.ts): static inline data, the house template,
// and category tick placement on horizontal bars.
import { describe, expect, it } from "vitest";
import { preparePlotlyFigure } from "../../src/chat-visual/lib/plotly-figure";

describe("preparePlotlyFigure", () => {
  it.each([
    ['{"data":[{"type":"bar","__proto__":{}}],"layout":{}}', "reserved object key"],
    ['{"data":[{"type":"bar","constructor":{}}],"layout":{}}', "reserved object key"],
    ['{"data":[{"type":"bar","prototype":{}}],"layout":{}}', "reserved object key"],
    ['{"data":[{"type":"scattergl"}],"layout":{}}', "unsupported trace type"],
    ['{"data":[],"layout":{}}', "nonempty data array"],
    ['{"data":[{}],"layout":{"images":[]}}', "static inline data only"],
    ['{"data":[{}],"layout":{"updatemenus":[]}}', "static inline data only"],
    ['{"data":[{}],"layout":{},"frames":[]}', "static inline data only"],
    ['{"data":[{}],"layout":{"width":1601}}', "between 120 and 1600"],
    ['{"data":[{}],"layout":{"width":119}}', "between 120 and 1600"],
    ['{"data":[{}],"layout":{"width":640.5}}', "between 120 and 1600"],
    ['{', "invalid Plotly figure JSON"],
  ])("rejects invalid or unsupported specs (%s)", (input, error) => {
    expect(() => preparePlotlyFigure(input)).toThrow(error);
  });

  it("preserves the report template over a supplied figure template", () => {
    const prepared = preparePlotlyFigure('{"data":[{}],"layout":{"template":{"layout":{"font":{"size":1}}}}}');
    expect(JSON.parse(prepared).layout.template.layout.font).toMatchObject({ size: 14, color: "#1C1C1F" });
  });

  it("centres labels on horizontal bar axes while respecting explicit report axis styling", () => {
    const { layout } = JSON.parse(preparePlotlyFigure(JSON.stringify({
      data: [
        { type: "scatter", y: [3] },
        { type: "bar", orientation: "h", yaxis: "y2", x: [7], y: ["甲"] },
        { type: "bar", orientation: "h", yaxis: "y3", x: [9], y: ["乙"] },
      ],
      layout: {
        yaxis2: { autorange: "reversed" },
        yaxis3: { ticklabelposition: "inside" },
      },
    })));
    expect(layout.yaxis2).toEqual({ autorange: "reversed", ticklabelposition: "outside" });
    expect(layout.yaxis3).toEqual({ ticklabelposition: "inside" });
    expect(layout.yaxis).toBeUndefined();
    expect(layout.template.layout.yaxis.ticklabelposition).toBe("inside top");
  });

  it.each([
    { type: "funnel", x: [5], y: ["A"] },
    { type: "histogram", orientation: "h", y: ["A"] },
    { type: "box", orientation: "h", x: [5], y: ["A"] },
    { type: "violin", orientation: "h", x: [5], y: ["A"] },
    { type: "waterfall", orientation: "h", x: [5], y: ["A"] },
  ])("defaults horizontal $type category ticks to outside", (trace) => {
    const { layout } = JSON.parse(preparePlotlyFigure(JSON.stringify({ data: [trace], layout: {} })));
    expect(layout.yaxis.ticklabelposition).toBe("outside");
  });
});
