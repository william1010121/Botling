import type { Dictionary } from "./en";
import { cards } from "./zh-Hant/cards";
import { messages } from "./zh-Hant/messages";
import { panels } from "./zh-Hant/panels";
import { plugins } from "./zh-Hant/plugins";
import { shell } from "./zh-Hant/shell";
import { shortcuts } from "./zh-Hant/shortcuts";
import { storage } from "./zh-Hant/storage";
import { tasks } from "./zh-Hant/tasks";

/**
 * The chat page's words in Traditional Chinese, as used in Taiwan (keys as in `en.ts`; one file an area, in `zh-Hant/`).
 * Each area file is typed against English's, so a key missing there is a compile error.
 */
export const zhHant: Dictionary = {
  ...messages,
  ...panels,
  ...plugins,
  ...shell,
  ...shortcuts,
  ...storage,
  ...tasks,
  ...cards,
};
