/** The chat page's words in English: the keys every other language has (see `../i18n.ts`). One file an area, in `en/`. */

import { messages } from "./en/messages";
import { panels } from "./en/panels";
import { plugins } from "./en/plugins";
import { shell } from "./en/shell";
import { shortcuts } from "./en/shortcuts";
import { storage } from "./en/storage";
import { tasks } from "./en/tasks";
import { workflow } from "./en/workflow";

export type Word = string | readonly [one: string, other: string];

export const en = {
  ...messages,
  ...panels,
  ...plugins,
  ...shell,
  ...shortcuts,
  ...storage,
  ...tasks,
  ...workflow,
} as const satisfies Record<string, Word>;

export type Key = keyof typeof en;
export type Dictionary = Record<Key, Word>;
