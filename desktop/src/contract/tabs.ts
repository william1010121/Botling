import { z } from "zod";
import { BotId } from "./views";

export const TabId = z.string().regex(/^T-[a-f0-9-]{36}$/);
export const TabReference = z.strictObject({ owner: BotId, tabId: TabId });
export type TabReference = z.infer<typeof TabReference>;
export const TabViewSource = z.strictObject({
  kind: z.literal("view"), plugin: z.string().min(1).max(214), view: z.string().min(1).max(100),
});
export const TabSource = z.union([
  TabViewSource, z.strictObject({ kind: z.literal("builtin"), id: z.enum(["note", "whiteboard", "storage"]) }),
]);
export type TabViewSource = z.infer<typeof TabViewSource>;
export const Binding = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("owner") }),
  z.strictObject({ mode: z.literal("own"), botId: BotId }),
  z.strictObject({ mode: z.literal("shared"), tabId: TabId }),
]);
export const TabRow = z.strictObject({
  id: TabId, source: TabSource, bot: Binding, createdAt: z.number(),
  formerBotId: BotId.optional(),
  title: z.string().max(80).optional(), icon: z.string().max(40).optional(),
  pinned: z.boolean(), hidden: z.boolean(),
  config: z.record(z.string(), z.json()).refine(value =>
    new TextEncoder().encode(JSON.stringify(value)).byteLength <= 8 * 1024).optional(),
});
export type TabRow = z.infer<typeof TabRow>;
