// A head that coordinates app-managed workers does not do the work itself (the user's decision, 2026-12-17: "拿掉 Bash、Read、
// Grep、Glob，只能派工"). Its tools say so, not its prompt: no shell (Bash, Monitor), no Glob or LSP, and Read, Grep, Write and Edit
// only on its own files: `<project>/.bot/` (memory, archive, attachments, artifacts, the logs workers leave there), or the main
// bot's own folder. The `.bot/worktrees/` checkouts are source, not the bot's files. The main bot also reads each project's .bot
// (their memory, not their worktrees) and writes their inbox.md (how it hands project work on). Read also opens the enabled
// plugins' skill folders, by their real paths (a skill folder made for Claude links to the plugin's own), so a skill it loaded can
// open its reference files. A project bot runs one command: the research tickets' CLI on its own project (the user's decision,
// 2026-12-17: "只放行工單指令"), matched word for word, so nothing can be chained to it or put in its place.
// Finder attachments outside its own files stay closed (the user, 2026-12-17: "不讀：交給 worker 讀完再回報"); the prompt says to
// hand them to a worker.
//
// Where each engine holds it (capabilities.ts `coordinatorReadsScoped`):
//   Claude       `--disallowedTools` (COORDINATOR_OFF_TOOLS; Bash stays for the ticket CLI) and a PreToolUse hook (head.ts
//                COORDINATOR_SCOPE_HOOK, the decision below)
//   Codex        no shell since its first head (e019da780, `features.shell_tool: false`, no environments), so no ticket CLI
//                either; `app_read` reads only `codexReadScope`
//   Antigravity  no shell, write or search tools already; ACP 1.5 keeps native read_file to open preview images and MCP schemas. agy reads a file in
//                its workspace without asking, so a PreToolUse hook (agy-worker-policy.ts) makes every read_file ask; the
//                permission it sends carries the path, answered by `agyReadAllowed` (agy-acp-protocol.ts). Checked on agy 1.5.32.
// Not for Maintainer (its own folders are the plugin library), a bot whose delegation is "onRequest" (it does the work itself, by
// the user's choice), a head with native subagents, or any worker.
import { existsSync, realpathSync } from "node:fs";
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
  /** Folders Read alone opens (the enabled plugins' parts and the real skill folders they link to: a loaded skill's files). */
  skills?: readonly string[];
  /** The one command it runs: `node "<cli>" --project "<project>" …`, the research tickets' CLI (real path) on its own project. */
  ticket?: { cli: string; project: string } | null;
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
  const skills = skillFolders(config.pluginDirs ?? []);
  // Tickets are a project bot's (botling.tickets wakes only role "manager").
  const cli = profile.role === "manager" ? ticketCli(skills) : null;
  return { own: ownFiles(profile), reads: others, writes: others.map((dir) => join(dir, "inbox.md")), skills,
    ...(cli ? { ticket: { cli, project: profile.folder } } : {}) };
}

/**
 * An Antigravity head's scope (null: not a coordinating bot): its own files, the folders `addDirs` adds (a worktree session's
 * project .bot), and in its ACP profile `home` its skills (`config/skills`, copied there as real files) and its conversations'
 * files (`antigravity-acp/brain`: agy offloads a tool's image there, `brain/<conversation>/.system_generated/steps/<n>/media_0.png`,
 * which is how it sees its cards' previews), and agy's own copy of each MCP tool's input schema (`antigravity-acp/mcp/<server>/<tool>.json`:
 * agy's prompt lists the tools' names only and sends it there to read one before calling it; feedback 5A8193BF). Not the rest of
 * the profile (its sign-in and settings are there).
 */
export function agyCoordinatorScope(profile: Pick<BotProfile, "id" | "role" | "folder"> & { delegation?: string | null },
  config: { addDirs?: readonly string[] }, home: string): CoordinatorScope | null {
  if (!coordinates(profile)) return null;
  return { own: ownFiles(profile), reads: [...(config.addDirs ?? [])], skills: [join(home, "config", "skills"), join(home, "antigravity-acp", "brain"), join(home, "antigravity-acp", "mcp")] };
}

/**
 * Whether an Antigravity head may open `path` with read_file (`agyCoordinatorScope`). Only an absolute path: agy sends one, and a
 * relative one (or "~") would be taken as inside the head's own folder. Anything that is not such a path is refused.
 */
export function agyReadAllowed(path: unknown, scope: CoordinatorScope, cwd: string): boolean {
  if (typeof path !== "string" || !isAbsolute(path)) return false;
  return inOwn(path, scope, cwd) || inAny(path, scope.reads ?? [], cwd, true) || inAny(path, scope.skills ?? [], cwd);
}

/** Each `--plugin-dir` folder and the real folder of its `skills` (engine-skills.ts `claudeSkillFolders` makes that a link). */
export function skillFolders(dirs: readonly string[]): string[] {
  return [...new Set(dirs.flatMap((dir) => [real(resolve(dir)), real(resolve(dir, "skills"))]))];
}

/** The research tickets' CLI beside a loaded `research-tickets` skill (botling.tickets: `skills/…`, `bin/ticket.mjs`), or null. */
function ticketCli(skills: readonly string[]): string | null {
  for (const root of skills) {
    if (basename(root) !== "skills" || !existsSync(join(root, "research-tickets", "SKILL.md"))) continue;
    const cli = join(dirname(root), "bin", "ticket.mjs");
    if (existsSync(cli)) return real(cli);
  }
  return null;
}

