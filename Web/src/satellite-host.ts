// R16: a satellite worker's host badge in the chat page: on its receipt (the subagent card in its bot's turn) and in the
// header of its own view. The host icon and `<machine>/<folder>` (the name cut with an ellipsis, never the icon); offline
// adds an amber dot, gone a red one with the name struck. The words are the tooltip and accessible name (UI-01).
import { t } from "./i18n";
import { icon } from "./inline-card";
import type { SatelliteHost } from "./types";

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
  badge.innerHTML = icon("host", 11);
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
