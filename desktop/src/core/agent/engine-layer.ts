// M4a: the engine layer of Claude's heads and workers (prompt architecture; .bot/artifacts/prompt-architecture/engine-skills.md).
//
// Today a Claude head or worker loads everything the user has set up for Claude Code themselves: ~/.claude skills, the
// account's own skills, plugins, MCP servers, hooks, agents, and the engine's own tools it never uses in Botling. That is
// about a third of the first call's tokens and none of it is Botling's to promise (a skill the user has today may be gone
// tomorrow, and the prompt cannot name it). With the layer on, the session gets:
//   `--setting-sources project,local`   the project's own settings files and skills stay; the user's layer (settings,
//                                      skills, plugins, hooks, agents) is not read
//   `--strict-mcp-config`               only the MCP servers named by `--mcp-config`: Botling's own (`botling`, an sdk
//                                      server) and the ones Claude plugins of enabled Botling plugins declare
//   `--disallowedTools <14>`            the engine's tools Botling's bots never use
//   `--plugin-dir …` (as before)        the one common, app-managed skill set: the enabled plugins' skills (a worker mounts
//                                      fewer of the skill-only ones: `workerPluginDirs`)
// What the user's file said and Botling still wants goes into `--settings` (`userSettings`, read below).
//
// A trial first, like `inlineBlockGuidance`: settings.json `promptLayout.v2` names the folders that get it (the same list
// that picks the v2 prompt layout, so one live trial on eeg and botling covers both). M8 makes it the default by changing
// `ENGINE_LAYER_DEFAULT` to true (one line); `"off"` then stays the way back for one folder or all.
//   absent          ENGINE_LAYER_DEFAULT
//   "all"           every bot
//   "off"           no bot
//   ["/path", …]    the bots whose project folder is one of these paths
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { realFolder } from "../real-folder";

/** What a bot not named in `promptLayout.v2` gets: M8 flips this. */
export const ENGINE_LAYER_DEFAULT = true;

/** Whether the bot in `folder` gets the engine layer (see the header). A malformed value is the default. */
export function engineLayerFor(raw: Record<string, unknown> | undefined, folder: string | null | undefined, fallback = ENGINE_LAYER_DEFAULT): boolean {
  const layout = raw?.promptLayout;
  const value = layout && typeof layout === "object" && !Array.isArray(layout) && Object.hasOwn(layout, "v2") ? (layout as Record<string, unknown>).v2 : undefined;
  if (value === "all") return true;
  if (value === "off") return false;
  if (Array.isArray(value)) {
    if (!folder) return false;
    const here = realFolder(folder);
    return value.some((entry) => typeof entry === "string" && entry.trim() !== "" && realFolder(entry.trim()) === here);
  }
  return fallback;
}

/**
 * The engine's own tools a Botling bot never uses (engine-skills.md §4.1 h2: −5.4k tokens): scheduling is the app's routines,
 * notifications and worktrees are the app's and git's, and the rest are cloud, notebook and design-sync features the engine adds
 * to every session, and Artifact publishes to claude.ai (a page here is always a local HTML file). TaskStop stays on (2026-11-20,
 * the user: a head may stop a background task of its own).
 */
export const ENGINE_OFF_TOOLS = [
  "Workflow", "ScheduleWakeup", "ReportFindings", "ListAgents", "CronCreate", "CronDelete", "CronList", "EnterWorktree", "ExitWorktree",
  "RemoteTrigger", "PushNotification", "DesignSync", "NotebookEdit", "Artifact",
] as const;
/**
 * Off where `rg` does the same (head.ts `searchesWithRg`, with the layer or without): searches go through it there (user
 * decision 2026-12-28), and two more schemas would say the same thing. A session without Bash, or one that would be asked
 * about an `rg` where Grep ran unasked, keeps them.
 */
export const BASH_SEARCH_TOOLS = ["Grep", "Glob"] as const;
/**
 * Off too wherever the app runs the subagents (head.ts `agentGuard`: every app-managed head and worker): SendMessage talks to native
 * subagents, which are off. In the hidden `claudeWorkers: "native"` mode (no guard) it stays.
 */
export const APP_WORKERS_OFF_TOOLS = ["SendMessage"] as const;

/**
 * Claude Code's built-in skills with no use inside Botling, hidden through `--settings` `skillOverrides` (their listing
 * costs ~1.2k tokens): terminal keys and interface mods, the engine's own scheduling and loops (the app's routines),
 * its Workflow tool (off), its cloud review set-up, the one that writes permission files (a bot never does), and the
 * Artifact tool's three (off).
 * `workflow-authoring` is safe to hide only while Workflow is off: with the tool on, claude 2.1.358 writes the whole
 * reference into its description instead.
 */
