// A head that coordinates app-managed workers does not do the work itself (the user's decision, 2026-12-17: "拿掉 Bash、Read、
// Grep、Glob，只能派工"). Its tools say so, not its prompt: no shell (Bash, Monitor), no Glob or LSP, and Read, Grep, Write and Edit
// only on its own files: `<project>/.bot/` (memory, archive, attachments, artifacts, the logs workers leave there), or the main
// bot's own folder. The `.bot/worktrees/` checkouts are source, not the bot's files. The main bot also reads each project's .bot
// (their memory) and writes their inbox.md (how it hands project work on). Read also opens the enabled plugins' folders, so a
// skill it loaded can open its reference files.
//
// Where each engine holds it (capabilities.ts `coordinatorReadsScoped`):
//   Claude       `--disallowedTools` (COORDINATOR_OFF_TOOLS) and a PreToolUse hook (head.ts COORDINATOR_SCOPE_HOOK, the decision below)
//   Codex        no shell already (`features.shell_tool: false`, no environments); `app_read` reads only `codexReadScope`
//   Antigravity  no shell, write or search tools already; ACP 1.5 keeps native read_file to open preview images, and its hooks match
//                tool names only, so that read is not limited to .bot
// Not for Maintainer (its own folders are the plugin library), a bot whose delegation is "onRequest" (it does the work itself, by
// the user's choice), a head with native subagents, or any worker.
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BotProfile } from "../store/workspace";
import { MAINTAINER_ID } from "../store/records";

/** What a coordinating head may touch (see the header). Paths are absolute. */
export interface CoordinatorScope {
  /** Its own files: `<folder>/.bot`, or the main bot's folder. Read, Grep, Write and Edit work here (not in its `worktrees/`). */
  own: string;
  /** More folders it may Read and Grep (the main bot: each project's .bot). */
  reads?: readonly string[];
  /** Single files outside `own` it may Write and Edit (the main bot: each project's .bot/inbox.md). */
  writes?: readonly string[];
  /** Folders Read alone opens (the enabled plugins' parts, for a loaded skill's reference files). */
  skills?: readonly string[];
}

/** The engine tools a coordinating Claude head does not get at all: the shell, its background watch, and code search. */
export const COORDINATOR_OFF_TOOLS = ["Bash", "Monitor", "Glob", "LSP"] as const;
/** The tools the PreToolUse hook answers for (head.ts registers it with this matcher). */
export const COORDINATOR_SCOPE_MATCHER = "^(Bash|Monitor|Glob|LSP|Read|Grep|Write|Edit|MultiEdit|NotebookEdit)$";
/** Under `own`: the app's git worktrees (source checkouts), which are the workers'. */
const WORKTREES = "worktrees";

/** Whether this bot's head only coordinates: every bot but Maintainer and a bot that does the work itself (`delegation: "onRequest"`). */
export function coordinates(profile: Pick<BotProfile, "id" | "role"> & { delegation?: string | null }): boolean {
  return profile.id !== MAINTAINER_ID && (profile.role === "main" || profile.delegation !== "onRequest");
}

/** Its own files' folder: the main bot's own folder, any other bot's `<folder>/.bot`. */
export function ownFiles(profile: Pick<BotProfile, "role" | "folder">): string {
  return profile.role === "main" ? profile.folder : join(profile.folder, ".bot");
}

/**
 * A Claude head's scope, for a head whose workers the app runs (the caller decides that). Null: not a coordinating bot.
 * `addDirs` are the main bot's projects' .bot folders; a project's are its own .bot (a worktree session), already `own`.
 */
export function claudeCoordinatorScope(profile: Pick<BotProfile, "id" | "role" | "folder"> & { delegation?: string | null },
  config: { addDirs?: readonly string[]; pluginDirs?: readonly string[] }): CoordinatorScope | null {
  if (!coordinates(profile)) return null;
  const main = profile.role === "main";
  const others = main ? [...(config.addDirs ?? [])] : [];
  return { own: ownFiles(profile), reads: others, writes: others.map((dir) => join(dir, "inbox.md")), skills: [...(config.pluginDirs ?? [])] };
}

/** Where a coordinating Codex head's `app_read` reads: relative paths from `base`, and only inside `within` (null: all of `base`). */
export interface CodexReadScope { base: string; within: string | null }

/** The Codex coordinator's `app_read` scope (null: its working folder, as before: Maintainer, which keeps its plugin library). */
export function codexReadScope(profile: Pick<BotProfile, "id" | "role" | "folder"> & { delegation?: string | null }): CodexReadScope | null {
  if (profile.id === MAINTAINER_ID) return null;
  return profile.role === "main" ? { base: profile.folder, within: null } : { base: profile.folder, within: ".bot" };
}

/** Whether `rel` (relative to the base, already inside it) is inside `within` and not in its worktrees. */
export function withinOwn(rel: string, within: string | null): boolean {
  const parts = rel.split(sep).filter((part) => part && part !== ".");
  const lead = within === null ? [] : within.split("/").filter(Boolean);
  if (lead.some((part, at) => parts[at] !== part)) return false;
  return parts[lead.length] !== WORKTREES;
}

export const COORDINATOR_DENIED = (own: string) =>
  `You coordinate: you have no shell, and read and write only your own files (${own}). Hand this to a worker with app_handoff; read its report and the evidence files it leaves under your own files.`;

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** The hook's answer for a coordinating head: deny what is outside its scope; {} lets the call go on. */
export function coordinatorScopeDecision(input: any, scope: CoordinatorScope, cwd: string): Record<string, unknown> {
  if (input?.hook_event_name !== "PreToolUse") return {};
  const tool = String(input.tool_name ?? "");
  const args = input.tool_input && typeof input.tool_input === "object" && !Array.isArray(input.tool_input) ? input.tool_input as Record<string, unknown> : {};
  const deny = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: COORDINATOR_DENIED(scope.own) } };
  if ((COORDINATOR_OFF_TOOLS as readonly string[]).includes(tool)) return deny;
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  if (tool === "Read") {
    const path = text(args.file_path);
    return path && (inOwn(path, scope, cwd) || inAny(path, [...(scope.reads ?? []), ...(scope.skills ?? [])], cwd)) ? {} : deny;
  }
  if (tool === "Grep") {
    // No path: Grep searches its working folder.
    const path = text(args.path) ?? cwd;
    return inOwn(path, scope, cwd) || inAny(path, scope.reads ?? [], cwd) ? {} : deny;
  }
  if (WRITE_TOOLS.has(tool)) {
    const path = text(args.file_path) ?? text(args.notebook_path);
    return path && (inOwn(path, scope, cwd) || (scope.writes ?? []).some((file) => real(resolve(file)) === real(resolve(cwd, path)))) ? {} : deny;
  }
  return {};
}

function inOwn(path: string, scope: CoordinatorScope, cwd: string): boolean {
  const rel = under(real(resolve(cwd, path)), real(resolve(scope.own)));
  return rel !== null && withinOwn(rel, null);
}

function inAny(path: string, roots: readonly string[], cwd: string): boolean {
  const target = real(resolve(cwd, path));
  return roots.some((root) => under(target, real(resolve(root))) !== null);
}

/** `path` relative to `root` when it is `root` or inside it, else null. */
function under(path: string, root: string): string | null {
  const rel = relative(root, path);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel;
}

/** The real path of `path`, or of its nearest existing parent with the rest appended (a file not written yet). */
function real(path: string): string {
  try { return realpathSync.native(path); } catch { /* not there yet */ }
  const up = dirname(path);
  return up === path ? path : join(real(up), basename(path));
}
