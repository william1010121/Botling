// M8b: skills given to one bot only ("special skills"), besides the common set every bot has (`<data>/common-skills`, plugins/engine-skills.ts).
// With the engine layer a Claude bot no longer sees the user's own skills; what every bot needs is the common set, and what one bot needs (colab-ops for
// the colab project's bot) is named for that bot in settings.json, never for the others:
//
//   "botSkills": { "<key>": ["colab-ops", …], … }
//     key   an absolute folder path: the project bot or bot of its own working there (not its sub bots, which share the folder), or
//           a bot's id: that one bot, a sub bot too
//     value skill folder names; each is looked for in `<data>/special-skills/<name>` (put a skill there to give one the user has nowhere else),
//           `~/.claude/skills/<name>` (`$CLAUDE_CONFIG_DIR/skills`), then `~/.agents/skills/<name>`; a folder (or a link to one) with a SKILL.md
//
// What the app does with it, for Claude only (the other engines' skill lists are shared by every bot, so they get none):
//   - the skills are linked under `<data>/plugin-skills/special/<bot id>/skills` and offered to that bot's head and workers as one more
//     `--plugin-dir` (a Claude plugin named `botling.special`: the Skill tool lists them as `botling-special:<name>`), LAST of the dirs;
//   - a bot written in the v2 layout is told their names in the last lines of its text (`v2.bot-skills`: after `<bot>`'s facts and the user's words), so
//     everything before them is byte for byte what a bot without special skills is told (prompt cache);
//   - the plugin stamp carries them (what the head started with). A changed `botSkills` is read the next time that bot's head starts (it is not watched: restart
//     the bot, or it happens at its next wake); the prompt changes with it, so a Claude session then starts new, as for any change of the system text.
// A name that is not a safe folder name, or has no skill in any source, is left out everywhere (the prompt names only skills the bot has).
import { existsSync, readdirSync, realpathSync, statSync, lstatSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { realFolder } from "./inline-blocks";
import { guideLink } from "./plugins/app-command";
import { claudeSkillFolders } from "./plugins/engine-skills";
import { SPECIAL_SKILL_NAME } from "./prompt-arch/words";

/** The settings.json key. */
export const SPECIAL_SKILLS_SETTING = "botSkills";
/** The plugin the special skills are listed under (Claude: `botling-special:<name>`). */
export const SPECIAL_SKILLS_PLUGIN = "botling.special";
/** At most this many for one bot: each is one line in the engine's skill list on every launch. */
export const SPECIAL_SKILLS_MAX = 12;

/** What of a bot decides which special skills it has. */
export interface SpecialSkillsBot { id?: string | null; folder?: string | null; parent?: string | null }

const BOT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The skill names settings.json gives this bot (`botSkills`): by its id, and, unless it is a sub bot, by its folder; in that order, without repeats, only safe
 * folder names, at most `SPECIAL_SKILLS_MAX`. A malformed value is none.
 */
export function specialSkillNames(raw: Record<string, unknown> | undefined, bot: SpecialSkillsBot): string[] {
  const table = raw?.[SPECIAL_SKILLS_SETTING];
  if (!table || typeof table !== "object" || Array.isArray(table)) return [];
  const lists: unknown[] = [];
  if (bot.id && BOT_ID.test(bot.id) && Object.hasOwn(table, bot.id)) lists.push((table as Record<string, unknown>)[bot.id]);
  if (!bot.parent && bot.folder) {
    const here = realFolder(bot.folder);
    for (const [key, value] of Object.entries(table)) if (isAbsolute(key) && realFolder(key) === here) lists.push(value);
  }
  const names: string[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const name of list) if (typeof name === "string" && SPECIAL_SKILL_NAME.test(name) && !names.includes(name)) names.push(name);
  }
  return names.slice(0, SPECIAL_SKILLS_MAX);
}

/** Where a skill is looked for, first hit wins (see the header). */
export function specialSkillSources(dataDir: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
  return [join(dataDir, "special-skills"), join(env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude"), "skills"), join(home, ".agents", "skills")];
}

/** Each of `names` that a source has (its real folder, with a SKILL.md), in the order given. Reads only. */
export function resolveSpecialSkills(names: readonly string[], sources: readonly string[]): { name: string; folder: string }[] {
  const found: { name: string; folder: string }[] = [];
  for (const name of names) {
    if (!SPECIAL_SKILL_NAME.test(name)) continue;
    for (const source of sources) {
      try {
        const folder = realpathSync.native(join(source, name));
        if (statSync(folder).isDirectory() && existsSync(join(folder, "SKILL.md"))) { found.push({ name, folder }); break; }
      } catch { /* not in this source */ }
    }
  }
  return found;
}

/** The names this bot's prompt may tell (what `resolveSpecialSkills` finds for the settings' names). Reads only. */
export function specialSkillsOf(raw: Record<string, unknown> | undefined, bot: SpecialSkillsBot, dataDir: string, env?: NodeJS.ProcessEnv, home?: string): { name: string; folder: string }[] {
  return resolveSpecialSkills(specialSkillNames(raw, bot), specialSkillSources(dataDir, env, home));
}

/** What a head's launch compares to know the set changed (bot/restart.ts: the same stamp as the plugins'): `special:<name>=<real folder>`, empty without any. */
export function specialSkillsStamp(found: readonly { name: string; folder: string }[]): string[] {
  return found.map((skill) => `special:${skill.name}=${skill.folder}`);
}

/**
 * Makes (or keeps) the bot's special skills ready for Claude and gives the `--plugin-dir` folder (`dirs`: none without any) and the names that really got linked (`linked`): links the found skills under
 * `<data>/plugin-skills/special/<bot id>/skills` (a link nobody asks for any more is removed), then a Claude plugin folder over that root. Nothing is made for a bot
 * that never had one. An id that is not a safe path part gets none (L-006).
 */
export function specialSkillDirs(dataDir: string, botId: string | null | undefined, found: readonly { name: string; folder: string }[]): { dirs: string[]; linked: string[] } {
  if (!botId || !BOT_ID.test(botId)) return { dirs: [], linked: [] };
  const base = join(dataDir, "plugin-skills", "special", botId);
  const root = join(base, "skills");
  const linked: { name: string; folder: string }[] = [];
  for (const skill of found) if (guideLink(join(root, skill.name), skill.folder) === join(root, skill.name)) linked.push(skill);
  // Links of skills no longer asked for go (only links: whatever else is there is not ours to remove).
  try {
    for (const entry of readdirSync(root)) {
      if (!linked.some((skill) => skill.name === entry) && lstatSync(join(root, entry)).isSymbolicLink()) unlinkSync(join(root, entry));
    }
  } catch { /* no root yet */ }
  const dirs = linked.length ? claudeSkillFolders([{ plugin: SPECIAL_SKILLS_PLUGIN, root }], join(base, "claude")) : [];
  // The names the prompt may tell are the ones the bot really has: none when no plugin folder could be made.
  return { dirs, linked: dirs.length ? linked.map((skill) => skill.name) : [] };
}
