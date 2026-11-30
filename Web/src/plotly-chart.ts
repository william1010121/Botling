/**
 * Inline chart card drawing: a bot writes a ```plotly fenced block (a Plotly figure as JSON) in its
 * reply and the chat draws it in place as inline SVG, so there is no after-the-fact "visualize" step.
 * Plotly.js itself is not shipped; this reads the small part of the figure schema bots write
 * (scatter lines/markers, bar, sankey, treemap; layout title/subtitle/axis titles/annotations) and
 * draws it in the report's Plotly look: soft palette, faint gridlines, no ticks, title left with a grey
 * subtitle, values labelled on the chart. Every colour is a tokens.css variable, so light and dark follow.
 * The JSON is untrusted: it is only read as numbers and text (textContent, never markup).
 */

export const PLOT_MAX_SOURCE_CHARS = 200_000;
const MAX_POINTS = 2000;
const MAX_TRACES = 12;
const MAX_NODES = 300;

export interface PlotTrace {
  type: "scatter" | "bar" | "sankey" | "treemap";
  name: string;
  x: (number | string)[];
  y: (number | string)[];
  mode: string;
  dash: boolean;
  horizontal: boolean;
  color: string | null;
  text: string[] | null;
  /** sankey */
  nodes: { label: string; color: string | null }[];
  links: { source: number; target: number; value: number }[];
  /** treemap */
  labels: string[];
  parents: string[];
  values: number[];
}

export interface PlotAnnotation { x: number | string; y: number | string; text: string }

export interface PlotFigure {
  title: string;
  subtitle: string;
  xTitle: string;
  yTitle: string;
  xSuffix: string;
  ySuffix: string;
  traces: PlotTrace[];
  annotations: PlotAnnotation[];
}

export type PlotParse = { ok: true; figure: PlotFigure } | { ok: false; reason: "empty" | "json" | "shape" | "unsupported" | "tooLarge" };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value.slice(0, 200) : typeof value === "number" && Number.isFinite(value) ? String(value) : "");
const textOf = (value: unknown): string => (isObject(value) ? text(value.text) : text(value));
const cells = (value: unknown): (number | string)[] =>
  Array.isArray(value) ? value.slice(0, MAX_POINTS).map((item) => (typeof item === "number" && Number.isFinite(item) ? item : text(item))) : [];
const numbers = (value: unknown): number[] =>
  Array.isArray(value) ? value.slice(0, MAX_POINTS).map((item) => (typeof item === "number" && Number.isFinite(item) ? item : Number.NaN)) : [];

const colorNames: Record<string, string> = {
  blue: "var(--blue)", orange: "var(--orange)", green: "var(--green)", red: "var(--error)",
  gray: "var(--faint)", grey: "var(--faint)", highlight: "var(--blue)", muted: "var(--faint)",
};
const palette = ["var(--blue)", "var(--orange)", "var(--faint)", "var(--green)", "var(--error)", "var(--link)"];
/** Only the palette names are honoured: a figure cannot bring its own colours into the chat. */
function namedColor(value: unknown): string | null {
  return typeof value === "string" ? (colorNames[value.trim().toLowerCase()] ?? null) : null;
}

