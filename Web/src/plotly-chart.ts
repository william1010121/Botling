import { inlineVisualFrame } from "./inline-visual-frame";
import { sanitizeChartSvg } from "../../desktop/builtin-plugins/botling.report/src/lib/chart-svg";
import { parseStaticJson, preparePlotlyFigure, themePlotlyPaint } from "../../desktop/builtin-plugins/botling.report/src/lib/plotly-figure";

const MAX_SOURCE_BYTES = 128 * 1024;
const MAX_SVG_CHARS = 512 * 1024;
const RENDER_TIMEOUT = 10_000;
const MIN_PLOT_WIDTH = 120;
const MAX_WAFFLE_SIDE = 20;

interface WaffleSize {
  cellsPerSide: number;
  gap: number;
  horizontalMargins: number;
  plotHeight: number;
}

export interface PlotFigure {
  title: string;
  subtitle: string;
  json: string;
  width: number;
  waffle?: WaffleSize;
}

type PlotParse = { ok: true; figure: PlotFigure } | { ok: false; reason: "json" | "shape" };

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function label(value: unknown): string {
  const text = object(value)?.text ?? value;
  return typeof text === "string" ? text.slice(0, 200) : "";
}

function defaultStackedBarLabels(data: Record<string, unknown>[], layout: Record<string, unknown>): void {
  if (layout.barmode !== "stack" || !data.every(trace => trace.type === "bar" && trace.orientation === "h")) return;

  // A legend object configures the legend, but the shared chart template hides it by default.
  const legend = object(layout.legend);
  if (legend && !Object.hasOwn(layout, "showlegend")) {
    const named = data.filter(trace => typeof trace.name === "string" && trace.name.trim() &&
      trace.visible !== false && trace.showlegend !== false);
    if (named.length >= 2) {
      layout.showlegend = true;
      // Grow downward when the legend wraps beneath the axis.
      if (legend.orientation === "h" && typeof legend.y === "number" && legend.y < 0) legend.yanchor ??= "top";
    }
  }

  let needsLabelMargin = false;
  for (const trace of data) {
    if (Object.hasOwn(trace, "text") || Object.hasOwn(trace, "texttemplate") || Object.hasOwn(trace, "textposition")) continue;
    const values = trace.x;
    if (!Array.isArray(values) || !values.every(value => typeof value === "number" && Number.isFinite(value))) continue;
    trace.text = values.map(value => value === 0 ? "" : String(value));
    if (Object.hasOwn(trace, "textangle")) {
      trace.textposition = "auto";
    } else {
      trace.textangle = 0;
      // Plotly keeps interior stack labels inside and places the terminal label beyond the bar.
      trace.textposition = "outside";
      needsLabelMargin = true;
    }
    trace.insidetextanchor ??= "middle";
    if (!Object.hasOwn(trace, "textfont") && !Object.hasOwn(trace, "insidetextfont")) {
      trace.insidetextfont = { shadow: "auto" };
    }
  }
  // Leave room beyond the longest bar for a short numeric label.
  if (needsLabelMargin) layout.margin = { r: 36, ...object(layout.margin) };
}

