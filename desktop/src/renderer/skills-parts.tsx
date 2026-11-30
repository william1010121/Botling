import type { SkillEngine } from "../contract";
import { ENGINE_ICONS, ENGINE_NAMES } from "../../../Web/src/engine-icons";
import type { skillsWords } from "./skills-text";

type Words = ReturnType<typeof skillsWords>["lib"];

export function EngineChip({ engine }: { engine: SkillEngine }) {
  return <span className="skill-chip" title={ENGINE_NAMES[engine]} aria-label={ENGINE_NAMES[engine]} role="img" dangerouslySetInnerHTML={{ __html: ENGINE_ICONS[engine] }} />;
}

export function fromText(where: string, words: Words): string {
  if (where === "common-skills") return words.from.common;
  if (where === "special-skills") return words.from.folder;
  return where.startsWith("~") || where.startsWith("$") ? where : words.from.plugin(where);
}