export const ENGINE_OFF_SKILLS = [
  "keybindings-help", "plugin-authoring", "schedule", "loop", "workflow-authoring", "eval-builder", "claude-approvals", "fewer-permission-prompts",
  "artifact-design", "artifact-diagramming", "artifact-capabilities",
] as const;
/**
 * A head's built-ins that double something of Botling's own (the chart skill; reviews go to workers): out of the model's
 * list, still run by the user's `/name` ("user-invocable-only").
 */
export const HEAD_USER_ONLY_SKILLS = ["dataviz", "code-review", "simplify", "security-review"] as const;
/** Further built-ins an app worker is not listed (charts, the browser, flowcharts and the project's own skills are what it uses). */
export const WORKER_OFF_SKILLS = [...HEAD_USER_ONLY_SKILLS, "update-config", "run", "init"] as const;
/** Listed to a worker by name alone, without the long description: the model ids and API facts it may still need. */
export const WORKER_NAME_ONLY_SKILLS = ["claude-api"] as const;

export type SkillOverride = "off" | "name-only" | "user-invocable-only";

/** `skillOverrides` for a session in `cwd`. A project's own skill or command of the same name (there or above) is left alone. */
export function engineSkillOverrides(cwd: string, worker = false): Record<string, SkillOverride> {
  const own = (name: string): boolean => {
    for (let dir = cwd; ; dir = dirname(dir)) {
      if (existsSync(join(dir, ".claude", "skills", name)) || existsSync(join(dir, ".claude", "commands", `${name}.md`))) return true;
      if (dirname(dir) === dir) return false;
    }
  };
  const all: [string, SkillOverride][] = [
    ...ENGINE_OFF_SKILLS.map((name): [string, SkillOverride] => [name, "off"]),
    ...(worker ? WORKER_OFF_SKILLS.map((name): [string, SkillOverride] => [name, "off"]) : HEAD_USER_ONLY_SKILLS.map((name): [string, SkillOverride] => [name, "user-invocable-only"])),
    ...(worker ? WORKER_NAME_ONLY_SKILLS.map((name): [string, SkillOverride] => [name, "name-only"]) : []),
  ];
  return Object.fromEntries(all.filter(([name]) => !own(name)));
}

const readText = (file: string): string | null => { try { return readFileSync(file, "utf8"); } catch { return null; } };

/** The Claude plugin folders of skills a worker uses: the chart skill, the app's common set, the bot's special skills and Maintainer's procedures. */
const WORKER_SKILL_PLUGINS: ReadonlySet<string> = new Set(["botling-bundled", "botling-common", "botling-special", "botling-maintainer"]);
/** Keys of a Claude plugin's manifest that declare a part with no folder of its own (inline hooks or servers, other paths). */
const MANIFEST_PARTS = ["agents", "commands", "hooks", "mcpServers", "lspServers"] as const;

/**
 * The `--plugin-dir` folders of an app worker. `skillOverrides` does not reach a plugin's skills (claude 2.1.358), so a
 * folder that holds nothing but skills, of a plugin outside `WORKER_SKILL_PLUGINS`, is not mounted: reply cards, app tags,
 * the Note's format, tickets and the other plugins' skills are the coordinator's. A folder with anything more (agents,
 * hooks, MCP servers, commands, in files or in its manifest), or one that cannot be read, is mounted as before.
 */
export function workerPluginDirs(dirs: readonly string[], read: (file: string) => string | null = readText): string[] {
  return dirs.filter((dir) => {
    try {
      const holds = readdirSync(dir).filter((entry) => entry !== ".claude-plugin" && entry !== ".DS_Store");
      if (holds.length !== 1 || holds[0] !== "skills") return true;
      // A plugin's manifest, not app state: an unreadable one leaves the folder mounted.
      const manifest = JSON.parse(read(join(dir, ".claude-plugin", "plugin.json")) ?? "");
      return WORKER_SKILL_PLUGINS.has(manifest?.name) || MANIFEST_PARTS.some((key) => Object.hasOwn(manifest, key));
    } catch { return true; }
  });
}

/** Settings keys that decide how the engine signs in or reaches its API (Claude Code's settings schema): carried as they are when they are text. */
const AUTH_STRING_KEYS = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh", "otelHeadersHelper", "forceLoginMethod", "forceLoginOrgUUID"] as const;

