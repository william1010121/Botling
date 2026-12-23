import { renderMermaidFlowchart } from "../../desktop/src/renderer/chat-frame/mermaid-flowchart";
import { inlineCard } from "./inline-card";
import { whenNear } from "./component-frames";
import { inlineVisualKeys } from "./inline-visual-frame";
import { drawDiagram, parseDiagramBlock, parseReportBlock, reportBlockFrame, type DiagramBlock } from "./report-block";
import { renderFilePreview } from "./file-preview";
import { t } from "./i18n";
import { parsePlot, plotImage, renderPlot, type PlotFigure } from "./plotly-chart";

/**
 * Deterministic post-render upgrades for `.markdown` blocks: large/wide tables, multi-group checklists,
 * diffs, large JSON blocks, Mermaid diagrams, and `plotly` chart blocks. Short plain prose, single checklists, small tables,
 * and short code stay untouched inline (zero `.md-card` elements). Also tags direct top-level blocks
 * with `data-md-block="0,1,2..."` for downstream anchors.
 */

export const TABLE_CARD_MIN_ROWS = 6;
export const TABLE_CARD_MIN_COLS = 4;
export const TABLE_SCROLL_MIN_ROWS = 13;
export const JSON_CARD_MIN_LINES = 12;
export const JSON_CARD_MIN_CHARS = 500;
export const CHECKLIST_HEADING_MAX_CHARS = 80;

export type MermaidRenderer = (source: string, container: HTMLElement) => void | Promise<void>;

let mermaidRenderer: MermaidRenderer | null = null;

/** Override the built-in Mermaid flowchart renderer. Pass null to restore it. */
export function setMermaidRenderer(renderer: MermaidRenderer | null): void {
  mermaidRenderer = renderer;
}

const copyIconSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
const checkIconSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;
const chevronIconSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;

const statusEmojiPattern = /^(?:✅|⏳|🔴|🟡|🟢|☐|☑\uFE0F?)/u;
const doneEmojiPattern = /^(?:✅|🟢|☑\uFE0F?)/u;
const numericCellPattern = /^[+-]?(?:(?:US|NT)?[$€£¥]\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s*%)?$/;

/** Escape a single CSV cell per RFC 4180 (quote if it contains comma, quote, CR, or LF). */
export function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/** Serialize an HTML table (`thead` + `tbody`) into RFC 4180 CSV (`\r\n` row separator). */
export function tableToCsv(table: HTMLTableElement): string {
  const rows = Array.from(table.querySelectorAll("tr"));
  return rows
    .map((row) =>
      Array.from(row.children)
        .filter((cell) => cell.tagName === "TH" || cell.tagName === "TD")
        .map((cell) => escapeCsvCell((cell.textContent ?? "").trim()))
        .join(","),
    )
    .join("\r\n");
}

/** Whether a single cell value is a pure numeric value (optional sign, currency symbol, commas, percent). */
export function isNumericCell(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return numericCellPattern.test(trimmed);
}

/** Whether a table has `>= 2` body rows and at least one pure numeric column across all body rows. */
export function isChartableTable(table: HTMLTableElement): boolean {
  const bodyRows = Array.from(table.querySelectorAll("tbody tr"));
  if (bodyRows.length < 2) return false;
  const grid = bodyRows.map((tr) =>
    Array.from(tr.children)
      .filter((cell) => cell.tagName === "TD" || cell.tagName === "TH")
      .map((cell) => (cell.textContent ?? "").trim()),
  );
  const colCount = Math.max(0, ...grid.map((row) => row.length));
  for (let col = 0; col < colCount; col++) {
    if (grid.every((row) => col < row.length && isNumericCell(row[col]!))) return true;
  }
  return false;
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = typeof document.execCommand === "function" && document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/** A copy button: copies `getText()` and shows ✓ (`.copied`) for 1.6 s. `glyphs` swaps its two icons (e.g. a toolbar's size). */
export function createCopyButton(getText: () => string, label: string, glyphs = { copy: copyIconSvg, done: checkIconSvg }): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "md-card-btn md-card-copy";
  btn.setAttribute("aria-label", label);
  btn.title = label;
  btn.innerHTML = glyphs.copy;
  let timer: ReturnType<typeof setTimeout> | null = null;
  btn.addEventListener("click", async () => {
    const ok = await writeClipboard(getText());
    if (!ok) return;
    btn.classList.add("copied");
    btn.dataset.copied = "true";
    btn.innerHTML = glyphs.done;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      btn.classList.remove("copied");
      delete btn.dataset.copied;
      btn.innerHTML = glyphs.copy;
    }, 1_600);
  });
  return btn;
}

