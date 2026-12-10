import { BotId } from "../contract/views";
import { CHAT_TAB, EMPTY_TAB_LAYOUT, MAX_REMEMBERED_TABS, TabLayout, layoutBotId, tabLayoutFor, type TabLayoutEdit } from "../contract/tab-layout";

const entries = (value: unknown): [string, unknown][] => value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [];
const botEntries = (value: unknown) => entries(value).filter(([id]) => BotId.safeParse(id).success).slice(-500);

function readLayout(value: unknown, fallback: TabLayout): TabLayout | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const parsed = TabLayout.safeParse(value);
  if (parsed.success) return parsed.data;
  const fields = new Map(entries(value));
  const read = <K extends keyof TabLayout>(key: K): TabLayout[K] => {
    const field = TabLayout.shape[key].safeParse(fields.get(key));
    return field.success ? field.data as TabLayout[K] : fallback[key];
  };
  return { order: read("order"), shown: read("shown"), hidden: read("hidden"), labels: read("labels"), defaultTab: read("defaultTab") };
}

/** Old pins are visibility overrides. Leave order empty until the first edit so pins retain the registry's order. */
export function readTabLayouts(layouts: unknown, pins: unknown): Record<string, TabLayout> {
  const out = new Map<string, TabLayout>();
  for (const [botId, list] of botEntries(pins)) {
    if (!Array.isArray(list)) continue;
    const shown = [...new Set(list.flatMap((key: unknown) => {
      const parsed = TabLayout.shape.shown.element.safeParse(key);
      return parsed.success ? [parsed.data] : [];
    }))].slice(0, 30);
    if (shown.length) out.set(layoutBotId(botId), { ...EMPTY_TAB_LAYOUT, shown });
  }
  for (const [botId, value] of botEntries(layouts)) {
    const id = layoutBotId(botId);
    const layout = readLayout(value, out.get(id) ?? EMPTY_TAB_LAYOUT);
    if (layout) out.set(id, layout);
  }
  return Object.fromEntries([...out].slice(-500));
}

export function editTabLayouts(layouts: unknown, pins: unknown, edit: TabLayoutEdit): Record<string, TabLayout> {
  const all = readTabLayouts(layouts, pins);
  const id = layoutBotId(edit.botId);
  const current = tabLayoutFor(all, id);
  // Keep the slots of uninstalled/unavailable tabs, so plugging one back in recovers its position.
  const available = new Set(edit.catalog.filter((tab) => tab !== CHAT_TAB));
  let order = [...new Set([CHAT_TAB, ...current.order, ...edit.catalog, ...current.shown, ...current.hidden, ...Object.keys(current.labels)])];
  if (edit.order) {
    const ranked = [...new Set([...edit.order, ...edit.catalog])].filter((tab) => available.has(tab));
    let index = 0;
    order = order.map((tab) => available.has(tab) ? ranked[index++]! : tab);
  }
  const { visibility, label } = edit;
  const shown = new Set(current.shown);
  const hidden = new Set(current.hidden);
  const labels = new Map(Object.entries(current.labels));
  if (visibility && available.has(visibility.tab)) {
    (visibility.shown ? hidden : shown).delete(visibility.tab);
    (visibility.shown ? shown : hidden).add(visibility.tab);
  }
  if (label && available.has(label.tab)) {
    if (label.text === null) labels.delete(label.tab);
    else labels.set(label.tab, label.text);
  }
  const defaultTab = edit.defaultTab === CHAT_TAB || (edit.defaultTab && available.has(edit.defaultTab)) ? edit.defaultTab : current.defaultTab;
  // Make room for current tabs by dropping the oldest unavailable entries first.
  const expired = order.filter((tab) => tab !== CHAT_TAB && !available.has(tab)).slice(0, Math.max(0, order.length - MAX_REMEMBERED_TABS));
  for (const tab of expired) {
    shown.delete(tab);
    hidden.delete(tab);
    labels.delete(tab);
  }
  order = order.filter((tab) => !expired.includes(tab));
  delete all[id];
  all[id] = { order, shown: [...shown], hidden: [...hidden], labels: Object.fromEntries(labels), defaultTab };
  return Object.fromEntries(Object.entries(all).slice(-500));
}