function parseTrace(raw: unknown): PlotTrace | null {
  if (!isObject(raw)) return null;
  const type = text(raw.type) || "scatter";
  if (type !== "scatter" && type !== "bar" && type !== "sankey" && type !== "treemap") return null;
  const line = isObject(raw.line) ? raw.line : {};
  const marker = isObject(raw.marker) ? raw.marker : {};
  const trace: PlotTrace = {
    type, name: text(raw.name), x: cells(raw.x), y: cells(raw.y),
    mode: text(raw.mode) || "lines+markers", dash: text(line.dash).includes("dash") || text(line.dash) === "dot",
    horizontal: text(raw.orientation) === "h", color: namedColor(line.color) ?? namedColor(marker.color),
    text: Array.isArray(raw.text) ? raw.text.slice(0, MAX_POINTS).map(text) : null,
    nodes: [], links: [], labels: [], parents: [], values: [],
  };
  if (type === "sankey") {
    const node = isObject(raw.node) ? raw.node : {};
    const link = isObject(raw.link) ? raw.link : {};
    const labels = Array.isArray(node.label) ? node.label.slice(0, MAX_NODES).map(text) : [];
    const colors = Array.isArray(node.color) ? node.color : [];
    trace.nodes = labels.map((label, index) => ({ label, color: namedColor(colors[index]) }));
    const source = numbers(link.source), target = numbers(link.target), value = numbers(link.value);
    for (let index = 0; index < Math.min(source.length, target.length, value.length, 400); index++) {
      const from = source[index]!, to = target[index]!, amount = value[index]!;
      if (Number.isInteger(from) && Number.isInteger(to) && from >= 0 && to >= 0 && from < labels.length && to < labels.length && from !== to && amount > 0) {
        trace.links.push({ source: from, target: to, value: amount });
      }
    }
    return trace.links.length ? trace : null;
  }
  if (type === "treemap") {
    trace.labels = Array.isArray(raw.labels) ? raw.labels.slice(0, MAX_NODES).map(text) : [];
    trace.parents = Array.isArray(raw.parents) ? raw.parents.slice(0, MAX_NODES).map(text) : [];
    trace.values = numbers(raw.values).slice(0, MAX_NODES);
    return trace.labels.length && trace.values.some((value) => value > 0) ? trace : null;
  }
  if (type === "bar" && trace.horizontal) [trace.x, trace.y] = [trace.y, trace.x];
  const count = Math.min(trace.x.length, trace.y.length);
  if (!count) return null;
  trace.x = trace.x.slice(0, count);
  trace.y = trace.y.slice(0, count);
  return trace;
}

/** Reads the figure JSON a bot wrote; `reason` says why it cannot be drawn (the card then shows the raw data). */
export function parsePlot(source: string): PlotParse {
  const raw = source.trim();
  if (!raw) return { ok: false, reason: "empty" };
  if (raw.length > PLOT_MAX_SOURCE_CHARS) return { ok: false, reason: "tooLarge" };
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return { ok: false, reason: "json" }; }
  if (!isObject(value) || !Array.isArray(value.data) || !value.data.length) return { ok: false, reason: "shape" };
  const traces = value.data.slice(0, MAX_TRACES).map(parseTrace).filter((trace): trace is PlotTrace => trace !== null);
  if (!traces.length) return { ok: false, reason: "unsupported" };
  const layout = isObject(value.layout) ? value.layout : {};
  const title = isObject(layout.title) ? layout.title : {};
  const xaxis = isObject(layout.xaxis) ? layout.xaxis : {};
  const yaxis = isObject(layout.yaxis) ? layout.yaxis : {};
  const annotations = Array.isArray(layout.annotations)
    ? layout.annotations.slice(0, 12).flatMap((item): PlotAnnotation[] => {
        if (!isObject(item) || !text(item.text)) return [];
        const x = typeof item.x === "number" ? item.x : text(item.x), y = typeof item.y === "number" ? item.y : text(item.y);
        return x === "" || y === "" ? [] : [{ x, y, text: text(item.text) }];
      })
    : [];
  return {
    ok: true,
    figure: {
      title: textOf(layout.title), subtitle: textOf(title.subtitle),
      xTitle: textOf(xaxis.title), yTitle: textOf(yaxis.title),
      xSuffix: text(xaxis.ticksuffix), ySuffix: text(yaxis.ticksuffix), traces, annotations,
    },
  };
}

// ---- drawing ----------------------------------------------------------------------------------------------

const SVG = "http://www.w3.org/2000/svg";
function node(name: string, attrs: Record<string, string | number>, content?: string): SVGElement {
  const element = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  if (content !== undefined) element.textContent = content;
  return element;
}

const isCJK = (character: string) => /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(character);
export function textWidth(value: string, size: number): number {
  let width = 0;
  for (const character of value) width += isCJK(character) ? size : size * 0.57;
  return width;
}
function clip(value: string, size: number, room: number): string {
  if (textWidth(value, size) <= room) return value;
  let out = "";
  for (const character of value) {
    if (textWidth(out + character + "…", size) > room) break;
    out += character;
  }
  return out ? `${out}…` : "";
}

export function formatValue(value: number, suffix = ""): string {
  const rounded = Math.abs(value) >= 100 ? Math.round(value) : Math.round(value * 100) / 100;
  return `${rounded.toLocaleString("en-US", { maximumFractionDigits: 2 })}${suffix}`;
}

