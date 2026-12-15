// The live area's charts: one small line chart per series the worker's log repeats (metrics.ts), drawn inline as SVG in
// the theme's colours, like the chat's html_render cards. Every number shown is the text the log wrote (no rounding):
// the latest value, the top and bottom of the y axis (the largest and smallest values), each point's tooltip. A new
// reading updates a chart in place: the line grows to its new point and the latest dot glides there.
import { el } from "./dom";
import type { Point, Series } from "./metrics";

const SVG = "http://www.w3.org/2000/svg";
/** Points with a tooltip, newest last (older ones still draw the line). */
const HIT_POINTS = 120;

type Place = { left: number; top: number };

/**
 * Where each point sits, in % of the plot: x over the first x to the axis end (the written end, as page 20 of 20, so the
 * line shows how far the run got), or to the last point (`toEnd` false: the sparkline).
 */
function places(series: Series, toEnd = true): Place[] {
  const points = series.points;
  const x0 = points[0]!.x, x1 = Math.max(points.at(-1)!.x, toEnd ? series.xMax ?? -Infinity : -Infinity);
  const ys = points.map(point => point.y);
  const low = Math.min(...ys), high = Math.max(...ys);
  return points.map(point => ({
    left: x1 > x0 ? (point.x - x0) / (x1 - x0) * 100 : 100,
    top: high > low ? 8 + (high - point.y) / (high - low) * 84 : 50,
  }));
}

const fixed = (n: number) => Math.round(n * 100) / 100;
const lineOf = (at: readonly Place[]) => at.map((p, i) => (i ? "L" : "M") + fixed(p.left) + " " + fixed(p.top)).join(" ");
const areaOf = (at: readonly Place[]) => lineOf(at) + " L" + fixed(at.at(-1)!.left) + " 100 L" + fixed(at[0]!.left) + " 100 Z";

/** Sets a path's shape; when one point was added, it starts from the old shape with the new point on the old last one. */
function shape(path: SVGPathElement, next: string, from: string | null) {
  path.setAttribute("d", next);
  if (from === null) {
    path.style.removeProperty("d");
    return;
  }
  path.style.setProperty("d", "path(\"" + from + "\")");
  void path.getBoundingClientRect();
  path.style.setProperty("d", "path(\"" + next + "\")");
}

const extremes = (points: readonly Point[]) => points.reduce((acc, point) => ({
  high: point.y > acc.high.y ? point : acc.high, low: point.y < acc.low.y ? point : acc.low,
}), { high: points[0]!, low: points[0]! });

const tip = (series: Series, point: Point) => (point.xText ? point.xText + " · " : "") + series.name + " " + point.yText;

/** A new chart for `series`. */
export function drawChart(series: Series) {
  const figure = el("figure", "pg-chart");
  figure.dataset.metric = series.name;
  const head = el("figcaption", "pg-chart-head");
  head.append(el("span", "name", series.name), el("span", "at"), el("b", "v"));
  const plot = el("div", "pg-plot");
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 100 100");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  for (const cls of ["grid", "area", "line"]) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("class", cls);
    path.setAttribute("vector-effect", "non-scaling-stroke");
    svg.append(path);
  }
  svg.querySelector(".grid")!.setAttribute("d", "M0 8 L100 8 M0 92 L100 92");
  // A grid: the y labels (largest and smallest value) left of the canvas, the x labels under it.
  const ys = el("div", "pg-yax"), canvas = el("div", "pg-canvas"), axis = el("div", "pg-x");
  ys.append(el("span", "pg-y top"), el("span", "pg-y bottom"));
  canvas.append(svg, el("span", "pg-hits"), el("i", "pg-pt"));
  axis.append(el("span", "from"), el("span", "to"));
  plot.append(ys, canvas, axis);
  figure.append(head, plot);
  updateChart(figure, series, false);
  return figure;
}

/** Brings `figure` to `series` in place: the line grows to a new point and the latest dot glides to it. */
export function updateChart(figure: HTMLElement, series: Series, animate = true) {
  const points = series.points, latest = points.at(-1)!;
  const at = places(series), end = at.at(-1)!;
  const line = figure.querySelector<SVGPathElement>("path.line")!, area = figure.querySelector<SVGPathElement>("path.area")!;
  const before = Number(figure.dataset.count ?? 0);
  const grew = animate && before > 0 && points.length === before + 1;
  // One more point: the old shape, with the new point first on the old last one, so the line can grow to it.
  const start = grew ? at.slice(0, -1) : null;
  shape(line, lineOf(at), start ? lineOf([...start, start.at(-1)!]) : null);
  shape(area, areaOf(at), start ? areaOf([...start, start.at(-1)!]) : null);
  figure.dataset.count = String(points.length);

  const head = figure.querySelector(".pg-chart-head")!;
  head.querySelector(".at")!.textContent = latest.xText ?? "";
  const value = head.querySelector<HTMLElement>(".v")!;
  const changed = value.textContent !== latest.yText || figure.dataset.x !== String(latest.x);
  value.textContent = latest.yText;
  figure.dataset.x = String(latest.x);
  const { high, low } = extremes(points);
  figure.querySelector(".pg-y.top")!.textContent = high.yText;
  figure.querySelector(".pg-y.bottom")!.textContent = high.y === low.y ? "" : low.yText;
  figure.setAttribute("role", "img");
  figure.setAttribute("aria-label", series.name + " 最新 " + latest.yText + (latest.xText ? "（" + latest.xText + "）" : ""));

  const dot = figure.querySelector<HTMLElement>(".pg-pt")!;
  dot.style.left = end.left + "%";
  dot.style.top = end.top + "%";
  dot.title = tip(series, latest);
  if (animate && changed) {
    dot.classList.remove("new");
    void dot.offsetWidth;
    dot.classList.add("new");
  }
  const hits = figure.querySelector(".pg-hits")!;
  const first = Math.max(0, points.length - HIT_POINTS);
  hits.replaceChildren(...points.slice(first).map((point, i) => {
    const hit = el("i");
    hit.style.left = at[first + i]!.left + "%";
    hit.style.top = at[first + i]!.top + "%";
    hit.title = tip(series, point);
    return hit;
  }));

  figure.querySelector(".pg-x .from")!.textContent = points[0]!.xText ?? "";
  figure.querySelector(".pg-x .to")!.textContent = series.axis && series.xMax !== null && series.xMax > latest.x
    ? series.axis + " " + series.xMax : latest.xText ?? "";
}

/**
 * Makes `box` hold one chart per series, in order, updating the charts it already has in place, adding new ones and
 * dropping those whose series is gone.
 */
export function syncCharts(box: HTMLElement, list: readonly Series[]) {
  const old = new Map([...box.children].map(node => [(node as HTMLElement).dataset.metric ?? "", node as HTMLElement] as const));
  list.forEach((series, i) => {
    const figure = old.get(series.name);
    old.delete(series.name);
    if (figure) updateChart(figure, series);
    const node = figure ?? drawChart(series);
    if (box.children[i] !== node) box.insertBefore(node, box.children[i] ?? null);
  });
  for (const node of old.values()) node.remove();
}

/** A one-line sparkline of `series` and its latest value, for the folded line. */
export function spark(series: Series) {
  const node = el("span", "pg-spark");
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 100 100");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("vector-effect", "non-scaling-stroke");
  path.setAttribute("d", lineOf(places(series, false)));
  svg.append(path);
  const latest = series.points.at(-1)!;
  node.append(svg, el("span", "name", series.name), el("b", "", latest.yText));
  node.title = tip(series, latest);
  return node;
}
