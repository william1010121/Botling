import { z } from "zod";
import { BotId } from "./views";

export const CHAT_TAB = "chat";
export const TAB_LABEL_MAX = 40;
export const MAX_REMEMBERED_TABS = 100;
const ArrangedTab = z.string().max(320).regex(/^[^/\s]+\/[\s\S]*$/);
const TabKey = z.union([z.literal(CHAT_TAB), ArrangedTab]);
const TabOrder = z.array(TabKey).max(MAX_REMEMBERED_TABS);
const TabLabel = z.string().trim().min(1).max(TAB_LABEL_MAX).regex(/^[^\p{Cc}\u2028\u2029]+$/u);

export const TabLayout = z.strictObject({
  order: TabOrder,
  shown: z.array(ArrangedTab).max(MAX_REMEMBERED_TABS),
  hidden: z.array(ArrangedTab).max(MAX_REMEMBERED_TABS),
  labels: z.record(ArrangedTab, TabLabel).refine((labels) => Object.keys(labels).length <= MAX_REMEMBERED_TABS),
  defaultTab: TabKey.nullable(),
});
export type TabLayout = z.infer<typeof TabLayout>;

export const TabLayoutEdit = z.strictObject({
  botId: BotId,
  catalog: z.array(TabKey).max(52),
  order: TabOrder.optional(),
  visibility: z.strictObject({ tab: ArrangedTab, shown: z.boolean() }).optional(),
  label: z.strictObject({ tab: ArrangedTab, text: TabLabel.nullable() }).optional(),
  defaultTab: TabKey.optional(),
});
export type TabLayoutEdit = z.infer<typeof TabLayoutEdit>;

export const EMPTY_TAB_LAYOUT: TabLayout = { order: [], shown: [], hidden: [], labels: {}, defaultTab: null };

export const layoutBotId = (id: string): string => /^[0-9a-f-]{36}$/i.test(id) ? id.toUpperCase() : id;

export function tabLayoutFor(layouts: Record<string, TabLayout> | undefined, botId: string | undefined): TabLayout {
  if (!botId || !layouts) return EMPTY_TAB_LAYOUT;
  const key = layoutBotId(botId);
  return Object.hasOwn(layouts, key) ? layouts[key]! : EMPTY_TAB_LAYOUT;
}