export function niceTicks(low: number, high: number, wanted = 4): number[] {
  if (!(high > low)) return [low];
  const rough = (high - low) / wanted;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((unit) => unit * power).find((candidate) => candidate >= rough) ?? 10 * power;
  const ticks: number[] = [];
  for (let value = Math.ceil(low / step) * step; value <= high + step * 1e-9; value += step) ticks.push(Math.round(value / step) * step);
  return ticks;
}

interface Frame { svg: SVGSVGElement; width: number; font: number; zoom: boolean }

const FONT = "-apple-system, BlinkMacSystemFont, 'PingFang TC', 'Noto Sans TC', 'Segoe UI', sans-serif";
function label(frame: Frame, x: number, y: number, content: string, extra: Record<string, string | number> = {}, tone = "var(--muted)"): SVGElement {
  const element = node("text", { x, y, class: "plot-text", style: `fill: ${tone}`, ...extra }, content);
  frame.svg.append(element);
  return element;
}

/** Same-height labels are pushed apart so end-of-line names never sit on one another. */
function spread(positions: number[], gap: number, low: number, high: number): number[] {
  const order = positions.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
  const placed = order.map((item) => item.value);
  for (let index = 1; index < placed.length; index++) placed[index] = Math.max(placed[index]!, placed[index - 1]! + gap);
  const over = (placed.at(-1) ?? 0) - high;
  if (over > 0) for (let index = 0; index < placed.length; index++) placed[index]! -= over;
  for (let index = 0; index < placed.length; index++) placed[index] = Math.max(placed[index]!, low + index * gap);
  const out = new Array<number>(positions.length);
  order.forEach((item, index) => { out[item.index] = placed[index]!; });
  return out;
}

function drawLegend(frame: Frame, figure: PlotFigure, top: number): number {
  const items = figure.traces.filter((trace) => trace.name);
  if (!items.length) return 0;
  let x = 0, y = top + 10;
  items.forEach((trace, index) => {
    const width = textWidth(trace.name, frame.font) + 22;
    if (x + width > frame.width && x > 0) { x = 0; y += 18; }
    frame.svg.append(node("circle", { cx: x + 5, cy: y - 4, r: 4.5, style: `fill: ${trace.color ?? palette[index % palette.length]}` }));
    label(frame, x + 15, y, trace.name, {}, "var(--soft-text)");
    x += width + 8;
  });
  return y - top + 8;
}

