// What the "@" and "/" lists offer (composer.ts). Moved out of composer.ts unchanged; its names still come from there too.
import type { ProjectFile } from "./composer-host";
import { t } from "./i18n";
import type { ChatState } from "./types";

/** Something the list offers: a bot (after @), or a command or component (after /). */
export interface Mention {
  name: string;
  kind: "bot" | "command" | "component" | "file" | "extra";
  graphicMode?: boolean;
  file?: ProjectFile;
  /** A plugin's row (`extra`): the words that replace the "@…" typed when it is picked (default `@name `). */
  insert?: string;
  about?: string;
  /** A plugin's command, run when picked (plugin-platform.md §3.3 `slash`). */
  command?: string;
  /** A component on the shared library's shelf, not on this bot's own list. */
  library?: boolean;
}

export function sigil(mention: Mention): string {
  return mention.kind === "bot" || mention.kind === "extra" ? "@" : "/";
}

/** What a plugin offers after "@": the rows for what was typed (lower case, without the "@"). */
export type MentionSource = (query: string) => { name: string; about?: string; insert?: string }[];

/** The most rows plugins add to the "@" list. */
export const EXTRA_ROWS = 8;

/** Each name once, in the order given (the first kind wins). */
function unique(entries: Mention[]): Mention[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = entry.name.toLowerCase();
    if (!entry.name || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Bots you can @ here, each once. */
export function mentionsOf(names: string[] | undefined): Mention[] {
  return unique((names ?? []).map((name) => ({ name, kind: "bot" })));
}

export const GRAPHIC_COMMAND = "show-me-only-chart";

/** The app's commands first, then the bot's own components, then the rest of the library. */
export function slashItemsOf(state: ChatState): Mention[] {
  return unique([
    ...(state.graphicMode !== undefined && !state.subagent
      ? [{ name: GRAPHIC_COMMAND, kind: "command" as const, about: t("graphic.about"), graphicMode: state.graphicMode }]
      : []),
    ...(state.slashCommands ?? []).map(({ name, about, command }): Mention => ({ name, kind: "command", about, ...(command ? { command } : {}) })),
    ...(state.slashComponents ?? []).map((name): Mention => ({ name, kind: "component" })),
    ...(state.slashLibrary ?? []).map((name): Mention => ({ name, kind: "component", about: t("composer.library"), library: true })),
  ]);
}
