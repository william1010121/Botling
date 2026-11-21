import { post } from "./bridge";
import { componentElement } from "./components";
import { t } from "./i18n";
import type { ChartOverlayView, ComponentInfo, DisplayView, MessageView } from "./types";

/**
 * Local UI state for on-demand Haiku in-place chart overlays (`message.chartOverlay`).
 * Kept in module Sets/Maps so chat redraws (`patchState` / `setState`) preserve user toggles
 * without mutating `message.text` or round-tripping to core.
 */
const hiddenChartOverlays = new Set<string>();
const expandedSourceTables = new Set<string>();
const autoExpandedCharts = new Set<string>();
const dismissedChartStatus = new Map<string, string>();

/** Test helper: reset all module-level chart overlay UI state between test cases. */
export function resetChartOverlayState(): void {
  hiddenChartOverlays.clear();
  expandedSourceTables.clear();
  autoExpandedCharts.clear();
  dismissedChartStatus.clear();
}

export function isChartOverlayHidden(messageID: string): boolean {
  return hiddenChartOverlays.has(messageID);
}

/** Whether a bot reply should auto-expand its folded `long-reply` pieces on this render. */
export function shouldAutoExpandForCharts(message: MessageView): boolean {
  const ready = message.chartOverlay?.status === "ready" && message.chartOverlay.charts.length > 0;
  if (!ready) {
    autoExpandedCharts.delete(message.id);
    return false;
  }
  if (hiddenChartOverlays.has(message.id)) return false;
  return !autoExpandedCharts.has(message.id);
}

export function markAutoExpandedForCharts(messageID: string): void {
  autoExpandedCharts.add(messageID);
}

/**
 * Whether a message gets the icon-only "Visualize data" button in its hover action column.
 * Shown on finished bot replies that are long enough and contain digits, or any bot reply that
 * already carries a `chartOverlay` state.
 */
export function canInjectCharts(message: MessageView): boolean {
  if (message.role !== "bot") return false;
  if (message.chartOverlay) return true;
  if (message.queued || message.interrupted) return false;
  return message.text.trim().length >= 80 && /\d/.test(message.text);
}

