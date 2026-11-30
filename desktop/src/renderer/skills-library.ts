// What Settings › Skills › All skills shows, decided from a `skills.view` and kept apart from the component so a test can ask it: who can use a
// skill (every bot, some, none), what a skill is called as to where it comes from, and the skills of one engine.
import type { SkillEngine, SkillView, SkillsView } from "../contract";

export const ENGINES: readonly SkillEngine[] = ["claude", "codex", "agy"];
export type ReachGroup = "everyone" | "some" | "none";

export const enginesOf = (skill: Pick<SkillView, "engines">): readonly SkillEngine[] => skill.engines ?? [];

/** The bots a skill reaches, by name ("all": every bot; the ids a view no longer has are left out). */
export function usersOf(skill: Pick<SkillView, "users">, bots: Pick<SkillsView, "bots">["bots"]): "all" | string[] {
  if (skill.users === "all") return "all";
  return (skill.users ?? []).map((id) => bots.find((bot) => bot.id === id)?.name).filter((name): name is string => !!name);
}

/** Every bot (all three engines), some bots (a chosen few, or one engine), or no bot. */
export function reachGroup(skill: Pick<SkillView, "engines" | "users">): ReachGroup {
  const engines = enginesOf(skill);
  if (engines.length === 0) return "none";
  return skill.users === "all" && engines.length === ENGINES.length ? "everyone" : "some";
}

const RANK: Record<SkillView["source"], number> = { common: 0, plugin: 1, folder: 2, user: 3 };
const byOrigin = (a: SkillView, b: SkillView) => RANK[a.source] - RANK[b.source];

/** Whether a skill answers the words typed (its name, what it does, where it comes from). */
export const matches = (skill: Pick<SkillView, "name" | "description" | "where">, query: string): boolean => {
  const words = query.trim().toLowerCase();
  return !words || `${skill.name} ${skill.description} ${skill.where}`.toLowerCase().includes(words);
};

/** The skills that answer `query`, split by who can use them; what Botling brings first, then the user's own, each in the view's order. */
export function splitByReach(view: Pick<SkillsView, "skills">, query: string): Record<ReachGroup, SkillView[]> {
  const out: Record<ReachGroup, SkillView[]> = { everyone: [], some: [], none: [] };
  for (const skill of view.skills.filter((one) => matches(one, query)).sort(byOrigin)) out[reachGroup(skill)].push(skill);
  return out;
}

/** The skills the bots on one engine can use now. */
export const forEngine = (skills: readonly SkillView[], engine: SkillEngine): SkillView[] => skills.filter((skill) => enginesOf(skill).includes(engine)).sort(byOrigin);
