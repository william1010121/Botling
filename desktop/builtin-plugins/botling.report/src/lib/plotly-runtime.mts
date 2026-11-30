// Trusted script shared by the isolated chat frame and the report CLI's offscreen window.
export const PLOTLY_RENDER_SOURCE = `
const svgNamespace = "http://www.w3.org/2000/svg";
const svgDataPrefix = "data:image/svg+xml,";
const reservedAliasKeys = new Set(["__proto__", "constructor", "prototype", "hasOwnProperty"]);

function shortenCategoryLabel(tick, full, maxWidth) {
  if (tick.getBoundingClientRect().width <= maxWidth) return undefined;
  // Measure plain text in the same font as the tick. The original can contain styled tspans.
  const probe = tick.cloneNode(false);
  tick.after(probe);
  try {
    const characters = Array.from(full);
    let low = 0;
    let high = characters.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      probe.textContent = characters.slice(0, mid).join("") + "…";
      if (probe.getBoundingClientRect().width <= maxWidth) low = mid;
      else high = mid - 1;
    }
    return characters.slice(0, low).join("").trimEnd() + "…";
  } finally {
    probe.remove();
  }
}

async function capCategoryLabels(chart, width) {
  const changes = {};
  const shortened = new Map();
  for (const [key, axis] of Object.entries(chart._fullLayout ?? {})) {
    if (!/^yaxis[0-9]*$/.test(key) || axis.type !== "category" || !axis.ticklabelposition?.startsWith("outside")) continue;
    const selector = "." + key.replace("axis", "") + "tick > text";
    const ticks = [...chart.querySelectorAll(selector)];
    const aliases = new Map(Object.entries(axis.labelalias ?? {}));
    const aliasKeys = new Map();
    for (const [original, alias] of aliases) {
      if (!aliasKeys.has(alias)) aliasKeys.set(alias, []);
      aliasKeys.get(alias).push(original);
    }
    const labels = new Map();
    // Leave room for Plotly's tick padding and any explicit outward standoff.
    const maxWidth = Math.max(0, Math.floor(width * 0.4) - 12 - (axis.ticklabelstandoff || 0) - (axis.ticks === "outside" ? axis.ticklen : 0));
    for (const tick of ticks) {
      const raw = tick.getAttribute("data-unformatted");
      if (!raw || reservedAliasKeys.has(raw)) continue;
      const full = tick.textContent;
      const short = shortenCategoryLabel(tick, full, maxWidth);
      if (short === undefined) continue;
      const escaped = short.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      for (const original of aliasKeys.get(raw) ?? [raw]) aliases.set(original, escaped);
      labels.set(tick.__data__.x, full);
    }
    if (labels.size) {
      changes[key + ".labelalias"] = Object.fromEntries(aliases);
      shortened.set(selector, labels);
    }
  }
  if (shortened.size) await Plotly.relayout(chart, changes);
  return shortened;
}

function addFullLabelTitles(image, chart, shortened) {
  if (!shortened.size) return image;
  const svg = new DOMParser().parseFromString(decodeURIComponent(image.slice(svgDataPrefix.length)), "image/svg+xml");
  for (const [selector, labels] of shortened) {
    const exportedTicks = svg.querySelectorAll(selector);
    const liveTicks = chart.querySelectorAll(selector);
    // The export and the live chart use the same layout and tick order.
    for (const [index, tick] of liveTicks.entries()) {
      const full = labels.get(tick.__data__.x);
      const exportedTick = exportedTicks[index];
      if (full === undefined || exportedTick?.textContent !== tick.textContent) continue;
      const title = svg.createElementNS(svgNamespace, "title");
      title.setAttribute("data-full-category", "");
      title.textContent = full;
      // Plotly's static text disables pointer events. Enable them just for truncated ticks.
      exportedTick.style.pointerEvents = "auto";
      exportedTick.parentElement.prepend(title);
    }
  }
  return svgDataPrefix + encodeURIComponent(new XMLSerializer().serializeToString(svg));
}

async function renderPlotlySvg(figureJson) {
  const { data, layout } = JSON.parse(figureJson);
  const chart = document.getElementById("chart");
  try {
    await Plotly.newPlot(chart, data, layout, { staticPlot: true, displayModeBar: false });
    const shortened = await capCategoryLabels(chart, layout.width);
    const image = await Plotly.toImage(chart, { format: "svg", width: layout.width, height: layout.height });
    return addFullLabelTitles(image, chart, shortened);
  } catch (error) {
    return { figureError: error instanceof Error ? error.message.slice(0, 1024) : "" };
  } finally {
    Plotly.purge(chart);
    chart.replaceChildren();
  }
}
`;