function isChecklistHeading(el: Element): boolean {
  if (/^H[234]$/.test(el.tagName)) return (el.textContent ?? "").trim().length > 0;
  if (el.tagName !== "P") return false;
  if (el.children.length !== 1 || el.children[0].tagName !== "STRONG") return false;
  const full = (el.textContent ?? "").trim();
  const strong = (el.children[0].textContent ?? "").trim();
  return full.length > 0 && full === strong && full.length <= CHECKLIST_HEADING_MAX_CHARS;
}

function checklistItems(el: Element): { items: HTMLLIElement[]; done: number; total: number } | null {
  if (el.tagName !== "UL") return null;
  const items = Array.from(el.children).filter((child): child is HTMLLIElement => child.tagName === "LI");
  if (items.length === 0) return null;
  let checklistCount = 0;
  let done = 0;
  for (const li of items) {
    if (li.classList.contains("md-task")) {
      checklistCount++;
      if (li.getAttribute("data-checked") === "true") done++;
    } else {
      const text = (li.textContent ?? "").trim();
      if (statusEmojiPattern.test(text)) {
        checklistCount++;
        if (doneEmojiPattern.test(text)) done++;
      }
    }
  }
  // At least 70% of items must be task-list items or status-emoji items (exact integer ratio).
  if (checklistCount * 10 < items.length * 7) return null;
  return { items, done, total: items.length };
}

function upgradeChecklists(root: HTMLElement): void {
  const children = Array.from(root.children);
  let i = 0;
  while (i < children.length - 1) {
    const groups: { heading: Element; ul: HTMLUListElement; done: number; total: number }[] = [];
    let j = i;
    while (j < children.length - 1) {
      const heading = children[j]!;
      const list = children[j + 1]!;
      if (!isChecklistHeading(heading)) break;
      const stats = checklistItems(list);
      if (!stats) break;
      groups.push({ heading, ul: list as HTMLUListElement, done: stats.done, total: stats.total });
      j += 2;
    }
    if (groups.length < 2) {
      i++;
      continue;
    }
    const grid = document.createElement("div");
    grid.className = "md-checklist-grid";
    const anchor = groups[0]!.heading;
    for (const group of groups) {
      const card = document.createElement("section");
      card.className = "md-card md-checklist-card";
      const head = document.createElement("div");
      head.className = "md-card-head md-checklist-head";
      const title = document.createElement("span");
      title.className = "md-checklist-title";
      title.textContent = (group.heading.textContent ?? "").trim();
      const pill = document.createElement("span");
      pill.className = group.done === group.total && group.total > 0
        ? "md-checklist-progress done"
        : "md-checklist-progress";
      pill.textContent = `${group.done}/${group.total}`;
      head.append(title, pill);
      group.ul.classList.add("md-checklist-list");
      card.append(head, group.ul);
      grid.append(card);
    }
    anchor.before(grid);
    for (const group of groups) group.heading.remove();
    i = j;
  }
}

function parseNonNegativeInt(raw: string | null): number | null {
  if (raw === null || !/^\d+$/.test(raw)) return null;
  return Number(raw);
}

function upgradeTable(scrollEl: HTMLElement): void {
  const table = scrollEl.querySelector<HTMLTableElement>(":scope > table") ?? scrollEl.querySelector("table");
  if (!table) return;
  const bodyRows = parseNonNegativeInt(scrollEl.getAttribute("data-rows"))
    ?? table.querySelectorAll("tbody tr").length;
  const colCount = parseNonNegativeInt(scrollEl.getAttribute("data-cols"))
    ?? Math.max(0, ...Array.from(table.querySelectorAll("tr")).map((tr) => tr.children.length));
  const chartable = isChartableTable(table);

  if (bodyRows < TABLE_CARD_MIN_ROWS && colCount < TABLE_CARD_MIN_COLS) {
    if (chartable) scrollEl.setAttribute("data-chartable", "1");
    return;
  }

  const card = document.createElement("div");
  card.className = bodyRows >= TABLE_SCROLL_MIN_ROWS
    ? "md-card md-table-card md-table-tall"
    : "md-card md-table-card";
  if (chartable) card.setAttribute("data-chartable", "1");

  const head = document.createElement("div");
  head.className = "md-card-head";
  const badge = document.createElement("span");
  badge.className = "md-card-badge";
  badge.textContent = `${bodyRows} × ${colCount}`;
  const actions = document.createElement("div");
  actions.className = "md-card-actions";
  actions.append(createCopyButton(() => tableToCsv(table), `${t("shortcuts.fixed.copy")} CSV`));
  head.append(badge, actions);

  scrollEl.before(card);
  card.append(head, scrollEl);
}

