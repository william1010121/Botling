import type { Dictionary } from "./en";
import { messages } from "./zh-Hant/messages";
import { panels } from "./zh-Hant/panels";
import { plugins } from "./zh-Hant/plugins";
import { shell } from "./zh-Hant/shell";
import { shortcuts } from "./zh-Hant/shortcuts";
import { storage } from "./zh-Hant/storage";
import { tasks } from "./zh-Hant/tasks";
import { workflow } from "./zh-Hant/workflow";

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
  ...workflow,
};
