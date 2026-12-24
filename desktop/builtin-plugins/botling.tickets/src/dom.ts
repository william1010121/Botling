// The panel's small DOM helpers and its icons (the app's chrome icons plus the ticket tab's own).
import type { Ticket } from "../../../plugin-sdk/tickets/store";
import type { State } from "../../../plugin-sdk/tickets/model";
import { chromeIconPaths } from "../../../plugin-sdk/icons";

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cssClass = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = cssClass;
  node.textContent = text;
  return node;
}

export function button(text: string, action: (() => void) | null, cssClass = "") {
  const node = el("button", cssClass, text);
  node.type = "button";
  node.onclick = action;
  return node;
}

export const paths = {
  ...chromeIconPaths,
  grid: "M2.5 2.5h4v4h-4zM9.5 2.5h4v4h-4zM2.5 9.5h4v4h-4zM9.5 9.5h4v4h-4z",
  workflow: "M5 8a1.4 1.4 0 1 1-2.8 0A1.4 1.4 0 1 1 5 8zM13.8 3.7a1.4 1.4 0 1 1-2.8 0 1.4 1.4 0 1 1 2.8 0z" +
    "M13.8 12.3a1.4 1.4 0 1 1-2.8 0 1.4 1.4 0 1 1 2.8 0zM5 8h2c1.8 0 1.7-4.3 4-4.3M7 8c1.8 0 1.7 4.3 4 4.3",
  plus: "M8 3v10M3 8h10",
  uturn: "M6 4L3 7l3 3M3 7h6.5a3.5 3.5 0 0 1 0 7H8",
  sliders: "M3 5h4M10 5h3M3 11h2M8 11h5M7 3.5v3M5 9.5v3",
  check: "M4 8.4l2.6 2.6L12 5.4",
  xmark: "M4.5 4.5l7 7M11.5 4.5l-7 7",
  sidebarLeft: "M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1zM6 3.5v9M3 6h1.4M3 8h1.4",
  doc: "M4.5 2h4.5l2.5 2.5V14h-7zM9 2v2.5h2.5",
  flask: "M6.5 2.5h3M7 2.5v4L3.4 12.4a1 1 0 0 0 .9 1.6h7.4a1 1 0 0 0 .9-1.6L9 6.5v-4M4.8 10h6.4",
  expand: "M3 6V3h3M10 3h3v3M13 10v3h-3M6 13H3v-3",
  collapse: "M6 3v3H3M13 6h-3V3M10 13v-3h3M3 10h3v3",
  bubble: "M3 3h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2v-2H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z",
  history: "M2.8 8a5.2 5.2 0 1 0 1.5-3.7M2.6 2.8v2.6h2.6M8 5.3V8l1.9 1.2",
  arrowRight: "M3 8h9.5M9 4.5L12.5 8 9 11.5",
  more: "M3 7.6v.8M8 7.6v.8M13 7.6v.8",
  fork: "M6.4 3.6a1.4 1.4 0 1 1-2.8 0 1.4 1.4 0 1 1 2.8 0zM12.4 3.6a1.4 1.4 0 1 1-2.8 0 1.4 1.4 0 1 1 2.8 0zM5 5v8.5M11 5c0 3.6-6 2.6-6 6",
};

export function svgIcon(name: keyof typeof paths, size = 15) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.4");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[name]);
  svg.append(path);
  return svg;
}

export function icon(name: keyof typeof paths, label: string, action: (() => void) | null = null) {
  const node = button("", action, "icon");
  node.append(svgIcon(name, 16));
  node.title = label;
  node.setAttribute("aria-label", label);
  return node;
}

export type IconName = keyof typeof paths;

export const gap = () => el("span", "gap");
export const separator = () => el("i", "sep");
export const divider = () => el("div", "hr");
export const heading = (text: string) => el("h2", "", text);
export const ident = (ticket: Ticket) => el("span", "id", ticket.id);

export function stamp(iso: string, prefix = "") {
  const time = el("time");
  const date = new Date(iso);
  if (Number.isFinite(date.getTime())) {
    time.dateTime = iso;
    time.title = date.toLocaleString();
    time.textContent = prefix + date.toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  }
  return time;
}

export const updated = (ticket: Ticket, prefix = "") => stamp(ticket.updatedAt, prefix);

export const CHAT_STATE_NAMES = { open: "進行中", waiting: "等你", done: "有結論" } as const;

/** The state the chat pane shows: 進行中, 等你 or 有結論. */
export function chatLabel(state: keyof typeof CHAT_STATE_NAMES, queued = false) {
  const node = el("span", queued ? "state queued" : "state");
  node.dataset.s = state;
  node.title = "工單狀態：" + CHAT_STATE_NAMES[state] + (queued ? "，worker 排隊中" : "");
  if (queued) node.append(svgIcon("queue", 13), "排隊中");
  else node.textContent = CHAT_STATE_NAMES[state];
  return node;
}

export function stateLabel(state: State, queued = false, lane = false) {
  const node = el("span", queued ? "state queued" : "state");
  node.dataset.s = state;
  node.title = "工單狀態：" + state + (queued ? "，worker 排隊中" : "");
  if (queued) node.append(svgIcon("queue", 13), "排隊中");
  else node.textContent = lane && state === "待審視" ? "待我審視" : state;
  return node;
}