function cartesian(frame: Frame, figure: PlotFigure): number {
  const { width, font } = frame;
  const traces = figure.traces.filter((trace) => trace.type === "scatter" || trace.type === "bar");
  const bars = traces.some((trace) => trace.type === "bar");
  const horizontal = bars && traces.every((trace) => trace.type === "bar" && trace.horizontal);
  const valueSuffix = horizontal ? figure.xSuffix : figure.ySuffix;
  const categorical = traces.some((trace) => trace.x.some((value) => typeof value === "string"));
  const categories: string[] = [];
  if (categorical || bars) {
    for (const trace of traces) trace.x.forEach((value) => { const key = String(value); if (!categories.includes(key)) categories.push(key); });
  }
  const yValues = traces.flatMap((trace) => trace.y.filter((value): value is number => typeof value === "number"));
  if (!yValues.length) return 0;
  const lineEnds = !bars && traces.length > 0 && traces.every((trace) => trace.mode.includes("lines") && trace.x.length > 2);
  const endLabels = traces.map((trace) => {
    const last = trace.y.at(-1);
    return typeof last === "number" ? `${trace.name ? `${trace.name}  ` : ""}${formatValue(last, valueSuffix)}` : "";
  });
  const endWidth = lineEnds ? Math.max(...endLabels.map((value) => textWidth(value, font))) + 12 : 8;
  const compact = lineEnds && endWidth > width * 0.36;
  const legendHeight = traces.length > 1 && (compact || bars || (!lineEnds && traces.every((trace) => trace.mode.includes("lines")))) ? drawLegend(frame, figure, 0) : 0;
  const top = (figure.yTitle && !horizontal ? 22 : 6) + legendHeight;
  if (figure.yTitle && !horizontal) label(frame, 0, top - 8, figure.yTitle);

  if (horizontal) return horizontalBars(frame, figure, traces, categories, top, valueSuffix);

  let low = Math.min(...yValues), high = Math.max(...yValues);
  if (bars) low = Math.min(0, low);
  let ticks = niceTicks(low, high, frame.zoom ? 5 : 4);
  const step = ticks.length > 1 ? ticks[1]! - ticks[0]! : 0;
  if (step) { low = Math.floor(low / step + 1e-9) * step; high = Math.ceil(high / step - 1e-9) * step; ticks = niceTicks(low, high, 99).filter((tick) => Math.abs(tick / step - Math.round(tick / step)) < 1e-6); }
  const tickWidth = Math.max(...ticks.map((tick) => textWidth(formatValue(tick), font)));
  const right = lineEnds ? (compact ? Math.max(...traces.map((trace) => textWidth(formatValue(trace.y.at(-1) as number, valueSuffix), font))) + 12 : endWidth) : 8;
  const left = tickWidth + 10;
  const bottom = 22 + (figure.xTitle ? 20 : 0);
  const plotHeight = Math.max(120, Math.min(frame.zoom ? 460 : 250, width * (frame.zoom ? 0.48 : 0.5)));
  const plotLeft = left, plotRight = width - right, plotWidth = Math.max(60, plotRight - plotLeft);
  const yAt = (value: number) => top + plotHeight - ((value - low) / (high - low || 1)) * plotHeight;

  const numericX = !categorical && !bars;
  const xs = traces.flatMap((trace) => trace.x.filter((value): value is number => typeof value === "number"));
  const xLow = numericX ? Math.min(...xs) : 0, xHigh = numericX ? Math.max(...xs) : 0;
  const distinctX = [...new Set(xs)].sort((a, b) => a - b);
  const allInteger = distinctX.length > 0 && distinctX.length <= 12 && distinctX.every(Number.isInteger) && traces.some((trace) => trace.mode.includes("lines"));
  const skip = Math.max(1, Math.ceil((distinctX.length * font * 2.4) / plotWidth));
  const xTicks = numericX ? (allInteger ? distinctX.filter((_, at) => at % skip === 0) : niceTicks(xLow, xHigh, Math.max(3, Math.floor(plotWidth / 70)))) : [];
  const xMin = numericX ? Math.min(xLow, xTicks[0] ?? xLow) : 0, xMax = numericX ? Math.max(xHigh, xTicks.at(-1) ?? xHigh) : 0;
  const slot = plotWidth / Math.max(1, categories.length);
  const xAt = (value: number | string) => {
    if (numericX && typeof value === "number") return plotLeft + ((value - xMin) / (xMax - xMin || 1)) * plotWidth;
    const index = Math.max(0, categories.indexOf(String(value)));
    return bars ? plotLeft + slot * (index + 0.5) : plotLeft + (categories.length > 1 ? (plotWidth * index) / (categories.length - 1) : plotWidth / 2);
  };
  const inset = !numericX && !bars ? 6 : 0; // the first and last point keep clear of the labels around them

  for (const tick of ticks) {
    frame.svg.append(node("line", { x1: plotLeft, x2: plotRight, y1: yAt(tick), y2: yAt(tick), class: "plot-grid" }));
    label(frame, plotLeft - 8, yAt(tick) + font * 0.35, formatValue(tick), { "text-anchor": "end" });
  }
  if (numericX) {
    for (const tick of xTicks) {
      if (traces.some((trace) => trace.type === "scatter" && trace.mode === "markers")) {
        frame.svg.append(node("line", { x1: xAt(tick), x2: xAt(tick), y1: top, y2: top + plotHeight, class: "plot-grid" }));
      }
      label(frame, xAt(tick), top + plotHeight + 18, formatValue(tick, figure.xSuffix), { "text-anchor": "middle" });
    }
  } else {
    const every = Math.max(1, Math.ceil((Math.max(...categories.map((name) => textWidth(name, font))) + 10) / slot));
    categories.forEach((category, index) => {
      if (index % every) return;
      const x = xAt(category);
      label(frame, x, top + plotHeight + 18, clip(category, font, slot * every - 4), { "text-anchor": "middle" });
    });
  }
  if (figure.xTitle) label(frame, plotLeft + plotWidth / 2, top + plotHeight + 40, figure.xTitle, { "text-anchor": "middle" });

  const groupCount = traces.filter((trace) => trace.type === "bar").length;
  let highlightMax = -Infinity;
  if (groupCount === 1) highlightMax = Math.max(...yValues);
  let barIndex = 0;
  const endY: number[] = [];
  traces.forEach((trace, index) => {
    const tone = trace.color ?? palette[index % palette.length]!;
    const points = trace.x.map((x, at) => ({ x, y: trace.y[at] })).filter((point): point is { x: number | string; y: number } => typeof point.y === "number");
    if (trace.type === "bar") {
      const barWidth = Math.min(46, (slot * 0.7) / groupCount);
      const offset = (barIndex - (groupCount - 1) / 2) * barWidth;
      barIndex++;
      for (const [at, point] of points.entries()) {
        const x = xAt(point.x) + offset - barWidth / 2, y = Math.min(yAt(point.y), yAt(0)), h = Math.abs(yAt(0) - yAt(point.y));
        const strong = groupCount === 1 ? point.y === highlightMax : true;
        frame.svg.append(node("rect", { x, y, width: barWidth - 2, height: Math.max(1, h), rx: 3, style: groupCount === 1 && !trace.color ? (strong ? "fill: var(--blue)" : "fill: var(--faint); fill-opacity: .55") : `fill: ${tone}` }));
        const shown = trace.text?.[at] || formatValue(point.y, valueSuffix);
        if (barWidth > 18 || groupCount === 1) label(frame, x + (barWidth - 2) / 2, y - 6, shown, { "text-anchor": "middle", "font-weight": strong ? 650 : 400 }, strong ? "var(--text)" : "var(--muted)");
      }
      return;
    }
    const strong = index === 0 || traces.length === 1;
    const drawLine = trace.mode.includes("lines");
    const drawDots = trace.mode.includes("markers") || !drawLine;
    const stroke = trace.dash ? "var(--faint)" : tone;
    if (drawLine) {
      const path = points.map((point, at) => `${at ? "L" : "M"}${(xAt(point.x) + (at === 0 ? inset : at === points.length - 1 ? -inset : 0)).toFixed(1)},${yAt(point.y).toFixed(1)}`).join("");
      frame.svg.append(node("path", { d: path, class: "plot-line", style: `stroke: ${stroke}; stroke-width: ${strong ? 3 : 2.2}${trace.dash ? "; stroke-dasharray: 6 5" : ""}` }));
    }
    if (drawDots && !trace.dash) {
      const small = drawLine;
      for (const point of points) {
        frame.svg.append(node("circle", small
          ? { cx: xAt(point.x) + (point === points[0] ? inset : point === points.at(-1) ? -inset : 0), cy: yAt(point.y), r: strong ? 3.6 : 3, style: `fill: ${stroke}` }
          : { cx: xAt(point.x), cy: yAt(point.y), r: 5, style: `fill: ${stroke}; fill-opacity: .55; stroke: ${stroke}; stroke-width: 1.5` }));
      }
    }
    const last = points.at(-1);
    endY.push(last ? yAt(last.y) : Number.NaN);
  });

  for (const note of figure.annotations) {
    const x = xAt(note.x), y = typeof note.y === "number" ? yAt(note.y) : Number.NaN;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const hit = traces.some((trace) => trace.x.some((value, at) => value === note.x && trace.y[at] === note.y));
    if (hit) frame.svg.append(node("circle", { cx: x, cy: y, r: 6, style: "fill: var(--orange); stroke: var(--text); stroke-width: 2" }));
    const anchorEnd = x > plotLeft + plotWidth * 0.62;
    label(frame, anchorEnd ? x - 12 : x + 12, y - 10, clip(note.text, font, plotWidth * 0.6), { "text-anchor": anchorEnd ? "end" : "start" }, "var(--orange)");
  }

  if (lineEnds) {
    const ys = spread(endY.map((value) => (Number.isFinite(value) ? value : top)), font + 4, top, top + plotHeight);
    traces.forEach((trace, index) => {
      const tone = trace.dash ? "var(--faint)" : (trace.color ?? palette[index % palette.length]!);
      const shown = compact ? formatValue(trace.y.at(-1) as number, valueSuffix) : endLabels[index]!;
      label(frame, plotRight + 10, ys[index]! + font * 0.35, shown, { "font-weight": index === 0 || traces.length === 1 ? 650 : 400 }, index === 0 || traces.length === 1 ? tone : "var(--muted)");
    });
  }
  return top + plotHeight + bottom;
}

