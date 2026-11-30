// What Settings › Skills and a bot's Skills block decide from a `skills.view`, kept apart from the components so a test can ask it.
import { SKILL_CATEGORIES, type SkillCategory, type SkillView, type SkillsView } from "../contract";

/** The skills grouped by category, in the categories' own order; a category with none is left out. */
export function groupSkills<T extends { category: SkillCategory }>(skills: readonly T[]): { category: SkillCategory; skills: T[] }[] {
  return SKILL_CATEGORIES.map((category) => ({ category, skills: skills.filter((skill) => skill.category === category) })).filter((group) => group.skills.length > 0);
}

/** Whether the shared switch shows on: shared now and not about to leave, or about to join. */
export const sharedOn = (skill: Pick<SkillView, "source" | "pending">): boolean => (skill.pending === "add" || (skill.source === "common" && skill.pending !== "remove"));

/** A plugin's skill follows the plugin's switch: it has no shared switch and cannot be given to one bot. */
export const canShare = (skill: Pick<SkillView, "source" | "where">): boolean => skill.source !== "plugin" && skill.where !== "~/.codex/skills" && skill.where !== "$CODEX_HOME/skills";

/** The edits that wait, as counts. */
export const pendingCounts = (view: Pick<SkillsView, "pending">) => ({ add: view.pending.add.length, remove: view.pending.remove.length, any: view.pending.add.length + view.pending.remove.length > 0 });

/**
 * The skills a bot's block lists: every one a source has that is not shared (those are said once, for every bot) and not a plugin's, plus a name
 * the bot has that no source has any more (`missing`, so it can still be taken away). A skill about to join the shared list is still listed.
 */
export function botChoices(view: Pick<SkillsView, "skills">, special: readonly string[]): (SkillView & { missing?: true })[] {
  const have = new Set(view.skills.map((skill) => skill.name));
  const listed = view.skills.filter((skill) => (skill.source === "folder" || skill.source === "user") && canShare(skill));
  const gone = special.filter((name) => !have.has(name)).map((name) => ({ name, source: "folder" as const, where: "", description: "", category: "other" as const, missing: true as const }));
  return [...listed, ...gone];
}

/** The names of the bots at work, for the sentence that asks before applying. */
export const runningNames = (view: Pick<SkillsView, "running">, max = 4): string => {
  const names = view.running.map((bot) => bot.name);
  return names.length > max ? `${names.slice(0, max).join(", ")} +${names.length - max}` : names.join(", ");
};

/** Whether an answer is a skills view (a page never draws one it cannot read: it shows nothing instead). */
export const isSkillsView = (value: unknown): value is SkillsView => {
  const view = value as Partial<SkillsView> | null | undefined;
  return !!view && Array.isArray(view.skills) && Array.isArray(view.bots) && Array.isArray(view.running) && Array.isArray(view.common) && !!view.pending && typeof view.max === "number";
};
