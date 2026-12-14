// R16: a satellite worker's host badge in the chat page: on its receipt (the subagent card in its bot's turn) and in the
// header of its own view. The host icon and `<machine>/<folder>` (the name cut with an ellipsis, never the icon); offline
// adds an amber dot, gone a red one with the name struck. The words are the tooltip and accessible name (UI-01).
import { t } from "./i18n";
import type { SatelliteHost } from "./types";

const SVG = "http://www.w3.org/2000/svg";
/** The desktop's `host` icon (monitor on a stand) on the chat's icon grid (24px, 2px stroke), built as nodes: no markup parsed. */
function hostIcon(size: number): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  const set = (node: Element, attrs: Record<string, string>) => { for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v); };
  set(svg, { width: String(size), height: String(size), viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2" });
  set(svg, { "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" });
  const rect = document.createElementNS(SVG, "rect");
  set(rect, { x: "2.5", y: "4", width: "19", height: "12.5", rx: "1.8" });
  const path = document.createElementNS(SVG, "path");
  set(path, { d: "M8.5 20.5h7M12 16.5v4" });
  svg.append(rect, path);
  return svg;
}

export function satelliteHostWords(host: SatelliteHost): string {
  const key = host.state === "offline" ? "subagent.hostOffline" : host.state === "gone" ? "subagent.hostGone" : "subagent.host";
  return t(key, { place: host.place });
}

export function satelliteHostBadge(host: SatelliteHost): HTMLElement {
  const badge = document.createElement("span");
  badge.className = `sat-host ${host.state}`;
  badge.dataset.state = host.state;
  const words = satelliteHostWords(host);
  badge.title = words;
  badge.setAttribute("role", "img");
  badge.setAttribute("aria-label", words);
  badge.append(hostIcon(11));
  const name = document.createElement("span");
  name.className = "sat-host-name";
  name.setAttribute("aria-hidden", "true");
  name.textContent = host.place;
  badge.append(name);
  if (host.state !== "live") {
    const dot = document.createElement("span");
    dot.className = "sat-host-dot";
    dot.setAttribute("aria-hidden", "true");
    badge.append(dot);
  }
  return badge;
}