const chartIcon = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 16v-4"/><path d="M12 16V8"/><path d="M17 16v-6"/></svg>`;
const spinnerIcon = `<svg class="chart-spinner" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9"/></svg>`;
const closeIcon = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>`;

function syncTableVisibility(bubble: HTMLElement, hidden: boolean): void {
  for (const table of bubble.querySelectorAll<HTMLElement>("[data-chart-source]")) {
    const key = table.dataset.chartSource ?? "";
    const shouldCollapse = !hidden && !expandedSourceTables.has(key);
    table.classList.toggle("md-source-collapsed", shouldCollapse);
  }
}

function applyToggleToButton(button: HTMLButtonElement, hidden: boolean): void {
  const active = !hidden;
  button.classList.toggle("active", active);
  button.setAttribute("aria-pressed", String(active));
  const label = active ? t("chart.hideAll") : t("chart.showAll");
  button.setAttribute("aria-label", label);
  button.title = label;
}

/**
 * Icon-only chart overlay button in a bot reply's hover action column:
 * - idle / empty / failed: triggers `injectCharts`
 * - loading: shows spinner, disabled, `aria-busy="true"`, stays visible
 * - ready with charts: toggles local hide/show without mutating `message.text`
 */
export function chartInjectButton(message: MessageView): HTMLButtonElement {
  const overlay = message.chartOverlay ?? null;
  const status = overlay?.status ?? "idle";
  const hasCharts = status === "ready" && (overlay?.charts?.length ?? 0) > 0;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "reply-button chart-inject-button";

  if (status === "loading") {
    button.classList.add("loading");
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.setAttribute("aria-label", t("chart.loading"));
    button.title = t("chart.loading");
    button.innerHTML = spinnerIcon;
    return button;
  }

  button.innerHTML = chartIcon;
  if (hasCharts) {
    applyToggleToButton(button, hiddenChartOverlays.has(message.id));
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const nextHidden = !hiddenChartOverlays.has(message.id);
      if (nextHidden) hiddenChartOverlays.add(message.id);
      else hiddenChartOverlays.delete(message.id);
      applyToggleToButton(button, nextHidden);
      const bubble = button.closest(".row")?.querySelector<HTMLElement>(".bubble");
      if (bubble) {
        bubble.classList.toggle("charts-hidden", nextHidden);
        for (const slot of bubble.querySelectorAll<HTMLElement>(".chart-overlay-slot")) {
          slot.hidden = nextHidden;
        }
        syncTableVisibility(bubble, nextHidden);
      }
    });
    return button;
  }

  button.setAttribute("aria-pressed", "false");
  button.setAttribute("aria-label", t("chart.visualize"));
  button.title = t("chart.visualize");
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    hiddenChartOverlays.delete(message.id);
    dismissedChartStatus.delete(message.id);
    post({ type: "injectCharts", messageID: message.id });
  });
  return button;
}

/**
 * If the immediately preceding text slice in `bubble` ends with a Markdown table block
 * (`.md-table-card` or raw `.table-scroll`), return that table element; never returns prose paragraphs.
 */
export function precedingTableBlock(bubble: HTMLElement): HTMLElement | null {
  const prev = bubble.lastElementChild as HTMLElement | null;
  if (!prev) return null;
  const markdown = prev.classList.contains("markdown")
    ? prev
    : prev.classList.contains("long-reply-box")
      ? prev.querySelector<HTMLElement>(".markdown")
      : null;
  if (!markdown) return null;
  const last = markdown.lastElementChild as HTMLElement | null;
  if (!last) return null;
  return last.matches(".md-table-card, .table-scroll") ? last : null;
}

/**
 * Render one embedded chart overlay slot (`inline-chart`, `lazy = false`) with:
 * - optional pill toggle ("Show table" / "檢視原始表格") when immediately following a Markdown table
 * - compact clear/remove action on the first overlay bar posting `{ type: "injectCharts", messageID, clear: true }`
 */
export function chartOverlaySlot(
  message: MessageView,
  chart: DisplayView,
  index: number,
  components: Record<string, ComponentInfo>,
  precedingTable: HTMLElement | null,
  fallbackCard: (name: string) => HTMLElement,
): HTMLElement | null {
  const chartName = chart.name || "inline-chart";
  const info = Object.hasOwn(components, chartName) ? components[chartName] : undefined;
  const keyBase = chart.id ? `${message.id}/chart-${chart.id}` : `${message.id}/chart-${index}`;
  const card = info
    ? componentElement(chartName, info, chart.data, null, keyBase, chart.images, null, undefined, "chat", false, null, false)
    : fallbackCard(chartName);
  if (!card) return null;

  const hidden = hiddenChartOverlays.has(message.id);
  const slotKey = `${message.id}/${chart.id ?? index}`;
  const slot = document.createElement("div");
  slot.className = "chart-overlay-slot";
  slot.dataset.chartId = chart.id ?? String(index);
  slot.hidden = hidden;

  const showClear = index === 0;
  if (precedingTable || showClear) {
    const bar = document.createElement("div");
    bar.className = "chart-overlay-bar";

    if (precedingTable) {
      precedingTable.dataset.chartSource = slotKey;
      const expanded = expandedSourceTables.has(slotKey);
      if (!hidden && !expanded) precedingTable.classList.add("md-source-collapsed");

      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "chart-overlay-pill chart-table-toggle";
      const updateToggle = (isExpanded: boolean) => {
        toggle.setAttribute("aria-expanded", String(isExpanded));
        toggle.textContent = isExpanded ? t("chart.hideTable") : t("chart.showTable");
      };
      updateToggle(expanded);
      toggle.addEventListener("click", (event) => {
        event.stopPropagation();
        const nextExpanded = !expandedSourceTables.has(slotKey);
        if (nextExpanded) expandedSourceTables.add(slotKey);
        else expandedSourceTables.delete(slotKey);
        const liveTable = precedingTable.isConnected
          ? precedingTable
          : Array.from(slot.closest(".bubble")?.querySelectorAll<HTMLElement>("[data-chart-source]") ?? [])
              .find((el) => el.dataset.chartSource === slotKey) ?? null;
        if (liveTable) liveTable.classList.toggle("md-source-collapsed", !nextExpanded);
        updateToggle(nextExpanded);
      });
      bar.append(toggle);
    }

    if (showClear) {
      const clear = document.createElement("button");
      clear.type = "button";
      clear.className = "chart-overlay-clear";
      clear.setAttribute("aria-label", t("chart.clear"));
      clear.title = t("chart.clear");
      clear.innerHTML = closeIcon;
      clear.addEventListener("click", (event) => {
        event.stopPropagation();
        hiddenChartOverlays.delete(message.id);
        autoExpandedCharts.delete(message.id);
        dismissedChartStatus.delete(message.id);
        post({ type: "injectCharts", messageID: message.id, clear: true });
      });
      bar.append(clear);
    }

    slot.append(bar);
  }

  slot.append(card);
  return slot;
}

/**
 * Inline status strip for `loading`, transient dismissible `empty`, and `failed` (with Retry + dismiss).
 * Returns null when status is `ready` with charts, or when the user dismissed this status.
 */
export function chartOverlayStatus(message: MessageView): HTMLElement | null {
  const overlay: ChartOverlayView | null | undefined = message.chartOverlay;
  if (!overlay) {
    dismissedChartStatus.delete(message.id);
    return null;
  }

  if (overlay.status === "loading") {
    dismissedChartStatus.delete(message.id);
    const strip = document.createElement("div");
    strip.className = "chart-overlay-status loading";
    strip.setAttribute("role", "status");
    strip.setAttribute("aria-live", "polite");
    const icon = document.createElement("span");
    icon.className = "chart-status-icon";
    icon.innerHTML = spinnerIcon;
    const text = document.createElement("span");
    text.textContent = t("chart.loading");
    strip.append(icon, text);
    return strip;
  }

  if (overlay.status === "empty" || (overlay.status === "ready" && overlay.charts.length === 0)) {
    const sig = "empty";
    if (dismissedChartStatus.get(message.id) === sig) return null;
    const strip = document.createElement("div");
    strip.className = "chart-overlay-status empty";
    strip.setAttribute("role", "status");
    strip.setAttribute("aria-live", "polite");
    const text = document.createElement("span");
    text.textContent = t("chart.empty");
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "chart-status-dismiss";
    dismiss.setAttribute("aria-label", t("chart.clear"));
    dismiss.innerHTML = closeIcon;
    dismiss.addEventListener("click", () => {
      dismissedChartStatus.set(message.id, sig);
      strip.remove();
    });
    strip.append(text, dismiss);
    return strip;
  }

  if (overlay.status === "failed") {
    const errorDetail = overlay.error?.trim() ?? "";
    const sig = `failed:${errorDetail}`;
    if (dismissedChartStatus.get(message.id) === sig) return null;
    const strip = document.createElement("div");
    strip.className = "chart-overlay-status failed";
    strip.setAttribute("role", "alert");
    const text = document.createElement("span");
    text.className = "chart-status-text";
    text.textContent = errorDetail ? `${t("chart.error")}: ${errorDetail}` : t("chart.error");
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "chart-status-retry";
    retry.textContent = t("chart.retry");
    retry.addEventListener("click", () => {
      dismissedChartStatus.delete(message.id);
      post({ type: "injectCharts", messageID: message.id, force: true });
    });
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "chart-status-dismiss";
    dismiss.setAttribute("aria-label", t("chart.clear"));
    dismiss.innerHTML = closeIcon;
    dismiss.addEventListener("click", () => {
      dismissedChartStatus.set(message.id, sig);
      strip.remove();
    });
    strip.append(text, retry, dismiss);
    return strip;
  }

  return null;
}
