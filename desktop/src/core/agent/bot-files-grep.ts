// A Claude session's Grep finds nothing in a bot's own files. The app gives every `<project>/.bot/` a .gitignore of `*`
// (projects.ts `prepareNotesFolder`), and Claude Code's Grep is ripgrep, which skips gitignored files while it walks a
// folder: Grep on `.bot/archive` said "No matches found" while Grep on `.bot/archive/2026-12.md` found 5 (2026-12-18,
// right after Claude heads were told to Grep their chat archive themselves). A glob given to ripgrep overrides its
// ignore rules, so the folder search works when the call names one.
//
// A session with Bash no longer has Grep (engine-layer.ts `BASH_SEARCH_TOOLS`; its prompt says `rg --no-ignore` for .bot/),
// so this is for the sessions without Bash, which keep it.
// Botling registers a PreToolUse hook (head.ts `BOT_FILES_GREP_HOOK`, matcher Grep) on every non-harmless claude
// session, bot heads and app-managed workers alike. A Grep of a folder inside a `.bot` folder that names neither a glob
// nor a type gets `glob: "*"` (`updatedInput`; checked on claude 2.1.340: the folder search then finds the file, and
// without the hook it does not). Like background-cap.ts it sets no permission decision, so the normal permission flow
// decides on the call.
//
// Left alone on purpose: the `.bot` folder itself and anything in or holding `worktrees/` (the workers' source
// checkouts, where the glob would bring in node_modules and build output), a file path (ripgrep searches a named file
// even when it is ignored), a path that does not resolve, and a call that names its own `glob` (it overrides the
// ignore rules already) or `type` (adding "*" would undo the type filter; a type alone still finds nothing in an
// ignored folder).
import { existsSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export const BOT_FILES_GREP_HOOK = "botling-bot-files-grep";
/** The hook's matcher (head.ts registers it with this). */
export const BOT_FILES_GREP_MATCHER = "^Grep$";
const BOT_FOLDER = ".bot";
const WORKTREES = "worktrees";

const own = (object: unknown, key: string): unknown =>
  object && typeof object === "object" && Object.hasOwn(object, key) ? (object as Record<string, unknown>)[key] : undefined;
const given = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";

/** Whether `path` (real, absolute) is a folder inside a `.bot` folder, not the `.bot` folder itself and not in or holding worktrees. */
function inBotFiles(path: string): boolean {
  const parts = path.split(sep);
  const at = parts.lastIndexOf(BOT_FOLDER);
  if (at < 0) return false;
  const rest = parts.slice(at + 1).filter(Boolean);
  if (!rest.length || rest.includes(WORKTREES)) return false;
  try {
    return statSync(path).isDirectory() && !existsSync(join(path, WORKTREES));
  } catch { return false; }
}

/** The hook's answer: the same Grep with `glob: "*"` when it searches a folder of a bot's own files with no glob or type, else `{}`. */
export function botFilesGrepDecision(input: unknown, cwd: string): Record<string, unknown> {
  if (own(input, "hook_event_name") !== "PreToolUse" || own(input, "tool_name") !== "Grep") return {};
  const call = own(input, "tool_input");
  if (!call || typeof call !== "object" || Array.isArray(call)) return {};
  if (given(own(call, "glob")) || given(own(call, "type"))) return {};
  const asked = own(call, "path");
  // No path: Grep searches the session's working folder.
  const path = given(asked) ? (asked as string).trim() : cwd;
  let target: string;
  try { target = realpathSync.native(resolve(cwd, path)); } catch { return {}; }
  if (!inBotFiles(target)) return {};
  return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...(call as Record<string, unknown>), glob: "*" } } };
}
