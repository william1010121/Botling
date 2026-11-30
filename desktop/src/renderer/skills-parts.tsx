import type { SkillEngine } from "../contract";
import { ENGINE_ICONS, ENGINE_NAMES } from "../../../Web/src/engine-icons";
import type { skillsWords } from "./skills-text";

type Words = ReturnType<typeof skillsWords>["lib"];

export function EngineChip({ engine, withName = false }: { engine: SkillEngine; withName?: boolean }) {
  return <span className="skill-chip" title={ENGINE_NAMES[engine]} role="img" aria-label={ENGINE_NAMES[engine]}>
    <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: ENGINE_ICONS[engine] }} />
    {withName && ENGINE_NAMES[engine]}
  </span>;
}

export function fromText(where: string, words: Words): string {
  if (where === "common-skills") return words.from.common;
  if (where === "special-skills") return words.from.folder;
  return where.startsWith("~") || where.startsWith("$") ? where : words.from.plugin(where);
}