/**
 * What of the user's own ~/.claude/settings.json is still wanted when its layer is not read, as `--settings` content:
 *   autoCompactWindow, alwaysThinkingEnabled   how the engine runs (Settings › Models shows the first)
 *   model, effortLevel                         only used when the app names none (`--model`/`--effort` win)
 *   permissions.allow / deny / ask             the user's own rules; the deny list above all stays a deny list
 *   AUTH_STRING_KEYS, env                      how the engine signs in and reaches its API (2026-11-20, the user): `env` (proxy,
 *                                              Bedrock/Vertex switches, tokens), the credential helpers, the forced login method
 * Not carried: hooks, skills, plugins, MCP servers, agents, language (the prompt's reply rule), `autoMode` (its classifier text
 * is about the user's own projects; Botling passes its own risk policy). Empty when the file is missing.
 */
export function engineLayerCarry(home: string = homedir(), configDir: string = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude")): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8")); } catch { return {}; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const file = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof file.autoCompactWindow === "number" && Number.isSafeInteger(file.autoCompactWindow) && file.autoCompactWindow > 0) out.autoCompactWindow = file.autoCompactWindow;
  if (typeof file.alwaysThinkingEnabled === "boolean") out.alwaysThinkingEnabled = file.alwaysThinkingEnabled;
  if (typeof file.model === "string" && file.model.trim()) out.model = file.model.trim();
  if (typeof file.effortLevel === "string" && file.effortLevel.trim()) out.effortLevel = file.effortLevel.trim();
  for (const key of AUTH_STRING_KEYS) { const text = file[key]; if (typeof text === "string" && text.trim()) out[key] = text; }
  // `env`: the string values only (a value that is not text would be dropped by the engine anyway).
  if (file.env && typeof file.env === "object" && !Array.isArray(file.env)) {
    const env = Object.fromEntries(Object.entries(file.env as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    if (Object.keys(env).length) out.env = env;
  }
  const permissions = file.permissions;
  if (permissions && typeof permissions === "object" && !Array.isArray(permissions)) {
    const carried: Record<string, string[]> = {};
    for (const key of ["allow", "deny", "ask"] as const) {
      const rules = (permissions as Record<string, unknown>)[key];
      if (Array.isArray(rules)) { const list = rules.filter((rule): rule is string => typeof rule === "string" && rule.trim() !== ""); if (list.length) carried[key] = list; }
    }
    if (Object.keys(carried).length) out.permissions = carried;
  }
  return out;
}

/**
 * The servers the enabled plugins' Claude parts declare in `.mcp.json`, in `--mcp-config` form and under the names Claude gives
 * them itself (`plugin_<name>_<server>`, so `mcp__plugin_<name>_<server>__tool` and the allowed-tool names the wiring already
 * lists stay true). `--strict-mcp-config` drops plugin servers too (checked 2026-11-20, claude 2.1.328: `plugin:<name>:<server>`
 * is gone from the init list), so they are handed over this way. `${CLAUDE_PLUGIN_ROOT}` is filled in (the plugin's folder).
 * A server that is not an object is left out. The name is the plugin.json's, else the Botling plugin's (as `registry.claudeParts` names the tools).
 */
export function pluginMcpServers(parts: readonly { plugin: string; dir: string }[], read: (file: string) => string | null = readText): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const part of parts) {
    const text = read(join(part.dir, ".mcp.json"));
    if (text === null) continue;
    let name = "";
    try { const declared = JSON.parse(read(join(part.dir, ".claude-plugin", "plugin.json")) ?? "{}")?.name; name = typeof declared === "string" ? declared : ""; } catch { /* the folder's name below */ }
    let servers: Record<string, unknown> | null = null;
    try { const parsed = JSON.parse(text); servers = parsed?.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers) ? parsed.mcpServers : parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null; } catch { /* unreadable: none */ }
    if (!servers) continue;
    for (const [server, def] of Object.entries(servers)) {
      if (!def || typeof def !== "object" || Array.isArray(def)) continue;
      const filled = JSON.parse(JSON.stringify(def).split("${CLAUDE_PLUGIN_ROOT}").join(JSON.stringify(part.dir).slice(1, -1)));
      out[`plugin_${name || part.plugin}_${server}`.replace(/[^A-Za-z0-9_-]/g, "_")] = filled;
    }
  }
  return out;
}

/** The carried settings split for a launch: `env` goes into the process's own environment (never an argument: `ps` shows arguments), the rest into `--settings`. */
export function splitCarry(carry: Record<string, unknown>): { env: Record<string, string>; settings: Record<string, unknown> } {
  const { env, ...settings } = carry;
  return { env: env && typeof env === "object" ? { ...(env as Record<string, string>) } : {}, settings };
}
