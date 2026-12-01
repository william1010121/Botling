// Plugins' skills for every engine (plugin-platform.md §4.4; agent-contributions.ts lists them). Each engine is pointed at
// the plugin's skill folder in its native way:
//   Claude       a small Claude plugin folder per skill folder, handed over with --plugin-dir: `.claude-plugin/plugin.json`
//                and `skills`, a link to the plugin's folder (`claudeSkillFolders`). A Claude part (`ccb.claude`) needs none.
//   Codex        `skills/extraRoots/set` on its app-server, before the first thread (codex.ts `skillRoots`), so the
//                coordinator and its workers (threads of the same app-server) see them.
//   Antigravity  materialized skill folders under `<GEMINI_HOME>/config/skills/<skill>` (agy-acp-skills.ts `writeAgySkills`,
//                where ACP 1.4.3 scans and allows `view_file`), rebuilt at every head and worker start.
// A plugin turned off is in none of them: its folders leave the list, and the stamp change restarts heads once free.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { guideLink } from "./app-command";

/** A Claude plugin name for a Botling plugin's (`botling.report` → `botling-report`): kebab case, as `claude plugin validate` asks. */
export function claudePluginName(plugin: string): string {
  return plugin.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "plugin";
}

/**
 * Makes (or keeps) `<base>/<plugin>[.<n>]/` for each skill folder `roots` names (already placed: the paths engines are told)
 * and gives those folders, for --plugin-dir. Each has `.claude-plugin/plugin.json` and `skills`, a link to the root, so its
 * skills are `<claude name>:<skill>` and read from the plugin's own files. One that cannot be made is left out.
 */
export function claudeSkillFolders(roots: readonly { plugin: string; root: string }[], base: string): string[] {
  const seen = new Map<string, number>();
  const out: string[] = [];
  for (const { plugin, root } of roots) {
    const count = (seen.get(plugin) ?? 0) + 1;
    seen.set(plugin, count);
    const folder = join(base, count === 1 ? plugin : `${plugin}.${count}`);
    try {
      const manifest = join(folder, ".claude-plugin", "plugin.json");
      const text = `${JSON.stringify({ name: claudePluginName(count === 1 ? plugin : `${plugin}-${count}`), description: `Skills of the Botling plugin ${plugin}.` }, null, 2)}\n`;
      // Written only when it differs: an unchanged folder stays byte for byte as it was.
      if (!existsSync(manifest) || readFileSync(manifest, "utf8") !== text) {
        mkdirSync(join(folder, ".claude-plugin"), { recursive: true });
        writeFileSync(manifest, text);
      }
      if (guideLink(join(folder, "skills"), root) !== join(folder, "skills")) continue;
      out.push(folder);
    } catch { /* left out */ }
  }
  return out;
}

/**
 * The path engines are told for a plugin's skill folder `root`. For a shipped plugin whose command has a guide (`command`,
 * botling.report's `--build-report`): the same folder under `<guides>/<plugin>`, the link `commandGuidePath` keeps pointed
 * at the validated pushed plugin folder (`target`) or the shipped one. Any other folder (no such command, or not inside its plugin): as it is.
 */
export function placedSkillRoot(root: string, command: { plugin: string; folder: string; flag: string } | undefined, guides: string, target = command?.folder): string {
  return sourceSkillRoot(root, command, target, (plugin, folder) => guideLink(join(guides, plugin), folder));
}

/** Resolve the same override as the launcher, with no guide links created on a read. */
export function sourceSkillRoot(root: string, command: { plugin: string; folder: string } | undefined, target: string | undefined, place = (_plugin: string, folder: string) => folder): string {
  if (!command || !target) return root;
  const inside = relative(command.folder, root);
  if (!inside || inside.split(/[\\/]/)[0] === ".." || isAbsolute(inside)) return root;
  return join(place(command.plugin, target), inside);
}

/** The plugin name the app-managed common skill folder is listed under (Claude: `botling-common:<skill>`). */
export const COMMON_SKILLS_PLUGIN = "botling.common";

export const HILLCLIMB_SKILL = "crazy-scientist-hillclimb";

/** The default folders seeded by `scripts/seed-common-skills.sh`. Botlingd also seeds the bundled skill on upgrade. */
export const COMMON_SKILLS_DEFAULT = ["ego-browser", "clean-flowchart", HILLCLIMB_SKILL] as const;

/**
 * `<data>/common-skills`, the one common skill set the app manages besides the plugins' own (M4a: with the engine layer a Claude
 * bot no longer sees the user's `~/.claude/skills`, so what every bot should have is put here, as folders or symlinks to folders
 * with a SKILL.md). Offered to all three engines like any skill root, only when it holds at least one skill; null: none.
 */
export function commonSkillsRoot(folder: string): string | null {
  try {
    return readdirSync(folder, { withFileTypes: true }).some((entry) => !entry.name.startsWith(".") && existsSync(join(folder, entry.name, "SKILL.md"))) ? folder : null;
  } catch { return null; }
}

/**
 * What a head's launch compares to know the shared set changed (the same stamp as the plugins' and the special skills'; Settings → Skills applies an
 * edit and every bot restarts once it is free): `common:<name>=<real folder>` for each skill of `<data>/common-skills`, empty without any. Names only
 * and the real folder, never the files' contents: a skill edited in place is read by the engine itself.
 */
export function commonSkillsStamp(folder: string): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && existsSync(join(folder, entry.name, "SKILL.md")))
      .map((entry) => { let real = join(folder, entry.name); try { real = realpathSync.native(real); } catch { /* the plain path */ } return `common:${entry.name}=${real}`; })
      .sort();
  } catch { return []; }
}

/** Direct, visible skill folders. Botling's shared roots may intentionally link outside their own directory. */
export function* skillFoldersIn(root: string) {
  let entries: string[];
  try { entries = readdirSync(root).sort(); } catch { return; }
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const folder = join(root, name);
    try {
      if (statSync(folder).isDirectory() && statSync(join(folder, "SKILL.md")).isFile()) yield { name, folder };
    } catch { /* missing or inaccessible */ }
  }
}

/** The first skill of each name gets the directory ACP scans inside GEMINI_HOME. */
export function* agySkillSources<T>(roots: readonly T[], path: (root: T) => string) {
  const seen = new Set<string>();
  for (const root of roots) {
    for (const skill of skillFoldersIn(path(root))) {
      if (seen.has(skill.name)) continue;
      seen.add(skill.name);
      yield { ...skill, root };
    }
  }
}