/**
 * The words of a plain command line, or null when it has anything a shell acts on: words are letters, digits and `_./,:=@%+-`,
 * "double quotes" without `"`, `\`, `$` or a backtick, and 'single quotes'; spaces or tabs between words, nothing else
 * (no `;`, `&`, `|`, `<`, `>`, `$( )`, backticks, globs, `~`, `#` or a new line).
 */
export function plainWords(command: string): string[] | null {
  const WORD = /^(?:[A-Za-z0-9_./,:=@%+-]+|"[^"\\$`\r\n]*"|'[^'\r\n]*')+/;
  const words: string[] = [];
  let rest = command.replace(/^[ \t]+|[ \t]+$/g, "");
  while (rest) {
    const word = WORD.exec(rest)?.[0];
    if (!word) return null;
    rest = rest.slice(word.length);
    if (rest && !/^[ \t]/.test(rest)) return null;
    rest = rest.replace(/^[ \t]+/, "");
    words.push(word.replace(/"([^"]*)"|'([^']*)'/g, "$1$2"));
  }
  return words;
}

/** Whether `command` is the ticket CLI on its own project and nothing else: `node <cli> --project <project> <command> …`. */
export function ticketCommand(command: unknown, ticket: { cli: string; project: string }, cwd: string): boolean {
  const words = typeof command === "string" ? plainWords(command) : null;
  if (!words || words.length < 5) return false;
  const [node, cli, flag, project] = words as [string, string, string, string];
  return node === "node" && flag === "--project" && real(resolve(cwd, cli)) === ticket.cli && real(resolve(cwd, project)) === real(resolve(ticket.project));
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

export const COORDINATOR_DENIED = (own: string, ticket?: { cli: string; project: string } | null) =>
  `You coordinate: you have no shell, and read and write only your own files (${own}, not its worktrees). ` +
  "Your chat archive needs no worker: Grep and Read its month files (YYYY-MM.md) in its archive folder there. " +
  "Hand anything else to a worker with app_handoff; read its report and the evidence files it leaves under your own files."
  + (ticket ? ` The one command you can run is a research ticket's, alone: node ${JSON.stringify(ticket.cli)} --project ${JSON.stringify(ticket.project)} <command> ….` : "");

/** The engine tools a coordinating Claude head is started without: all of COORDINATOR_OFF_TOOLS but Bash when it runs the ticket CLI. */
export function coordinatorOffTools(scope: CoordinatorScope): string[] {
  return COORDINATOR_OFF_TOOLS.filter((tool) => tool !== "Bash" || !scope.ticket);
}

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** The hook's answer for a coordinating head: deny what is outside its scope; {} lets the call go on. */
export function coordinatorScopeDecision(input: any, scope: CoordinatorScope, cwd: string): Record<string, unknown> {
  if (input?.hook_event_name !== "PreToolUse") return {};
  const tool = String(input.tool_name ?? "");
  const args = input.tool_input && typeof input.tool_input === "object" && !Array.isArray(input.tool_input) ? input.tool_input as Record<string, unknown> : {};
  const deny = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: COORDINATOR_DENIED(scope.own, scope.ticket) } };
  // The ticket CLI runs without asking (Bash is not in its --allowedTools), as it did when heads had Bash.
  if (tool === "Bash" && scope.ticket && ticketCommand(args.command, scope.ticket, cwd)) {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "The research tickets' CLI." } };
  }
  if ((COORDINATOR_OFF_TOOLS as readonly string[]).includes(tool)) return deny;
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  if (tool === "Read") {
    const path = text(args.file_path);
    return path && (inOwn(path, scope, cwd) || inAny(path, scope.reads ?? [], cwd, true) || inAny(path, scope.skills ?? [], cwd)) ? {} : deny;
  }
  if (tool === "Grep") {
    // No path: Grep searches its working folder. A folder that holds worktrees would search them too.
    const path = text(args.path) ?? cwd;
    return (inOwn(path, scope, cwd) || inAny(path, scope.reads ?? [], cwd, true)) && !holdsWorktrees(path, [scope.own, ...(scope.reads ?? [])], cwd) ? {} : deny;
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

/** Whether `path` is inside one of `roots` (with `bot`: a bot's .bot, so not in its worktrees). */
function inAny(path: string, roots: readonly string[], cwd: string, bot = false): boolean {
  const target = real(resolve(cwd, path));
  return roots.some((root) => {
    const rel = under(target, real(resolve(root)));
    return rel !== null && (!bot || withinOwn(rel, null));
  });
}

/** Whether `path` is or holds one of `roots`' worktrees folders (Grep there would search the workers' checkouts). */
function holdsWorktrees(path: string, roots: readonly string[], cwd: string): boolean {
  const target = real(resolve(cwd, path));
  return roots.some((root) => {
    const worktrees = join(real(resolve(root)), WORKTREES);
    return existsSync(worktrees) && under(worktrees, target) !== null;
  });
}

/** `path` relative to `root` when it is `root` or inside it, else null. */
function under(path: string, root: string): string | null {
  const rel = relative(root, path);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel;
}

/** The real path of `path`, or of its nearest existing parent with the rest appended (a file not written yet). */
function real(path: string): string {
  try { return realpathSync.native(path); } catch { // not there yet: resolve the parent
    const up = dirname(path);
    return up === path ? path : join(real(up), basename(path));
  }
}
