// The one frame of every inline card in the chat (style: chat/08-inline-cards.css). A card is a head (icon, title, status,
// actions), a body and a foot; its state (idle, pending, running, done, failed, cancelled) is the only thing that picks its
// colours. Chart, choices, "enter the arena", schedule and plugin-install cards are all built from `inlineCard`, so
// a new card is a body and a few buttons, not a new look.
import { t, type Key } from "./i18n";

export type CardState = "idle" | "pending" | "running" | "done" | "failed" | "cancelled";

const svg = (body: string, size = 16, extra = "") => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${body}</svg>`;

/** The icons cards use (24px grid, 2px stroke, like the rest of the chat); the size is the first argument of `icon`. */
const bodies = {
  slides: `<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M12 16v4M8 20h8"/>`,
  chart: `<path d="M4 4v16h16"/><path d="m7.5 15 3.5-4.5 3 2.5 4.5-6"/>`,
  choices: `<path d="M9 6h11M9 12h11M9 18h11"/><path d="m3.5 6 1 1 2-2M3.5 12l1 1 2-2M3.5 18l1 1 2-2"/>`,
  arena: `<path d="m12 19 7-7 3 3-7 7z"/><path d="m18 13-1.5-7.5L2 2l3.5 14.5L13 18z"/><path d="m2 2 7.5 7.5"/><circle cx="11" cy="11" r="2"/>`,
  clock: `<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>`,
  puzzle: `<path d="M10 4.5a2 2 0 1 1 4 0V6h3.5A1.5 1.5 0 0 1 19 7.5V11h-1.5a2 2 0 1 0 0 4H19v3.5a1.5 1.5 0 0 1-1.5 1.5H14v-1.5a2 2 0 1 0-4 0V20H6.5A1.5 1.5 0 0 1 5 18.5V15h1.5a2 2 0 1 0 0-4H5V7.5A1.5 1.5 0 0 1 6.5 6H10z"/>`,
  play: `<path d="M7 5.5v13l11-6.5z" fill="currentColor"/>`,
  stop: `<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/>`,
  close: `<path d="M6 6l12 12M18 6 6 18"/>`,
  chevron: `<path d="m6 15 6-6 6 6"/>`,
  check: `<path d="m5 12.5 4.5 4.5L19 7.5"/>`,
  alert: `<path d="M12 3.5 2.5 20h19z"/><path d="M12 10v4.5M12 17.2v.1"/>`,
  retry: `<path d="M20 5v5h-5"/><path d="M19.5 10A8 8 0 1 0 20 13"/>`,
  report: `<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 13h6M10 17h4"/>`,
  eye: `<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.6"/>`,
  pen: `<path d="M4 20l1-4L16.5 4.5a2 2 0 0 1 3 3L8 19z"/>`,
  shield: `<path d="M12 3 5 6v5.5c0 4.2 2.8 7.4 7 9 4.2-1.6 7-4.8 7-9V6z"/><path d="M12 8.5v4M12 15.5v.1"/>`,
  folder: `<path d="M3.5 6.5A1.5 1.5 0 0 1 5 5h4l2 2.5h8A1.5 1.5 0 0 1 20.5 9v8.5A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z"/>`,
  copy: `<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>`,
  download: `<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>`,
  expand: `<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>`,
  more: `<g fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></g>`,
  history: `<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1L3.5 8.5"/><path d="M3.5 4v4.5H8M12 8v4.5l3 1.5"/>`,
  repeat: `<path d="M17 3l3 3-3 3"/><path d="M4 11V9a3 3 0 0 1 3-3h13M7 21l-3-3 3-3"/><path d="M20 13v2a3 3 0 0 1-3 3H4"/>`,
  reply: `<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>`,
  message: `<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 4v-4h0A1.5 1.5 0 0 1 4 14.5z"/>`,
  globe: `<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.7 5.6 3.7 9S14.5 18.4 12 21c-2.5-2.6-3.7-5.6-3.7-9S9.5 5.6 12 3z"/>`,
  terminal: `<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="m7 10 3 2.5L7 15M12.5 15H17"/>`,
  branch: `<circle cx="6" cy="5.5" r="2"/><circle cx="6" cy="18.5" r="2"/><circle cx="18" cy="9" r="2"/><path d="M6 7.5v9M18 11c0 3-3 3.5-7 4.5-2.3.6-5 .5-5 .5"/>`,
  arrowRight: `<path d="M5 12h14M13 6l6 6-6 6"/>`,
  arrowOut: `<path d="M8 16 18 6M10 6h8v8"/>`,
  send: `<path d="M12 19V5M6 11l6-6 6 6"/>`,
  sparkle: `<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" fill="currentColor" stroke="none"/>`,
  bot: `<rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 4v4M9 13v1.5M15 13v1.5"/>`,
  chevronRight: `<path d="m9 6 6 6-6 6"/>`,
  chevronLeft: `<path d="m15 6-6 6 6 6"/>`,
  undo: `<path d="M8.5 5 4 9.5 8.5 14"/><path d="M4 9.5h10a6 6 0 0 1 0 12h-3"/>`,
  ticket: `<path d="M4 6h16a1 1 0 0 1 1 1v3a2 2 0 0 0 0 4v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-3a2 2 0 0 0 0-4V7a1 1 0 0 1 1-1z"/><path d="M14 6v12" stroke-dasharray="2 2.6"/>`,
} as const;
export type IconName = keyof typeof bodies;
export const icon = (name: IconName, size = 16): string => svg(bodies[name], size);