function horizontalBars(frame: Frame, figure: PlotFigure, traces: PlotTrace[], categories: string[], top: number, suffix: string): number {
  const { width, font } = frame;
  const labelRoom = Math.min(width * 0.38, Math.max(...categories.map((name) => textWidth(name, font))) + 4);
  const valueRoom = Math.max(...traces.flatMap((trace) => trace.y.map((value) => (typeof value === "number" ? textWidth(formatValue(value, suffix), font) : 0)))) + 10;
  const plotLeft = labelRoom + 12, plotWidth = Math.max(60, width - plotLeft - valueRoom);
  const max = Math.max(...traces.flatMap((trace) => trace.y.filter((value): value is number => typeof value === "number")), 1);
  const barHeight = traces.length > 1 ? 13 : 22, rowGap = traces.length > 1 ? 14 : 12;
  const rowHeight = barHeight * traces.length + rowGap;
  const single = traces.length === 1;
  const best = single ? Math.max(...traces[0]!.y.filter((value): value is number => typeof value === "number")) : Infinity;
  categories.forEach((category, row) => {
    const y = top + row * rowHeight;
    label(frame, labelRoom, y + (barHeight * traces.length) / 2 + font * 0.35, clip(category, font, labelRoom), { "text-anchor": "end" }, "var(--text)");
    traces.forEach((trace, index) => {
      const at = trace.x.findIndex((value) => String(value) === category);
      const value = trace.y[at];
      if (typeof value !== "number") return;
      const strong = single ? value === best : true;
      const tone = trace.color ?? palette[index % palette.length]!;
      const length = Math.max(2, (value / max) * plotWidth), by = y + index * barHeight;
      frame.svg.append(node("rect", { x: plotLeft, y: by, width: length, height: barHeight - (traces.length > 1 ? 2 : 0), rx: 3, style: single && !trace.color ? (strong ? "fill: var(--blue)" : "fill: var(--faint); fill-opacity: .55") : `fill: ${tone}` }));
      label(frame, plotLeft + length + 8, by + barHeight / 2 + font * 0.35, trace.text?.[at] || formatValue(value, suffix), { "font-weight": strong ? 650 : 400 }, strong ? "var(--text)" : "var(--muted)");
    });
  });
  return top + categories.length * rowHeight;
}

