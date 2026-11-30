import { componentElement } from "./components";
import { historicalInlineComponent } from "./historical-inline";
import { t } from "./i18n";
import type { ComponentInfo, DisplayView, MessageView } from "./types";

const expandedSourceTables = new Set<string>();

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

/** Stored charts still use the card that understands their original data schema. */
export function chartOverlaySlot(
  message: MessageView,
  chart: DisplayView,
  index: number,
  components: Record<string, ComponentInfo>,
  precedingTable: HTMLElement | null,
  fallbackCard: (name: string) => HTMLElement,
): HTMLElement {
  const name = "inline-chart";
  const key = `${message.id}/chart-${chart.id ?? index}`;
  const info = historicalInlineComponent(name) ?? (Object.hasOwn(components, name) ? components[name] : undefined);
  const card = info
    ? componentElement(name, info, chart.data, null, key, chart.images, null, undefined, "chat", false, null, false)
    : null;
  const slot = document.createElement("div");
  slot.className = "chart-overlay-slot";
  if (precedingTable && card) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "chart-overlay-pill";
    const update = (expanded: boolean) => {
      precedingTable.classList.toggle("md-source-collapsed", !expanded);
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.textContent = t(expanded ? "chart.hideTable" : "chart.showTable");
    };
    update(expandedSourceTables.has(key));
    toggle.addEventListener("click", () => {
      const expanded = !expandedSourceTables.has(key);
      if (expanded) expandedSourceTables.add(key);
      else expandedSourceTables.delete(key);
      update(expanded);
    });
    slot.append(toggle);
  }
  slot.append(card ?? fallbackCard(name));
  return slot;
}
