import { renderFilePreview } from "./file-preview";
import { t } from "./i18n";
import { parsePlot, renderPlot, type PlotFigure } from "./plotly-chart";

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

/** Register (or clear) an optional external Mermaid renderer; without one, source fallback is shown safely. */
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

function createCopyButton(getText: () => string, label: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "md-card-btn md-card-copy";
  btn.setAttribute("aria-label", label);
  btn.title = label;
  btn.innerHTML = copyIconSvg;
  let timer: ReturnType<typeof setTimeout> | null = null;
  btn.addEventListener("click", async () => {
    const ok = await writeClipboard(getText());
    if (!ok) return;
    btn.classList.add("copied");
    btn.dataset.copied = "true";
    btn.innerHTML = checkIconSvg;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      btn.classList.remove("copied");
      delete btn.dataset.copied;
      btn.innerHTML = copyIconSvg;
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

  const renderer = mermaidRenderer;
  if (!renderer) return;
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
function plotBody(figure: PlotFigure, zoom: boolean): { body: HTMLElement; draw: () => void } {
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
  body.append(canvas);
  let drawnWidth = 0;
  const draw = () => {
    const width = Math.floor(canvas.clientWidth || (zoom ? 960 : 600));
    if (Math.abs(width - drawnWidth) < 2) return;
    drawnWidth = width;
    canvas.replaceChildren(renderPlot(figure, width, zoom));
  };
  if (typeof ResizeObserver === "function") {
    let frame = 0;
    new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(draw); }).observe(canvas);
  }
  return { body, draw };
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
export function openPlotZoom(figure: PlotFigure): void {
  closePlotZoom();
  const box = document.createElement("div");
  box.className = "md-plot-lightbox";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  box.setAttribute("aria-label", figure.title || t("chart.card"));
  const sheet = document.createElement("div");
  sheet.className = "md-plot-sheet";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "md-card-btn md-plot-close";
  close.setAttribute("aria-label", t("common.close"));
  close.title = t("common.close");
  close.innerHTML = closeIconSvg;
  close.addEventListener("click", closePlotZoom);
  const { body, draw } = plotBody(figure, true);
  sheet.append(close, body);
  box.append(sheet);
  box.addEventListener("click", (event) => { if (event.target === box) closePlotZoom(); });
  plotZoom = { box, restore: document.activeElement };
  document.body.append(box);
  document.addEventListener("keydown", onPlotZoomKey, true);
  draw();
  close.focus();
}

/**
 * A ```plotly fenced block (Plotly figure JSON) becomes a chart card in place:
 * - still being written (no closing fence yet, JSON incomplete): a quiet placeholder, no error;
 * - written: the drawn chart with no frame, copy-JSON and enlarge buttons on hover (clicking the chart enlarges it too);
 * - JSON that cannot be read or drawn: a one-line notice and the raw data (the JSON, or its numbers as a table).
 */
function upgradePlot(pre: HTMLElement, rawText: string): void {
  const source = rawText.endsWith("\n") ? rawText.slice(0, -1) : rawText;
  const closed = pre.getAttribute("data-closed") !== "0";
  const parsed = parsePlot(source);
  const card = document.createElement("div");
  card.className = "md-card md-plot-card";

  // No frame, no header: the chart sits in the reply like its own paragraphs. Copy and enlarge float at the top
  // right and show on hover or keyboard focus (always, on a screen with no hover).
  const actions = document.createElement("div");
  actions.className = "md-plot-actions";

  if (!parsed.ok && !closed && parsed.reason !== "tooLarge") {
    card.dataset.plotState = "pending";
    card.setAttribute("aria-busy", "true");
    const status = document.createElement("div");
    status.className = "md-plot-status";
    status.innerHTML = plotIconSvg;
    const words = document.createElement("span");
    words.textContent = t("chart.writing");
    status.append(words);
    const skeleton = document.createElement("div");
    skeleton.className = "md-plot-skeleton";
    skeleton.setAttribute("aria-hidden", "true");
    skeleton.innerHTML = `<i style="height:34%"></i><i style="height:58%"></i><i style="height:46%"></i><i style="height:76%"></i><i style="height:62%"></i><i style="height:88%"></i>`;
    card.append(status, skeleton);
    pre.replaceWith(card);
    return;
  }

  if (parsed.ok) {
    card.dataset.plotState = "ready";
    const { body, draw } = plotBody(parsed.figure, false);
    const expand = document.createElement("button");
    expand.type = "button";
    expand.className = "md-card-btn md-plot-expand";
    expand.setAttribute("aria-label", t("chart.expand"));
    expand.title = t("chart.expand");
    expand.innerHTML = expandIconSvg;
    const open = () => openPlotZoom(parsed.figure);
    expand.addEventListener("click", open);
    body.querySelector(".md-plot-canvas")?.addEventListener("click", open);
    actions.append(createCopyButton(() => source, t("chart.copyJSON")), expand);
    card.append(body, actions);
    pre.replaceWith(card);
    draw();
    return;
  }

  // Cannot be drawn: this one keeps a quiet frame, as the raw data under it is code.
  card.dataset.plotState = "fallback";
  const notice = document.createElement("div");
  notice.className = "md-plot-notice";
  notice.innerHTML = warnIconSvg;
  const noticeText = document.createElement("span");
  noticeText.textContent = t(parsed.reason === "json" || parsed.reason === "empty" ? "chart.badJSON" : "chart.badShape");
  notice.append(noticeText);
  const raw = document.createElement("pre");
  raw.className = "md-plot-source";
  raw.setAttribute("data-lang", "json");
  const code = document.createElement("code");
  code.className = "language-json";
  code.textContent = source;
  raw.append(code);
  actions.append(createCopyButton(() => source, t("chart.copyJSON")));
  card.append(notice, raw, actions);
  pre.replaceWith(card);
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
  } else if (lang === "plotly") {
    upgradePlot(pre, rawText);
  }
}

/**
 * Post-render deterministic upgrade pass on a `.markdown` container:
 * 1. Multi-group checklists -> `.md-checklist-grid` of `.md-card.md-checklist-card`
 * 2. Tables (`> 5` body rows or `>= 4` cols) -> `.md-card.md-table-card` (+ `data-chartable="1"` on numeric tables)
 * 3. `diff`, large `json`, `mermaid` and `plotly` fenced code blocks -> `.md-card.*`
 * 4. Tag every direct top-level block with `data-md-block="0,1,2..."`
 */
export function enhanceMarkdownCards(root: HTMLElement): void {
  upgradeChecklists(root);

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