function sankey(frame: Frame, trace: PlotTrace): number {
  const { width, font } = frame;
  const count = trace.nodes.length;
  const into = new Array<number>(count).fill(0), out = new Array<number>(count).fill(0), depth = new Array<number>(count).fill(0);
  for (const link of trace.links) { out[link.source]! += link.value; into[link.target]! += link.value; }
  for (let pass = 0; pass < count; pass++) {
    let moved = false;
    for (const link of trace.links) if (depth[link.target]! < depth[link.source]! + 1 && depth[link.source]! < count) { depth[link.target] = depth[link.source]! + 1; moved = true; }
    if (!moved) break;
  }
  const size = trace.nodes.map((_, index) => Math.max(into[index]!, out[index]!));
  const columns = Math.max(...depth) + 1;
  // Nodes nothing leaves (the outcomes) all stand in the last column, as Plotly's default "justify" does.
  depth.forEach((value, index) => { if (out[index] === 0 && into[index]! > 0) depth[index] = columns - 1; });
  const members = Array.from({ length: columns }, (_, column) => depth.flatMap((value, index) => (value === column && size[index]! > 0 ? [index] : [])));
  const gap = 12;
  const tallest = Math.max(...members.map((list) => list.length));
  const height = Math.max(190, Math.min(frame.zoom ? 480 : 300, tallest * 56 + 40, width * 0.7));
  const scale = Math.min(...members.map((list) => (height - gap * (list.length - 1)) / (list.reduce((sum, index) => sum + size[index]!, 0) || 1)));
  const barWidth = 10, top = 6;
  const columnX = (column: number) => (columns === 1 ? 0 : (column * (width - barWidth)) / (columns - 1));
  const y0 = new Array<number>(count).fill(0);
  members.forEach((list) => {
    const total = list.reduce((sum, index) => sum + size[index]! * scale, 0) + gap * (list.length - 1);
    let y = top + (height - total) / 2;
    list.sort((a, b) => a - b);
    for (const index of list) { y0[index] = y; y += size[index]! * scale + gap; }
  });
  const best = depth.map((value, index) => ({ value, index })).filter((item) => item.value > 0 && item.value < columns - 1).sort((a, b) => size[b.index]! - size[a.index]!)[0]?.index ?? -1;
  const finals = members[columns - 1] ?? [];
  const tone = (index: number): string => {
    const named = trace.nodes[index]!.color;
    if (named) return named;
    if (depth[index] === 0) return "var(--faint)";
    if (columns > 2 && depth[index] === columns - 1) return ["var(--green)", "var(--green)", "var(--error)"][Math.min(finals.indexOf(index), 2)] ?? "var(--green)";
    return index === best ? "var(--blue)" : palette[(index % 2) + 1]!;
  };
  const used = new Array<number>(count).fill(0), taken = new Array<number>(count).fill(0);
  const ordered = [...trace.links].sort((a, b) => y0[a.target]! - y0[b.target]! || y0[a.source]! - y0[b.source]!);
  const links = ordered.map((link) => {
    const sy = y0[link.source]! + used[link.source]!; used[link.source]! += link.value * scale;
    return { link, sy };
  });
  for (const { link, sy } of links) {
    const ty = y0[link.target]! + taken[link.target]!; taken[link.target]! += link.value * scale;
    const x1 = columnX(depth[link.source]!) + barWidth, x2 = columnX(depth[link.target]!), mid = (x1 + x2) / 2, h = link.value * scale;
    const first = depth[link.source] === 0;
    frame.svg.append(node("path", {
      d: `M${x1},${sy}C${mid},${sy} ${mid},${ty} ${x2},${ty}L${x2},${ty + h}C${mid},${ty + h} ${mid},${sy + h} ${x1},${sy + h}Z`,
      style: `fill: ${first ? "var(--faint)" : tone(link.source)}; fill-opacity: ${first ? 0.2 : 0.22}`,
    }));
  }
  trace.nodes.forEach((entry, index) => {
    if (size[index]! <= 0) return;
    const x = columnX(depth[index]!), h = Math.max(2, size[index]! * scale);
    frame.svg.append(node("rect", { x, y: y0[index]!, width: barWidth, height: h, style: `fill: ${tone(index)}` }));
    const lastColumn = depth[index] === columns - 1 && columns > 1;
    const room = (width - barWidth) / Math.max(1, columns - 1) - barWidth - 8;
    const shown = clip(`${entry.label}  ${formatValue(size[index]!)}`, font, columns === 1 ? width - 20 : Math.max(60, room + (lastColumn ? 0 : 20)));
    label(frame, lastColumn ? x - 6 : x + barWidth + 6, y0[index]! + h / 2 + font * 0.35, shown, { "text-anchor": lastColumn ? "end" : "start" }, "var(--text)");
  });
  return top + height + 6;
}

