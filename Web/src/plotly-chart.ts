import { inlineVisualFrame } from "./inline-visual-frame";
import { sanitizeChartSvg } from "../../desktop/builtin-plugins/botling.report/src/lib/chart-svg";
import { preparePlotlyFigure, themePlotlyPaint } from "../../desktop/builtin-plugins/botling.report/src/lib/plotly-figure";

const MAX_SOURCE_BYTES = 128 * 1024;
const MAX_SVG_CHARS = 512 * 1024;
const RENDER_TIMEOUT = 10_000;

export interface PlotFigure {
  title: string;
  subtitle: string;
  json: string;
  width: number;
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

export function parsePlot(source: string): PlotParse {
  if (new TextEncoder().encode(source).length > MAX_SOURCE_BYTES) return { ok: false, reason: "shape" };
  try {
    const { data, layout } = JSON.parse(preparePlotlyFigure(source));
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
    return { ok: true, figure: { title, subtitle, width: layout.width, json: JSON.stringify({ data, layout }) } };
  } catch (error) {
    return { ok: false, reason: error instanceof Error && error.message.startsWith("invalid Plotly figure JSON") ? "json" : "shape" };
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