/** The little state glyphs of a step or a status: dashed (waits), arc (runs), filled check / cross, dash. */
export const stateIcons = {
  pending: svg(`<circle cx="12" cy="12" r="8" stroke-dasharray="3 3.6"/>`),
  running: svg(`<circle cx="12" cy="12" r="8" opacity=".22"/><path d="M12 4a8 8 0 0 1 8 8"/>`, 16, 'class="ic-spin"'),
  done: svg(`<circle cx="12" cy="12" r="9" fill="currentColor" stroke="none"/><path d="m8 12.4 2.8 2.8L16.2 9.6" stroke="var(--card)" stroke-width="2.4"/>`),
  failed: svg(`<circle cx="12" cy="12" r="9" fill="currentColor" stroke="none"/><path d="M9 9l6 6M15 9l-6 6" stroke="var(--card)" stroke-width="2.4"/>`),
  skipped: svg(`<circle cx="12" cy="12" r="8"/><path d="M8.5 12h7"/>`),
  cancelled: svg(`<circle cx="12" cy="12" r="8"/><path d="M8.5 12h7"/>`),
} as const;
/** The same glyphs at 13px, inside a status chip. */
const chipIcons: Record<Exclude<CardState, "idle">, string> = {
  pending: svg(`<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5l3 1.5"/>`, 13),
  running: svg(`<circle cx="12" cy="12" r="8" opacity=".25"/><path d="M12 4a8 8 0 0 1 8 8"/>`, 13, 'class="ic-spin"'),
  done: svg(`<path d="m5 12.5 4.5 4.5L19 7.5"/>`, 13, 'stroke-width="2.6"'),
  failed: svg(`<path d="M6 6l12 12M18 6 6 18"/>`, 13, 'stroke-width="2.6"'),
  cancelled: svg(`<circle cx="12" cy="12" r="8"/><path d="M8.5 12h7"/>`, 13),
};

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Puts one of the app's own SVG glyphs (`icon`, `stateIcons`) into a node; never outside text. */
export function addGlyph(node: HTMLElement, markup: string, where: "beforeend" | "afterbegin" = "beforeend"): void {
  node.insertAdjacentHTML(where, markup);
}

