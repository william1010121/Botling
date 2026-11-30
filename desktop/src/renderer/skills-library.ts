import type { SkillEngine, SkillView } from "../contract";

export const ENGINES: readonly SkillEngine[] = ["claude", "codex", "agy"];

/** Search all source labels, including a personal copy that shadows the displayed description's source. */
export function matches(skill: SkillView, query: string): boolean {
  const words = query.trim().toLowerCase();
  return !words || [skill.name, skill.description, skill.where, ...Object.values(skill.availableFrom ?? {}).flat()]
    .some(value => value.toLowerCase().includes(words));
}