function onlyKeys(value: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

function pixels(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function waffleColor(stop: unknown, endpoint: number): string | undefined {
  if (!Array.isArray(stop) || stop.length !== 2 || stop[0] !== endpoint) return;
  const color: unknown = stop[1];
  if (typeof color === "string" && /^#[\da-f]{6}$/i.test(color)) return color;
}

/** Recognize the saved binary grid format before the shared static trace check. */
function normalizeWaffle(input: unknown): WaffleSize | undefined {
  const figure = object(input);
  if (!figure || !onlyKeys(figure, "data", "layout") || !Array.isArray(figure.data) || figure.data.length !== 1) return;
  const trace = object(figure.data[0]);
  if (trace?.type !== "heatmap" || trace.zmin !== 0 || trace.zmax !== 1 ||
      trace.showscale !== false || trace.hoverinfo !== "skip" ||
      !onlyKeys(trace, "type", "z", "zmin", "zmax", "colorscale", "showscale", "xgap", "ygap", "hoverinfo")) return;

  const { z, colorscale, xgap: gap } = trace;
  if (!Array.isArray(z) || !z.length || z.length > MAX_WAFFLE_SIDE ||
      !z.every((row): row is (0 | 1)[] => Array.isArray(row) && row.length === z.length &&
        row.every(value => value === 0 || value === 1))) return;
  if (!Array.isArray(colorscale) || colorscale.length !== 2 || !pixels(gap) || trace.ygap !== gap) return;
  const zero = waffleColor(colorscale[0], 0);
  const one = waffleColor(colorscale[1], 1);
  if (!zero || !one) return;

  const layout = object(figure.layout);
  if (!layout || !pixels(layout.height) || !onlyKeys(layout, "title", "subtitle", "width", "height", "margin", "xaxis", "yaxis")) return;
  const xaxis = object(layout.xaxis);
  const yaxis = object(layout.yaxis);
  if (xaxis?.visible !== false || xaxis.fixedrange !== true || !onlyKeys(xaxis, "visible", "fixedrange") ||
      yaxis?.visible !== false || yaxis.fixedrange !== true || yaxis.autorange !== "reversed" ||
      yaxis.scaleanchor !== "x" || yaxis.scaleratio !== 1 ||
      !onlyKeys(yaxis, "visible", "fixedrange", "autorange", "scaleanchor", "scaleratio")) return;

  const margin = object(layout.margin);
  if (!margin || !onlyKeys(margin, "l", "r", "t", "b")) return;
  const { l, r, t, b } = margin;
  if (!pixels(l) || !pixels(r) || !pixels(t) || !pixels(b)) return;
  const cellsPerSide = z.length;
  const horizontalMargins = l + r;
  const plotHeight = layout.height - t - b;
  if (Math.min(MIN_PLOT_WIDTH - horizontalMargins, plotHeight) <= cellsPerSide * gap) return;

  const indices = z.map((_, index) => index);
  figure.data = [{
    type: "scatter", mode: "markers", hoverinfo: "skip", showlegend: false, cliponaxis: true,
    x: z.flatMap(() => indices),
    y: z.flatMap((row, index) => row.map(() => index)),
    marker: { symbol: "square", color: z.flatMap(row => row.map(value => value === 1 ? one : zero)) },
  }];
  // Keep a half-cell border and shrink the wider domain to keep the units square.
  layout.xaxis = { ...xaxis, range: [-0.5, cellsPerSide - 0.5], constrain: "domain" };
  layout.yaxis = { ...yaxis, autorange: false, range: [cellsPerSide - 0.5, -0.5], constrain: "domain" };
  margin.autoexpand = false;
  return { cellsPerSide, gap, horizontalMargins, plotHeight };
}

function waffleMarkerSize(width: number, waffle: WaffleSize): number {
  return Math.min(width - waffle.horizontalMargins, waffle.plotHeight) / waffle.cellsPerSide - waffle.gap;
}

export function parsePlot(source: string): PlotParse {
  if (new TextEncoder().encode(source).length > MAX_SOURCE_BYTES) return { ok: false, reason: "shape" };
  let input: unknown;
  try {
    input = parseStaticJson(source);
  } catch {
    return { ok: false, reason: "json" };
  }
  try {
    const waffle = normalizeWaffle(input);
    const { data, layout } = JSON.parse(preparePlotlyFigure(waffle ? JSON.stringify(input) : source));
    if (data.length > 12) return { ok: false, reason: "shape" };
    // Plotly's automatic placement can rotate slice labels. Outside labels are horizontal.
    for (const trace of data) {
      if (trace.type !== "pie" || trace.textinfo === "none" ||
          Object.hasOwn(trace, "textposition") || Object.hasOwn(trace, "insidetextorientation")) continue;
      trace.textposition = "outside";
      trace.automargin ??= true;
    }
    defaultStackedBarLabels(data, layout);
    const title = label(layout.title);
    const subtitle = label(object(layout.title)?.subtitle ?? layout.subtitle);
    delete layout.title;
    delete layout.subtitle;
    layout.template.layout.margin.t = 14;
    if (waffle) data[0].marker.size = waffleMarkerSize(layout.width, waffle);
    return { ok: true, figure: { title, subtitle, width: layout.width, json: JSON.stringify({ data, layout }), waffle } };
  } catch {
    return { ok: false, reason: "shape" };
  }
}

export function prepareChartImage(dataUrl: unknown): string {
  const prefix = "data:image/svg+xml,";
  if (typeof dataUrl !== "string" || dataUrl.length > MAX_SVG_CHARS || !dataUrl.startsWith(prefix)) {
    throw new Error("Plotly did not return a bounded SVG");
  }
  return sanitizeChartSvg(decodeURIComponent(dataUrl.slice(prefix.length)), "plot-", { mapPaint: themePlotlyPaint }).svg;
}

let frame: HTMLIFrameElement | undefined;
let ready: Promise<void> | undefined;
let queue: Promise<unknown> = Promise.resolve();
const cache = new Map<string, Promise<string>>();

async function renderInFrame(json: string): Promise<string> {
  if (!frame) {
    const host = inlineVisualFrame("plotly.html");
    // Keep layout measurable for Plotly's text and margins while the frame stays out of sight.
    host.style.cssText = "position:fixed;left:-10000px;top:0;width:760px;height:480px;opacity:0;pointer-events:none";
    host.tabIndex = -1;
    host.setAttribute("aria-hidden", "true");
    ready = new Promise((resolve) => host.addEventListener("load", () => resolve(), { once: true }));
    frame = host;
    document.body.append(host);
  }

  const host = frame;
  const { port1, port2 } = new MessageChannel();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lifetime = new AbortController();
  try {
    const result = await Promise.race([
      (async () => {
        await ready;
        const target = host.contentWindow;
        if (lifetime.signal.aborted || !target) throw new Error("Plotly frame is unavailable");
        return new Promise<unknown>((resolve) => {
          port1.onmessage = (event) => resolve(event.data);
          target.postMessage(json, "*", [port2]); // An opaque frame has no target origin. Only its port can reply.
        });
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Unload the scripting document before allowing any queued render to start.
          lifetime.abort();
          host.remove();
          reject(new Error("Plotly render timed out"));
        }, RENDER_TIMEOUT);
      }),
    ]);
    return prepareChartImage(result);
  } catch (error) {
    host.remove();
    frame = undefined;
    ready = undefined;
    throw error;
  } finally {
    clearTimeout(timer);
    port1.close();
    port2.close();
  }
}

export function renderPlot(figure: PlotFigure): Promise<string> {
  const prepared = JSON.parse(figure.json);
  prepared.layout.width = figure.width;
  if (figure.waffle) prepared.data[0].marker.size = waffleMarkerSize(figure.width, figure.waffle);
  const json = JSON.stringify(prepared);
  const cached = cache.get(json);
  if (cached) return cached;
  const result = queue.then(() => renderInFrame(json));
  queue = result.catch(() => {
    if (cache.get(json) === result) cache.delete(json);
  });
  cache.set(json, result);
  if (cache.size > 12) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return result;
}

// SVG is always decoded in the browser's static image context. The stylesheet
// here consists only of trusted theme tokens, read from the chat's root.
const chartImages = new WeakMap<HTMLImageElement, string>();
const themeTokens = ["text", "muted", "faint", "bubble", "border", "blue", "orange-chart", "green", "purple", "error", "unv", "hover", "orange", "line"];
let themeObserver: MutationObserver | undefined;

function setImageSource(image: HTMLImageElement, svg: string): void {
  const theme = getComputedStyle(document.documentElement);
  const paint = themeTokens.map((name) => `--${name}:${theme.getPropertyValue(`--${name}`).trim()}`).join(";");
  const style = `<style>svg{${paint};--sys:system-ui,sans-serif;font-family:var(--sys)}</style>`;
  const imageSvg = svg.replace(/^(<svg[^>]*>)/, (_, root: string) => root + style);
  image.src = "data:image/svg+xml," + encodeURIComponent(imageSvg);
}

export function plotImage(svg: string, label: string): HTMLImageElement {
  const image = document.createElement("img");
  image.className = "plot-svg";
  image.alt = label;
  // SVG images have one hover target, so surface the shortened labels on the image itself.
  if (svg.includes("data-full-category")) {
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    const labels = [...doc.querySelectorAll("title[data-full-category]")].map((title) => title.textContent);
    if (labels.length) image.title = [...new Set(labels)].join("\n");
  }
  chartImages.set(image, svg);
  setImageSource(image, svg);
  if (!themeObserver) {
    themeObserver = new MutationObserver(() => {
      for (const image of document.querySelectorAll<HTMLImageElement>("img.plot-svg")) {
        const source = chartImages.get(image);
        if (source) setImageSource(image, source);
      }
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }
  return image;
}
