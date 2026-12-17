import { TabReference } from "../../contract/tabs";
// Where everything sits under the data folder: the same layout as the Swift app's
// `Workspace.Layout`, so a 1.x folder can be read as it is and 2.0's own folder stays readable by
// the same code.
//
//   <root>/main/                 the main bot: its chat files, and its working folder (memory.md)
//   <root>/projects.json         the projects and bots (Workspace.Project rows)
//   <root>/projects/<ID>/        each project's or bot's chat files (BotStore)
//   <root>/bots/<ID>/            a bot of its own: its working folder (.bot/memory.md, …)
//   <root>/settings.json         app settings (AppSettings)
//   <root>/import.json           2.0 only: what the first-launch import brought over
import { mkdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readJSON } from "./bot-store";
import { MAIN_BOT_ID, MAINTAINER_ID, isProjectRecord, type ProjectRecord } from "./records";

export const Layout = {
  mainBot: (root: string) => join(root, "main"),
  bot: (root: string, id: string) => join(root, "projects", id),
  projectsFile: (root: string) => join(root, "projects.json"),
  standalone: (root: string, id: string) => join(root, "bots", id),
  settings: (root: string) => join(root, "settings.json"),
  importRecord: (root: string) => join(root, "import.json"),
};

/**
 * The tools every bot uses without asking (`BotProfile.toolbox`). Artifact publishes results to claude.ai
 * (`ResultPublishing.tool`); it is left out when results stay local (core/main.ts `headConfig`).
 */
export const TOOLBOX = ["Read", "Write", "Edit", "Glob", "Grep", "WebSearch", "WebFetch", "Agent", "Task", "SendMessage", "Artifact"];

/** Who a bot is and where it works (`BotProfile`). */
export interface BotProfile {
  id: string;
  name: string;
  role: "main" | "manager" | "bot";
  avatar: string;
  /** Its working folder: where its agent runs. */
  folder: string;
  /** memory.md, relative to `folder`. */
  memoryPath: string;
  /** Where its chat files are. */
  storeDir: string;
  /** Tools it uses without asking; anything else it asks for (an approval). */
  tools: string[];
  /** What it is for, for a bot of its own. */
  job: string | null;
  /** Why it cannot run (its folder is gone), or null. A project's is checked again on each read (`projectProfile`). */
  problem: string | null;
  /** More of its system prompt, for a manager with a special job (Maintainer). */
  instructions?: string | null;
  /** The plugin that made this bot of its own (`Project.plugin`), if one did. */
  plugin?: string | null;
  /** A sub bot's project bot: it shares that bot's folder and is not in the left column. */
  parent?: string | null;
  /** A sub bot: when it was made (ms since 1970), and the id of the subagent it took over (its folder under .bot/subagents/). */
  createdAt?: number;
  handoff?: string;
  /** Tools it does not get at all, not even by asking (1.x's `BotProfile.disallowedTools`). */
  disallowedTools?: string[];
  /**
   * "onRequest": a bot a plugin made (`bots.create`) to do its work itself; its prompt says to start subagents or workers only
   * when the user explicitly asks, instead of handing real work to them by default. Absent: the default, as every other bot.
   */
  delegation?: "onRequest";
  /** A file of instructions the plugin that made it keeps (`bots.create`'s `instructions`): the bot is told to read it. */
  instructionsFile?: string;
  /** A sub bot made by /discuss (`discussion.ts`): a throw-away room. The project bot's lists, notes and tidy leave it out; closing it asks whether to delete its files. */
  ephemeral?: boolean;
  tab?: TabReference;
}

export function mainProfile(root: string, id = MAIN_BOT_ID): BotProfile {
  const home = Layout.mainBot(root);
  // The main bot asks before each command: its folder is no project to build or test in.
  return { id, name: "Main bot", role: "main", avatar: "circle", folder: home, memoryPath: "memory.md", storeDir: home, tools: TOOLBOX, job: null, problem: null };
}

function isFolder(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

export function projectProfile(root: string, project: ProjectRecord): BotProfile {
  let folder: string;
  let notAPath: string | null = null;
  try {
    folder = resolve(project.folder.startsWith("file:") ? fileURLToPath(project.folder) : project.folder);
  } catch {
    folder = project.folder;
    notAPath = `Its folder (${project.folder}) is not a path on this computer.`;
  }
  const job = typeof project.job === "string" ? project.job : null;
  const tab = TabReference.safeParse(project.tab).data;
  const parent = typeof project.parent === "string" && project.parent ? project.parent : null;
  // A `workflow` key left by the removed Workflow mode (before 2026-12-16) is not read: the row loads as a plain sub bot and the key stays on disk.
  return {
    id: project.id,
    name: project.name,
    role: job === null ? "manager" : "bot",
    avatar: project.avatar,
    folder,
    // A sub bot has its own notes under the shared folder's .bot/sub-bots/, so it never overwrites its project bot's.
    memoryPath: parent ? `.bot/sub-bots/${project.id}/memory.md` : ".bot/memory.md",
    storeDir: Layout.bot(root, project.id),
    // A manager runs commands in its project freely, and so does a sub bot (it works in the same folder); a bot of its own asks before each command.
    tools: job === null || parent ? [...TOOLBOX, "Bash"] : TOOLBOX,
    job,
    // Looked at on every read, not once at load: a folder on an external disk comes back (or goes) while the app runs.
    get problem() { return notAPath ?? (isFolder(folder) ? null : `Its folder ${folder} is not there.`); },
    ...(typeof project.plugin === "string" ? { plugin: project.plugin } : {}),
    ...(parent ? { parent } : {}),
    ...(tab && parent === tab.owner ? { tab } : {}),
    ...(parent && typeof project.createdAt === "number" ? { createdAt: project.createdAt } : {}),
    ...(parent && typeof project.handoff === "string" ? { handoff: project.handoff } : {}),
    ...(project.delegation === "onRequest" ? { delegation: "onRequest" as const } : {}),
    ...(typeof project.instructionsFile === "string" && project.instructionsFile ? { instructionsFile: project.instructionsFile } : {}),
    ...(parent && project.ephemeral === true ? { ephemeral: true } : {}),
  };
}

/** projects.json's rows (Maintainer is never in it; a broken file reads as none, as in 1.x). */
export function loadProjects(root: string, maintainerId = MAINTAINER_ID): { projects: ProjectRecord[]; problem: string | null } {
  try {
    const value = readJSON(Layout.projectsFile(root));
    if (value === undefined) return { projects: [], problem: null };
    if (!Array.isArray(value)) return { projects: [], problem: "projects.json is not a list" };
    return { projects: value.filter(isProjectRecord).filter((project) => project.id !== maintainerId), problem: null };
  } catch (error) {
    return { projects: [], problem: (error as Error).message };
  }
}

/** The main bot and every project and bot, in the left column's order. */
export function loadProfiles(root: string, ids: { mainBotId?: string; maintainerId?: string } = {}): { profiles: BotProfile[]; problem: string | null } {
  mkdirSync(Layout.mainBot(root), { recursive: true });
  const { projects, problem } = loadProjects(root, ids.maintainerId);
  // A row marked `retired` (a sub bot, retired-sub-bots.ts) stays in projects.json but is no bot.
  return { profiles: [mainProfile(root, ids.mainBotId), ...projects.filter((project) => !project.retired).map((project) => projectProfile(root, project))], problem };
}
