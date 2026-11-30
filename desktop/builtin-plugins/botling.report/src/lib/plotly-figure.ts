// The light mkfig palette doubles as the export palette. SVG paint values map to the shell's current theme.
const PALETTE = ["#2F6FE0", "#B26A00", "#1E8A55", "#7A4FD6", "#D0342C", "#8A8A93"];
const TEXT = "#1C1C1F";
const MUTED = "#5F5F68";
const FAINT = "#7A7A83";
const GRID = "#E3E3E8";
const TRANSPARENT = "rgba(0,0,0,0)";
const PAINT = new Map([
  ...PALETTE.map((color, i): [string, string] => [
    color.toLowerCase(), `var(--${["blue", "orange-chart", "green", "purple", "error", "unv"][i]})`,
  ]),
  [TEXT.toLowerCase(), "var(--text)"], [MUTED.toLowerCase(), "var(--muted)"],
  [FAINT.toLowerCase(), "var(--faint)"], ["#ffffff", "var(--bubble)"],
  [GRID.toLowerCase(), "color-mix(in srgb,var(--border) 72%,transparent)"],
]);

// Keep this in sync with --sys in shell.html for label measurement. The SVG inherits the actual page font.
const FONT = '-apple-system,BlinkMacSystemFont,"PingFang TC","Noto Sans TC","Segoe UI",sans-serif';
const AXIS = {
  showgrid: true, gridcolor: GRID, gridwidth: 1, zeroline: false, showline: false,
  ticks: "", tickfont: { size: 13, color: MUTED }, automargin: true,
  title: { font: { size: 13, color: MUTED }, standoff: 10 },
  linecolor: FAINT, separatethousands: true,
};
const TRACES = new Set([
  "scatter", "bar", "box", "violin", "histogram", "contour",
  "pie", "funnel", "funnelarea", "waterfall", "sankey", "treemap", "sunburst", "icicle", "indicator",
  "candlestick", "ohlc", "scatterpolar", "barpolar", "scatterternary",
]);
const HORIZONTAL_CATEGORY_TRACES = new Set(["bar", "box", "violin", "histogram", "funnel", "waterfall"]);

/** Figure errors leave Chromium usable. A rejected renderer promise means the host failed. */
export type PlotlyRenderResult = string | { figureError: string };

export const MAX_FIGURE_BYTES = 2 * 1024 * 1024;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function dimension(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 120 || value > 1600) {
    throw new Error("Plotly width and height must be whole pixels between 120 and 1600");
  }
  return value;
}

/** Reject keys that recursive merges could interpret as object prototypes. */
export function parseStaticJson(json: string): unknown {
  return JSON.parse(json, (key, value: unknown) => {
    if (key === "__proto__" || key === "constructor" || key === "prototype") throw new Error("reserved object key");
    return value;
  });
}

export function preparePlotlyFigure(json: string): string {
  let figure: unknown;
  try {
    figure = parseStaticJson(json);
  } catch {
    throw new Error("invalid Plotly figure JSON or reserved object key");
  }
  if (!record(figure) || !Array.isArray(figure.data) || !figure.data.length || !record(figure.layout)) {
    throw new Error("expected a Plotly figure with a nonempty data array and a layout object");
  }
  const { data, layout } = figure;
  for (const trace of data) {
    if (!record(trace) || (Object.hasOwn(trace, "type") && (typeof trace.type !== "string" || !TRACES.has(trace.type)))) {
      throw new Error("Plotly figure contains an unsupported trace type (use static, offline SVG traces)");
    }
  }
  if (Object.hasOwn(layout, "images") || Object.hasOwn(layout, "updatemenus") || Object.hasOwn(figure, "frames")) {
    throw new Error("Plotly figures support static inline data only (no image layers, update menus or frames)");
  }

  // Outside ticks stay centred on their rows and let Plotly reserve space for labels.
  for (const trace of data) {
    if (!record(trace) || typeof trace.type !== "string" || !HORIZONTAL_CATEGORY_TRACES.has(trace.type)) continue;
    const orientation = trace.orientation ?? (trace.type === "funnel" ? "h" : "v");
    if (orientation !== "h") continue;
    const ref = trace.yaxis;
    const suffix = typeof ref === "string" && /^y(?:[2-9]|[1-9][0-9]+)$/.test(ref) ? ref.slice(1) : "";
    const key = "yaxis" + suffix;
    const axis = Object.hasOwn(layout, key) ? layout[key] : undefined;
    if (record(axis)) axis.ticklabelposition ??= "outside";
    else layout[key] = { ticklabelposition: "outside" };
  }

  const template = {
    layout: {
      font: { family: FONT, size: 14, color: TEXT },
      paper_bgcolor: TRANSPARENT, plot_bgcolor: TRANSPARENT,
      colorway: PALETTE, showlegend: false, separators: ".,",
      title: {
        x: 0, xref: "container", xanchor: "left", y: 1, yref: "container", yanchor: "top",
        pad: { l: 2, t: 12 }, font: { size: 18, color: TEXT, weight: 650 },
        subtitle: { font: { size: 13.5, color: MUTED } },
      },
      margin: { l: 8, r: 24, t: layout.title ? 96 : 24, b: 12, autoexpand: true },
      xaxis: { ...AXIS, showgrid: false },
      yaxis: { ...AXIS, ticklabelposition: "inside top", ticklabelstandoff: 2 },
      bargap: 0.34, hovermode: false,
      legend: {
        orientation: "h", x: 0, xanchor: "left", y: 1.02, yanchor: "bottom",
        font: { size: 13, color: MUTED }, bgcolor: TRANSPARENT,
      },
      annotationdefaults: { font: { size: 13.5, color: TEXT }, showarrow: false },
    },
    data: {
      scatter: [{ line: { width: 2.4 }, marker: { size: 7, line: { width: 0 } }, cliponaxis: false }],
      bar: [{
        marker: { line: { width: 0 }, cornerradius: 3 }, cliponaxis: false,
        textfont: { size: 13.5, color: TEXT }, textposition: "outside",
      }],
      sankey: [{
        textfont: { size: 13.5, color: TEXT, shadow: "none" },
        link: { color: "rgba(47,111,224,0.32)" },
      }],
      treemap: [{ textfont: { size: 13.5, color: TEXT }, pathbar: { visible: false }, root: { color: TRANSPARENT } }],
    },
  };
  return JSON.stringify({
    data,
    layout: {
      ...layout, template, autosize: false, width: dimension(layout.width, 640), height: dimension(layout.height, 370),
    },
  });
}

/** Replace only a paint value. User text, ids, paths and transforms retain their original bytes. */
export function themePlotlyPaint(value: string): string {
  const hex = value.trim().toLowerCase();
  const rgb = /^rgba?\(\s*(\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})(?:,\s*([\d.]+))?\s*\)$/i.exec(hex);
  const key = rgb ? "#" + rgb.slice(1, 4).map((c) => Number(c).toString(16).padStart(2, "0")).join("") : hex;
  const mapped = PAINT.get(key);
  if (!mapped) return value;
  const opacity = rgb?.[4] === undefined ? 1 : Number(rgb[4]);
  return opacity < 1 ? `color-mix(in srgb,${mapped} ${opacity * 100}%,transparent)` : mapped;
}