function fenceLang(pre: HTMLElement, code: HTMLElement): string {
  const attr = pre.getAttribute("data-lang");
  if (attr !== null) return attr.trim().toLowerCase();
  const match = /(?:^|\s)language-([^\s]+)/.exec(code.className);
  return match ? match[1]!.toLowerCase() : "";
}

function upgradeDiff(pre: HTMLElement, rawText: string, linesCount: number): void {
  const trimmed = rawText.endsWith("\n") ? rawText.slice(0, -1) : rawText;
  const lines = trimmed === "" ? [] : trimmed.split("\n");
  let adds = 0;
  let dels = 0;

  const code = document.createElement("code");
  code.className = "language-diff";
  for (const line of lines) {
    const span = document.createElement("span");
    if (line.startsWith("@@")) {
      span.className = "diff-line diff-hunk";
    } else if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git ")) {
      span.className = "diff-line diff-meta";
    } else if (line.startsWith("+")) {
      span.className = "diff-line diff-add";
      adds++;
    } else if (line.startsWith("-")) {
      span.className = "diff-line diff-del";
      dels++;
    } else {
      span.className = "diff-line diff-ctx";
    }
    span.textContent = line;
    code.append(span);
  }

  const card = document.createElement("div");
  card.className = "md-card md-diff-card";

  const head = document.createElement("div");
  head.className = "md-card-head";
  const left = document.createElement("div");
  left.className = "md-card-head-left";
  const badge = document.createElement("span");
  badge.className = "md-card-badge";
  badge.textContent = "Diff";
  const stats = document.createElement("span");
  stats.className = "md-diff-stats";
  const addEl = document.createElement("span");
  addEl.className = "md-diff-add-count";
  addEl.textContent = `+${adds}`;
  const sepEl = document.createElement("span");
  sepEl.className = "md-diff-sep";
  sepEl.textContent = "/";
  const delEl = document.createElement("span");
  delEl.className = "md-diff-del-count";
  delEl.textContent = `-${dels}`;
  stats.append(addEl, sepEl, delEl);
  left.append(badge, stats);

  const actions = document.createElement("div");
  actions.className = "md-card-actions";
  actions.append(createCopyButton(() => rawText, t("shortcuts.fixed.copy")));
  head.append(left, actions);

  const nextPre = document.createElement("pre");
  nextPre.className = "md-diff-code";
  nextPre.setAttribute("data-lang", "diff");
  nextPre.setAttribute("data-lines", String(linesCount));
  nextPre.append(code);

  card.append(head, nextPre);
  pre.replaceWith(card);
}

function upgradeJson(pre: HTMLElement, rawText: string, linesCount: number): void {
  const trimmed = rawText.endsWith("\n") ? rawText.slice(0, -1) : rawText;
  if (linesCount < JSON_CARD_MIN_LINES && trimmed.length < JSON_CARD_MIN_CHARS) return;

  const card = document.createElement("div");
  card.className = "md-card md-json-card";

  const head = document.createElement("div");
  head.className = "md-card-head";
  const left = document.createElement("div");
  left.className = "md-card-head-left";
  const badge = document.createElement("span");
  badge.className = "md-card-badge";
  badge.textContent = "JSON";
  left.append(badge);

  const body = document.createElement("div");
  body.className = "md-json-body collapsed";
  const nextPre = document.createElement("pre");
  nextPre.className = "md-json-code";
  nextPre.setAttribute("data-lang", "json");
  nextPre.setAttribute("data-lines", String(linesCount));
  const code = document.createElement("code");
  code.className = "language-json";
  renderFilePreview(code, trimmed);
  nextPre.append(code);
  body.append(nextPre);

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "md-card-btn md-card-toggle";
  const syncToggle = (expanded: boolean) => {
    body.classList.toggle("collapsed", !expanded);
    toggle.setAttribute("aria-expanded", String(expanded));
    const label = t(expanded ? "longReply.collapse" : "longReply.expand");
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
  };
  toggle.innerHTML = chevronIconSvg;
  syncToggle(false);
  toggle.addEventListener("click", () => {
    syncToggle(body.classList.contains("collapsed"));
  });

  const actions = document.createElement("div");
  actions.className = "md-card-actions";
  actions.append(createCopyButton(() => rawText, t("shortcuts.fixed.copy")), toggle);
  head.append(left, actions);

  card.append(head, body);
  pre.replaceWith(card);
}

