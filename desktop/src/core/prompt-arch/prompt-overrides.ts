// Per-turn prompt text hot-loaded from a file (user decision 2026-12-17: "Make it hot-loadable: developer mode reads an override file,
// so wording changes take effect without a rebuild").
//
// While the app's developer mode is on, `<server data dir>/prompt-overrides/<name>.txt` replaces the built-in text when it holds any
// (trimmed); a missing or empty file, developer mode off, or a read that fails (logged once per problem) means the built-in constant.
// It is read as each turn goes out (a stat, and a read only when the file's mtime or size changed), so an edit takes effect on the next
// message, with no restart and no new session. `desktop/scripts/push-prompt-override.sh <name> <file>` puts a file in place.
// Only GRAPHIC_REPLY_RULE (`graphic-reply`) reads it today; with the polished or slides switch on, the note is composed from
// words.ts instead (a whole-text replacement cannot carry their sentences). Like builtin-overrides it is the developer's switch, not a boundary
// against code that can already write the user's files, so it adds no guards beyond falling back.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { GRAPHIC_REPLY_RULE } from "./words";

/** The folder under the server data dir, beside `builtin-overrides`. */
export const PROMPT_OVERRIDES_DIR = "prompt-overrides";

export type PromptOverrideName = "graphic-reply";

/** Where the override file for `name` goes. */
export function promptOverrideFile(dataDir: string, name: PromptOverrideName): string {
  return join(dataDir, PROMPT_OVERRIDES_DIR, `${name}.txt`);
}

/**
 * A reader of one per-turn text: `fallback` unless developer mode is on (`developerMode`, asked at each call; a throw counts as off)
 * and the override file has text.
 */
export function promptOverride(file: string, fallback: string, developerMode: () => boolean, log: (line: string) => void = () => {}): () => string {
  let cached: { mtimeMs: number; size: number; text: string } | null = null;
  let lastProblem = "";
  const problem = (why: string): string => {
    const line = `Prompt override ${file}: ${why}; the built-in text is used.`;
    if (line !== lastProblem) { lastProblem = line; log(line); }
    return fallback;
  };
  return () => {
    let on = false;
    try { on = developerMode() === true; } catch { on = false; }
    if (!on) return fallback;
    let stat;
    try { stat = statSync(file); } catch (error) {
      cached = null;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { lastProblem = ""; return fallback; }
      return problem(`could not be read (${(error as NodeJS.ErrnoException).code ?? "error"})`);
    }
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
      try { cached = { mtimeMs: stat.mtimeMs, size: stat.size, text: readFileSync(file, "utf8").trim() }; } catch (error) {
        cached = null;
        return problem(`could not be read (${(error as NodeJS.ErrnoException).code ?? "error"})`);
      }
    }
    lastProblem = "";
    return cached.text || fallback;
  };
}

/** The visual-reply rule (GRAPHIC_REPLY_RULE) for each turn, from `<dataDir>/prompt-overrides/graphic-reply.txt` while developer mode is on. */
export function graphicReplyRule(dataDir: string, developerMode: () => boolean, log?: (line: string) => void): () => string {
  return promptOverride(promptOverrideFile(dataDir, "graphic-reply"), GRAPHIC_REPLY_RULE, developerMode, log);
}