interface Box { name: string; value: number; children: Box[]; x: number; y: number; w: number; h: number }
function squarify(items: Box[], x: number, y: number, w: number, h: number): void {
  const total = items.reduce((sum, item) => sum + item.value, 0);
  if (!items.length || total <= 0 || w <= 0 || h <= 0) return;
  const sorted = [...items].sort((a, b) => b.value - a.value);
  let rx = x, ry = y, rw = w, rh = h, left = total;
  while (sorted.length) {
    const short = Math.min(rw, rh), area = (rw * rh) / left;
    const worst = (row: Box[]) => {
      const sum = row.reduce((s, item) => s + item.value * area, 0);
      return Math.max(...row.map((item) => Math.max((short * short * item.value * area) / (sum * sum), (sum * sum) / (short * short * item.value * area))));
    };
    const row: Box[] = [sorted.shift()!];
    while (sorted.length && worst([...row, sorted[0]!]) <= worst(row)) row.push(sorted.shift()!);
    const sum = row.reduce((s, item) => s + item.value, 0), thick = (sum * area) / short;
    let offset = 0;
    for (const item of row) {
      const length = ((item.value * area) / thick);
      if (rw >= rh) Object.assign(item, { x: rx, y: ry + offset, w: thick, h: length }); else Object.assign(item, { x: rx + offset, y: ry, w: length, h: thick });
      offset += length;
    }
    if (rw >= rh) { rx += thick; rw -= thick; } else { ry += thick; rh -= thick; }
    left -= sum;
  }
}

