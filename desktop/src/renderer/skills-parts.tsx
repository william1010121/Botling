// The small pieces of Settings › Skills › All skills that every layout uses: an engine's mark with its name, where a skill comes from and who can use it, said plainly.
import type { SkillEngine, SkillView, SkillsView } from "../contract";
import { ENGINE_ICONS, ENGINE_NAMES } from "../../../Web/src/engine-icons";
import { enginesOf, usersOf } from "./skills-library";
import { skillsWords } from "./skills-text";

export type Words = ReturnType<typeof skillsWords>["lib"];

/** An engine's mark and its name. */
export function EngineChip({ engine }: { engine: SkillEngine }) {
  return <span className="skill-chip" title={ENGINE_NAMES[engine]}><span aria-hidden="true" dangerouslySetInnerHTML={{ __html: ENGINE_ICONS[engine] }} />{ENGINE_NAMES[engine]}</span>;
}

/** Where a skill comes from, as a person would say it. */
export const fromText = (skill: SkillView, words: Words): string =>
  skill.source === "common" ? words.from.common : skill.source === "plugin" ? words.from.plugin(skill.where) : skill.source === "folder" ? words.from.folder : words.from.mine(skill.where);

/** Who can use it ("Every bot", "Only Research, Colab", "No bot uses it yet"). */
export function whoText(skill: SkillView, bots: SkillsView["bots"], words: Words): string {
  const engines = enginesOf(skill);
  const users = usersOf(skill, bots);
  if (engines.length === 0) return words.who.nobody;
  if (users === "all") return engines.length === 3 ? words.who.everyone : words.who.engineBots(engines.map((engine) => ENGINE_NAMES[engine]).join(words.sep));
  return users.length ? words.who.bots(users.join(words.sep)) : words.who.nobody;
}