export interface ButtonSpec {
  /** primary: the one decision of the card; accent: a safe next step; ghost: quiet; danger: stops something. */
  kind?: "primary" | "accent" | "ghost" | "danger" | "plain";
  icon?: IconName;
  /** Words on the button; without them it is a square icon button and `label` is its tooltip. */
  text?: string;
  label?: string;
  disabled?: boolean;
  onClick?: () => void;
}
export function cardButton(spec: ButtonSpec): HTMLButtonElement {
  const button = el("button", `ic-btn ${spec.kind && spec.kind !== "plain" ? spec.kind : ""}${spec.text ? "" : " square"}`.trim());
  button.type = "button";
  button.innerHTML = (spec.icon ? icon(spec.icon, 14) : "") + (spec.text ? `<span>${escapeText(spec.text)}</span>` : "");
  const label = spec.label ?? spec.text ?? "";
  if (label) { button.title = label; button.setAttribute("aria-label", label); }
  button.disabled = !!spec.disabled;
  if (spec.onClick) button.addEventListener("click", spec.onClick);
  return button;
}
export function iconButton(name: IconName, label: string, onClick?: () => void, cls = ""): HTMLButtonElement {
  const button = el("button", `ic-icon-btn ${cls}`.trim());
  button.type = "button";
  addGlyph(button, icon(name, 15));
  button.title = label;
  button.setAttribute("aria-label", label);
  if (onClick) button.addEventListener("click", onClick);
  return button;
}
function escapeText(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

export interface CardSpec {
  /** Which kind of card, for tests and per-kind tweaks: data-card="chart". */
  kind: string;
  icon: IconName;
  title: string;
  /** A second line under the title (one line; hidden when the card is narrow if `optionalSub`). */
  sub?: string | Node;
  optionalSub?: boolean;
  state?: CardState;
  /** The status chip's words; default is the state's own. Hidden in the idle state. */
  statusText?: string;
  statusIcon?: IconName;
  /** Icon buttons at the end of the head. */
  actions?: HTMLElement[];
  /** Body parts. Flush: the body has no padding (a chart fills it). */
  body?: Node[];
  flush?: boolean;
  /** An error under the body: its words, and what Retry does. */
  error?: { text: string; retry?: () => void };
  /** Loading: skeleton lines instead of the body, with these words. */
  loading?: string | { text: string; plot?: boolean };
  /** The foot: a note on the left (a Node or text) and the buttons. */
  note?: string | Node;
  buttons?: HTMLElement[];
  /** Folded to its head (a finished card shown again after a restart). */
  collapsed?: boolean;
}

/** Builds the card. Re-call it with the new spec and `replaceWith` for a state change: the frame is the same, so nothing jumps. */
export function inlineCard(spec: CardSpec): HTMLElement {
  const state = spec.state ?? "idle";
  const card = el("section", "ic-card");
  card.dataset.card = spec.kind;
  card.dataset.state = state;
  if (spec.error) card.classList.add("has-alert");

  const head = el("div", "ic-head");
  const mark = el("span", "ic-icon");
  mark.innerHTML = icon(spec.icon, 15);
  const titles = el("div", "ic-titles");
  titles.append(el("div", "ic-title", spec.title));
  if (spec.sub) {
    const sub = el("div", "ic-sub" + (spec.optionalSub ? " optional" : ""));
    if (typeof spec.sub === "string") sub.append(el("span", "", spec.sub)); else sub.append(spec.sub);
    titles.append(sub);
  }
  head.append(mark, titles);
  if (state !== "idle") {
    const words = spec.statusText ?? t(`card.state.${state}` as Key);
    const chip = el("span", "ic-status");
    chip.title = words;
    chip.setAttribute("role", "status");
    chip.innerHTML = `${spec.statusIcon ? icon(spec.statusIcon, 13) : chipIcons[state]}<span class="ic-status-text">${escapeText(words)}</span>`;
    head.append(chip);
  }
  const actions = [...(spec.actions ?? [])];
  if (spec.collapsed !== undefined) {
    const toggle = iconButton("chevron", t(spec.collapsed ? "card.expand" : "card.collapse"), undefined, "ic-chevron");
    toggle.setAttribute("aria-expanded", String(!spec.collapsed));
    toggle.addEventListener("click", () => {
      const folded = card.classList.toggle("collapsed");
      toggle.setAttribute("aria-expanded", String(!folded));
      toggle.title = t(folded ? "card.expand" : "card.collapse");
      toggle.setAttribute("aria-label", toggle.title);
    });
    actions.push(toggle);
    card.classList.toggle("collapsed", spec.collapsed);
  }
  if (actions.length) { const box = el("span", "ic-actions"); box.append(...actions); head.append(box); }
  card.append(head);

  if (spec.loading) {
    const loading = typeof spec.loading === "string" ? { text: spec.loading, plot: false } : spec.loading;
    const box = el("div", "ic-loading");
    box.setAttribute("role", "status");
    const line = el("div", "ic-loading-line");
    line.innerHTML = stateIcons.running;
    line.append(el("span", "", loading.text));
    box.append(line);
    if (loading.plot) box.append(el("span", "ic-skel ic-skel-plot"));
    else for (let i = 0; i < 3; i += 1) box.append(el("span", "ic-skel"));
    card.append(box);
  } else if (spec.body?.length) {
    const body = el("div", "ic-body" + (spec.flush ? " flush" : ""));
    body.append(...spec.body);
    card.append(body);
  }
  if (spec.error) {
    const alert = el("div", "ic-alert");
    alert.setAttribute("role", "alert");
    alert.innerHTML = icon("alert", 15);
    alert.append(el("span", "", spec.error.text));
    if (spec.error.retry) alert.append(cardButton({ icon: "retry", text: t("card.retry"), kind: "plain", onClick: spec.error.retry }));
    card.append(alert);
  }
  if (spec.note || spec.buttons?.length) {
    const foot = el("div", "ic-foot");
    if (spec.note) {
      const note = el("div", "ic-foot-note");
      if (typeof spec.note === "string") note.append(el("span", "", spec.note)); else note.append(spec.note);
      foot.append(note);
    }
    if (spec.buttons?.length) foot.append(...spec.buttons);
    card.append(foot);
  }
  return card;
}

/** One `icon · label · value` row of a card's body (a schedule's "when", a plugin's permission). */
export function cardRow(name: IconName, text: string, opts: { label?: string; detail?: string; tag?: string; warn?: boolean } = {}): HTMLElement {
  const row = el("li", "ic-row" + (opts.warn ? " warn" : ""));
  const mark = el("span", "ic-row-icon");
  mark.innerHTML = icon(name, 15);
  row.append(mark);
  if (opts.label) row.append(el("span", "ic-row-label", opts.label));
  const words = el("span", "ic-row-text", text);
  if (opts.detail) words.append(el("small", "", opts.detail));
  row.append(words);
  if (opts.tag) row.append(el("span", "ic-row-tag", opts.tag));
  return row;
}
export function cardRows(...rows: HTMLElement[]): HTMLElement {
  const list = el("ul", "ic-rows");
  list.append(...rows);
  return list;
}
export function cardChip(name: IconName | null, text: string, warn = false): HTMLElement {
  const chip = el("span", "ic-chip" + (warn ? " warn" : ""));
  if (name) chip.innerHTML = icon(name, 13);
  chip.append(el("span", "", text));
  chip.title = text;
  return chip;
}