const treemapPalette = ["var(--blue)", "var(--orange)", "var(--green)", "var(--faint)", "var(--error)", "var(--link)"];
function treemap(frame: Frame, trace: PlotTrace): number {
  const { width, font } = frame;
  const boxes = new Map<string, Box>();
  trace.labels.forEach((name, index) => boxes.set(name, { name, value: Math.max(0, trace.values[index] ?? 0), children: [], x: 0, y: 0, w: 0, h: 0 }));
  const roots: Box[] = [];
  trace.labels.forEach((name, index) => {
    const parent = boxes.get(trace.parents[index] ?? "");
    const box = boxes.get(name)!;
    if (parent && parent !== box) parent.children.push(box); else roots.push(box);
  });
  const sum = (box: Box): number => (box.children.length ? (box.value = box.children.reduce((total, child) => total + sum(child), 0)) : box.value);
  roots.forEach(sum);
  const grouped = roots.some((root) => root.children.length);
  const height = Math.max(200, Math.min(frame.zoom ? 520 : 320, width * 0.62));
  const header = grouped ? font + 10 : 0;
  squarify(roots.filter((root) => root.value > 0), 0, 0, width, height);
  roots.forEach((root, index) => {
    if (root.value <= 0) return;
    const tone = treemapPalette[index % treemapPalette.length]!;
    const leaves: Box[] = grouped && root.children.length ? root.children.filter((child) => child.value > 0) : [root];
    let inner = { x: root.x, y: root.y, w: root.w, h: root.h };
    if (grouped && root.children.length) {
      label(frame, root.x, root.y + font, clip(root.name, font, root.w - 4), {}, "var(--soft-text)");
      inner = { x: root.x, y: root.y + header, w: root.w, h: Math.max(0, root.h - header) };
      const flat: Box[] = leaves.flatMap((child) => (child.children.length ? child.children : [child])).filter((child) => child.value > 0);
      squarify(flat, inner.x, inner.y, inner.w, inner.h);
      leaves.splice(0, leaves.length, ...flat);
    }
    leaves.forEach((leaf, at) => {
      const w = leaf.w - 2, h = leaf.h - 2;
      if (w <= 1 || h <= 1) return;
      const mix = grouped ? 26 : 22 + (at % 3) * 4;
      frame.svg.append(node("rect", { x: leaf.x + 1, y: leaf.y + 1, width: w, height: h, rx: 2, style: `fill: color-mix(in srgb, ${tone} ${mix}%, var(--bubble)); stroke: color-mix(in srgb, ${tone} 40%, var(--bubble)); stroke-width: .75` }));
      if (w < 40 || h < font + 8) return;
      label(frame, leaf.x + 8, leaf.y + font + 5, clip(leaf.name, font, w - 14), { "font-weight": 650 }, "var(--text)");
      if (h >= font * 2 + 12) label(frame, leaf.x + 8, leaf.y + font * 2 + 7, formatValue(leaf.value), {}, "var(--soft-text)");
    });
  });
  return height + 2;
}

/** Draws the figure at `width` px into a fresh SVG (its height follows the chart kind). */
export function renderPlot(figure: PlotFigure, width: number, zoom = false): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg") as SVGSVGElement;
  const frame: Frame = { svg, width: Math.max(220, Math.round(width)), font: zoom ? 13.5 : 12.5, zoom };
  svg.setAttribute("class", "plot-svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", [figure.title, figure.subtitle].filter(Boolean).join(" — "));
  svg.setAttribute("style", `font-family: ${FONT}; font-size: ${frame.font}px`);
  const first = figure.traces[0]!;
  const height = first.type === "sankey" ? sankey(frame, first) : first.type === "treemap" ? treemap(frame, first) : cartesian(frame, figure);
  svg.setAttribute("viewBox", `0 0 ${frame.width} ${Math.ceil(height)}`);
  svg.setAttribute("width", String(frame.width));
  svg.setAttribute("height", String(Math.ceil(height)));
  return svg;
}
