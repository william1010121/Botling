// What Settings › Skills › All skills shows, decided from a `skills.view` and kept apart from the component so a test can ask it: the skills
// by where they come from, the filters, and the plain sentence that says who loads a skill (its engines, its bots).
import type { SkillEngine, SkillView, SkillsView } from "../contract";

export const ENGINES: readonly SkillEngine[] = ["claude", "codex", "agy"];
export type SourceFilter = "all" | "shared" | "plugin" | "special" | "mine";
export type Filter = { query: string; source: SourceFilter; engine: "all" | SkillEngine };
export const NO_FILTER: Filter = { query: "", source: "all", engine: "all" };

/** Which filter value a skill belongs to: shared (`common-skills`), plugin, special (the app's own folder) or one of the user's own folders. */
export const sourceOf = (skill: Pick<SkillView, "source">): Exclude<SourceFilter, "all"> =>
  skill.source === "common" ? "shared" : skill.source === "plugin" ? "plugin" : skill.source === "folder" ? "special" : "mine";

export const enginesOf = (skill: Pick<SkillView, "engines">): readonly SkillEngine[] => skill.engines ?? [];

/** The bots a skill reaches, by name ("all": every bot; the ids a view no longer has are left out). */
export function usersOf(skill: Pick<SkillView, "users">, bots: Pick<SkillsView, "bots">["bots"]): "all" | string[] {
  if (skill.users === "all") return "all";
  return (skill.users ?? []).map((id) => bots.find((bot) => bot.id === id)?.name).filter((name): name is string => !!name);
}

export type Section = { key: string; kind: Exclude<SourceFilter, "all">; where: string; skills: SkillView[] };
/** The order the sections come in: what every bot has first, then what plugins bring, then the app's own folder, then the user's folders. */
const WHERE_ORDER = ["~/.codex/skills", "~/.claude/skills", "~/.agents/skills"];

/** The skills that pass the filters, in sections by source (a plugin's skills share one section; each of the user's folders has its own). */
export function sections(view: Pick<SkillsView, "skills">, filter: Filter): Section[] {
  const words = filter.query.trim().toLowerCase();
  const pass = (skill: SkillView) =>
    (filter.source === "all" || sourceOf(skill) === filter.source)
    && (filter.engine === "all" || enginesOf(skill).includes(filter.engine))
    && (!words || `${skill.name} ${skill.description} ${skill.where}`.toLowerCase().includes(words));
  const table = new Map<string, Section>();
  for (const skill of view.skills.filter(pass)) {
    const kind = sourceOf(skill);
    const key = kind === "mine" ? `mine:${skill.where}` : kind;
    const section = table.get(key) ?? { key, kind, where: kind === "mine" ? skill.where : kind === "special" ? skill.where : "", skills: [] };
    section.skills.push(skill);
    table.set(key, section);
  }
  const rank = (section: Section) => section.kind === "shared" ? 0 : section.kind === "plugin" ? 1 : section.kind === "special" ? 2 : 3 + (WHERE_ORDER.indexOf(section.where) === -1 ? WHERE_ORDER.length : WHERE_ORDER.indexOf(section.where));
  return [...table.values()].sort((a, b) => rank(a) - rank(b));
}

/** How many skills each filter value has (the source menu's numbers), for the whole list. */
export function sourceCounts(view: Pick<SkillsView, "skills">): Record<SourceFilter, number> {
  const out: Record<SourceFilter, number> = { all: view.skills.length, shared: 0, plugin: 0, special: 0, mine: 0 };
  for (const skill of view.skills) out[sourceOf(skill)] += 1;
  return out;
}

/** Which sentence says it: every engine of every bot; one engine's own folder; the bots it was given to; or nobody. */
export type Reach = { kind: "everyone" } | { kind: "engines"; engines: readonly SkillEngine[] } | { kind: "bots"; names: string[] } | { kind: "nobody" };
export function reachOf(skill: Pick<SkillView, "engines" | "users">, bots: Pick<SkillsView, "bots">["bots"]): Reach {
  const engines = enginesOf(skill);
  const users = usersOf(skill, bots);
  if (engines.length === 0) return { kind: "nobody" };
  if (users === "all") return engines.length === ENGINES.length ? { kind: "everyone" } : { kind: "engines", engines };
  return users.length ? { kind: "bots", names: users } : { kind: "nobody" };
}