/** How often each mermaid source failed to draw: one more try, then it stays as source (streaming draws a row often). */
const mermaidFailures = new Map<string, number>();

function upgradeMermaid(pre: HTMLElement, rawText: string, linesCount: number): void {
  const trimmed = rawText.endsWith("\n") ? rawText.slice(0, -1) : rawText;

  const card = document.createElement("div");
  card.className = "md-card md-mermaid-card";
  card.dataset.mermaidState = "source";

  const head = document.createElement("div");
  head.className = "md-card-head";
  const badge = document.createElement("span");
  badge.className = "md-card-badge";
  badge.textContent = "Diagram";
  const actions = document.createElement("div");
  actions.className = "md-card-actions";
  actions.append(createCopyButton(() => rawText, t("shortcuts.fixed.copy")));
  head.append(badge, actions);

  const preview = document.createElement("div");
  preview.className = "md-mermaid-preview";
  preview.hidden = true;

  const sourcePre = document.createElement("pre");
  sourcePre.className = "md-mermaid-source";
  sourcePre.setAttribute("data-lang", "mermaid");
  sourcePre.setAttribute("data-lines", String(linesCount));
  const code = document.createElement("code");
  code.className = "language-mermaid";
  code.textContent = trimmed;
  sourcePre.append(code);

  card.append(head, preview, sourcePre);
  pre.replaceWith(card);

  if (pre.getAttribute("data-closed") === "0") return;
  // A streaming redraw keeps this card, picture and all, instead of drawing the same fence again (keepFrames).
  inlineVisualKeys.set(card, `mermaid\n${trimmed}`);
  if ((mermaidFailures.get(trimmed) ?? 0) >= 2) return;
  const renderer = mermaidRenderer ?? renderMermaidFlowchart;
  const applyRendered = () => {
    // Re-check target state after async render (CS-02) and fail closed on empty output (L-009).
    if (preview.parentElement !== card || preview.childNodes.length === 0) return;
    preview.hidden = false;
    sourcePre.hidden = true;
    card.dataset.mermaidState = "rendered";
  };
  const fallbackToSource = () => {
    preview.hidden = true;
    preview.textContent = "";
    sourcePre.hidden = false;
    card.dataset.mermaidState = "source";
    // The first time, not kept as it is: the next drawing of this row tries again.
    const failures = (mermaidFailures.get(trimmed) ?? 0) + 1;
    mermaidFailures.set(trimmed, failures);
    if (failures === 1) inlineVisualKeys.delete(card);
  };
  try {
    const result = renderer(trimmed, preview);
    if (result && typeof (result as Promise<void>).then === "function") {
      (result as Promise<void>).then(applyRendered, fallbackToSource);
    } else {
      applyRendered();
    }
  } catch {
    fallbackToSource();
  }
}

const plotIconSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 5-6"/></svg>`;
const expandIconSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>`;
const closeIconSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>`;
const warnIconSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>`;

/** Title, grey subtitle and the SVG, in one block: the card shows it, and so does the enlarged view. */
function plotBody(figure: PlotFigure, svg: string, zoom: boolean): HTMLElement {
  const body = document.createElement("div");
  body.className = zoom ? "md-plot-body zoom" : "md-plot-body";
  if (figure.title) {
    const title = document.createElement("div");
    title.className = "md-plot-title";
    title.textContent = figure.title;
    body.append(title);
  }
  if (figure.subtitle) {
    const subtitle = document.createElement("div");
    subtitle.className = "md-plot-subtitle";
    subtitle.textContent = figure.subtitle;
    body.append(subtitle);
  }
  const canvas = document.createElement("div");
  canvas.className = "md-plot-canvas";
  canvas.append(plotImage(svg, figure.title || t("chart.card")));
  body.append(canvas);
  return body;
}

let plotZoom: { box: HTMLElement; restore: Element | null } | null = null;
function closePlotZoom(): void {
  if (!plotZoom) return;
  const { box, restore } = plotZoom;
  plotZoom = null;
  box.remove();
  document.removeEventListener("keydown", onPlotZoomKey, true);
  if (restore instanceof HTMLElement) restore.focus();
}
function onPlotZoomKey(event: KeyboardEvent): void {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  closePlotZoom();
}

/** The chart enlarged over the chat, dimmed behind it; Esc, the close button or a click outside closes it. */
function openPlotZoom(label: string, mount: (sheet: HTMLElement) => void): void {
  closePlotZoom();
  const box = document.createElement("div");
  box.className = "md-plot-lightbox";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  box.setAttribute("aria-label", label);
  const sheet = document.createElement("div");
  sheet.className = "md-plot-sheet";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "md-card-btn md-plot-close";
  close.setAttribute("aria-label", t("common.close"));
  close.title = t("common.close");
  close.innerHTML = closeIconSvg;
  close.addEventListener("click", closePlotZoom);
  sheet.append(close);
  mount(sheet);
  box.append(sheet);
  box.addEventListener("click", (event) => { if (event.target === box) closePlotZoom(); });
  plotZoom = { box, restore: document.activeElement };
  document.body.append(box);
  document.addEventListener("keydown", onPlotZoomKey, true);
  close.focus();
}

function plotPending(card: HTMLElement): void {
  card.dataset.plotState = "pending";
  card.setAttribute("aria-busy", "true");
  const status = document.createElement("div");
  status.className = "md-plot-status";
  status.innerHTML = plotIconSvg;
  const words = document.createElement("span");
  words.textContent = t(card.classList.contains("md-report-card") ? "block.writing" : "chart.writing");
  status.append(words);
  const skeleton = document.createElement("div");
  skeleton.className = "md-plot-skeleton";
  skeleton.setAttribute("aria-hidden", "true");
  skeleton.innerHTML = `<i style="height:34%"></i><i style="height:58%"></i><i style="height:46%"></i><i style="height:76%"></i><i style="height:62%"></i><i style="height:88%"></i>`;
  card.replaceChildren(status, skeleton);
}

function plotFallback(card: HTMLElement, source: string, reason: "json" | "shape"): void {
  card.dataset.plotState = "fallback";
  card.removeAttribute("aria-busy");
  const notice = document.createElement("div");
  notice.className = "md-plot-notice";
  notice.innerHTML = warnIconSvg;
  const noticeText = document.createElement("span");
  const block = card.classList.contains("md-report-card");
  noticeText.textContent = t(block ? "block.badData" : reason === "json" ? "chart.badJSON" : "chart.badShape");
  notice.append(noticeText);
  const raw = document.createElement("pre");
  raw.className = "md-plot-source";
  raw.setAttribute("data-lang", "json");
  const code = document.createElement("code");
  code.textContent = source;
  raw.append(code);
  const actions = document.createElement("div");
  actions.className = "md-plot-actions";
  actions.append(createCopyButton(() => source, t(card.classList.contains("md-report-card") ? "block.copyJSON" : "chart.copyJSON")));
  card.replaceChildren(notice, raw, actions);
}

function readyVisual(card: HTMLElement, source: string, label: string, body: HTMLElement, zoom: (sheet: HTMLElement) => void, subtitle?: string): void {
  const expand = document.createElement("button");
  expand.type = "button";
  expand.className = "md-card-btn md-plot-expand";
  expand.setAttribute("aria-label", t("chart.expand"));
  expand.title = t("chart.expand");
  expand.innerHTML = expandIconSvg;
  const open = () => openPlotZoom(label, zoom);
  expand.addEventListener("click", open);
  body.querySelector(".md-plot-canvas")?.addEventListener("click", open);
  const copy = createCopyButton(() => source, t(card.classList.contains("md-report-card") ? "block.copyJSON" : "chart.copyJSON"));
  copy.classList.add("ic-icon-btn");
  expand.classList.add("ic-icon-btn");
  const head = inlineCard({ kind: card.dataset.card ?? "plotly", icon: "chart", title: label, sub: subtitle, actions: [copy, expand] }).firstElementChild!;
  head.querySelector(".ic-sub > span")?.classList.add("md-plot-subtitle");
  card.dataset.plotState = "ready";
  card.removeAttribute("aria-busy");
  // Retain an already mounted frame. Moving it would reload the document.
  for (const child of [...card.children]) if (child !== body) child.remove();
  if (!body.parentElement) card.append(body);
  card.prepend(head);
}

async function drawPlot(card: HTMLElement, source: string, figure: PlotFigure): Promise<void> {
  try {
    const drawing = fitFigure(figure, card.clientWidth);
    const svg = await renderPlot(drawing);
    if (!card.isConnected) return;
    const body = plotBody({ ...figure, title: "", subtitle: "" }, svg, false);
    body.querySelector("img")!.alt = figure.title || t("chart.card");
    await body.querySelector("img")!.decode();
    if (!card.isConnected) return;
    readyVisual(card, source, figure.title || t("chart.card"), body, (sheet) => sheet.append(plotBody(figure, svg, true)), figure.subtitle);
    watchPlotWidth(card, body, figure, drawing.width);
  } catch {
    plotFallback(card, source, "shape");
  }
}

function fitFigure(figure: PlotFigure, width: number): PlotFigure {
  return width >= 120 && width < figure.width ? { ...figure, width } : figure;
}

function watchPlotWidth(card: HTMLElement, body: HTMLElement, figure: PlotFigure, width: number): void {
  if (typeof ResizeObserver === "undefined") return;
  let requested = width;
  let rendering = false;
  const observer = new ResizeObserver(async () => {
    if (!card.isConnected) { observer.disconnect(); return; }
    if (rendering) return;
    rendering = true;
    try {
      while (card.isConnected) {
        const drawing = fitFigure(figure, card.clientWidth);
        if (drawing.width === requested) break;
        requested = drawing.width;
        const image = plotImage(await renderPlot(drawing), figure.title || t("chart.card"));
        await image.decode();
        if (card.isConnected) body.querySelector("img")?.replaceWith(image);
      }
    } catch { /* Keep the last complete chart if the resize fails. */ }
    finally { rendering = false; }
  });
  observer.observe(card);
}

async function drawReportBlock(card: HTMLElement, source: string, label: string): Promise<void> {
  try {
    const { frame, ready } = reportBlockFrame(source, label);
    card.append(frame);
    await ready;
    if (!card.isConnected) return;
    readyVisual(card, source, label, frame, (sheet) => {
      const content = document.createElement("div");
      content.className = "md-plot-body md-report-card";
      plotPending(content);
      sheet.append(content);
      const zoom = reportBlockFrame(source, label);
      content.append(zoom.frame);
      void zoom.ready.then(() => {
        content.dataset.plotState = "ready";
        content.removeAttribute("aria-busy");
        for (const child of [...content.children]) if (child !== zoom.frame) child.remove();
      }, () => plotFallback(content, source, "shape"));
    });
  } catch {
    plotFallback(card, source, "shape");
  }
}

function diagramBody(block: DiagramBlock, svg: string, label: string): HTMLElement {
  const body = document.createElement("div");
  body.className = "md-plot-body";
  for (const [text, className] of [[block.title, "md-plot-title"], [block.note, "md-plot-subtitle"]]) {
    if (!text) continue;
    const heading = document.createElement("div");
    heading.className = className;
    heading.textContent = text;
    body.append(heading);
  }
  const scroll = document.createElement("div");
  scroll.className = "md-diagram-scroll";
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", label);
  scroll.append(plotImage(svg, label));
  body.append(scroll);
  return body;
}

async function drawReportDiagram(card: HTMLElement, source: string, block: DiagramBlock, fallback: () => void): Promise<void> {
  const picture = await drawDiagram(block.source);
  if (!card.isConnected) return;
  if (picture) {
    const label = block.title || picture.ariaLabel || t("block.card");
    const body = diagramBody(block, picture.svg, label);
    try {
      await body.querySelector("img")!.decode();
      if (card.isConnected) readyVisual(card, source, label, body, (sheet) => sheet.append(diagramBody(block, picture.svg, label)));
      return;
    } catch { /* the existing display path handles failures */ }
  }
  if (card.isConnected) fallback();
}

export function historicalDiagramCard(source: string, fallback: () => HTMLElement | null): HTMLElement | undefined {
  const block = parseDiagramBlock(source, true);
  if (!block) return;
  const card = document.createElement("div");
  card.className = "md-card md-plot-card md-report-card";
  plotPending(card);
  drawNear(card, () => drawReportDiagram(card, source, block, () => {
    const legacy = fallback();
    if (legacy) card.replaceWith(legacy);
    else plotFallback(card, source, "shape");
  }));
  return card;
}

function drawNear(card: HTMLElement, draw: () => Promise<void>): void {
  const start = () => { if (card.isConnected) void draw(); };
  if (!whenNear(card, start)) queueMicrotask(start);
}

function upgradePlot(pre: HTMLElement, streaming: boolean): void {
  const source = (pre.querySelector("code")?.textContent ?? "").replace(/\n$/, "");
  const card = document.createElement("div");
  card.className = "md-card md-plot-card ic-card";
  card.dataset.card = pre.dataset.lang === "block" ? "block" : "plotly";
  if (pre.dataset.lang === "block") card.classList.add("md-report-card");
  pre.replaceWith(card);
  if (pre.getAttribute("data-closed") === "0") {
    if (streaming) plotPending(card);
    else plotFallback(card, source, "json");
    return;
  }
  inlineVisualKeys.set(card, `${pre.dataset.lang}\n${source}`);
  if (pre.dataset.lang === "block") {
    const parsed = parseReportBlock(source);
    if (!parsed.ok) { plotFallback(card, source, parsed.reason); return; }
    plotPending(card);
    const diagram = parseDiagramBlock(source);
    const drawBlock = () => drawReportBlock(card, source, parsed.label || t("block.card"));
    drawNear(card, () => diagram ? drawReportDiagram(card, source, diagram, () => {
      if (diagram.legacy) void drawBlock();
      else plotFallback(card, source, "shape");
    }) : drawBlock());
    return;
  }
  const parsed = parsePlot(source);
  if (!parsed.ok) {
    plotFallback(card, source, parsed.reason);
    return;
  }
  plotPending(card);
  drawNear(card, () => drawPlot(card, source, parsed.figure));
}

function upgradeFencedCode(pre: HTMLElement): void {
  const code = pre.querySelector<HTMLElement>(":scope > code") ?? pre.querySelector("code");
  if (!code) return;
  const lang = fenceLang(pre, code);
  if (!lang) return;
  const rawText = code.textContent ?? "";
  const trimmed = rawText.endsWith("\n") ? rawText.slice(0, -1) : rawText;
  const linesCount = parseNonNegativeInt(pre.getAttribute("data-lines"))
    ?? (trimmed === "" ? (rawText === "" ? 0 : 1) : trimmed.split("\n").length);

  if (lang === "diff") {
    upgradeDiff(pre, rawText, linesCount);
  } else if (lang === "json") {
    upgradeJson(pre, rawText, linesCount);
  } else if (lang === "mermaid") {
    upgradeMermaid(pre, rawText, linesCount);
  }
}

/**
 * Post-render deterministic upgrade pass on a `.markdown` container:
 * 1. Multi-group checklists -> `.md-checklist-grid` of `.md-card.md-checklist-card`
 * 2. Tables (`> 5` body rows or `>= 4` cols) -> `.md-card.md-table-card` (+ `data-chartable="1"` on numeric tables)
 * 3. `diff`, large `json`, `mermaid` and `plotly` fenced code blocks -> `.md-card.*`
 * 4. Tag every direct top-level block with `data-md-block="0,1,2..."`
 */
export function enhanceMarkdownCards(root: HTMLElement, streaming = false): void {
  upgradeChecklists(root);
  enhancePlotBlocks(root, streaming);

  for (const child of Array.from(root.children)) {
    if (child.classList.contains("table-scroll")) {
      upgradeTable(child as HTMLElement);
    } else if (child.tagName === "PRE") {
      upgradeFencedCode(child as HTMLElement);
    }
  }

  Array.from(root.children).forEach((child, index) => {
    child.setAttribute("data-md-block", String(index));
  });
}

/** Live and subagent prose only upgrades charts, preserving its existing Markdown presentation. */
export function enhancePlotBlocks(root: HTMLElement, streaming = false): void {
  root.querySelectorAll<HTMLElement>('pre[data-lang="plotly"], pre[data-lang="block"]').forEach((fence) => upgradePlot(fence, streaming));
}
