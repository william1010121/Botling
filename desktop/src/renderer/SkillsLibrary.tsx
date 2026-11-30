// Settings › Skills › All skills, version A: the skills in three plain groups by who can use them (every bot, only some, none yet). A row says what
// the skill is, what it does and where it comes from; a skill only some bots have also says which engine and which bots. Reading only: sharing a
// skill is the Sharing tab's job, giving one to a bot that bot's own settings.
import { useMemo, useState, type ReactNode } from "react";
import type { SkillEngine, SkillView, SkillsView } from "../contract";
import { ENGINE_ICONS, ENGINE_NAMES } from "../../../Web/src/engine-icons";
import { enginesOf, splitByReach, usersOf } from "./skills-library";
import { skillsWords } from "./skills-text";

export type Words = ReturnType<typeof skillsWords>["lib"];

/** An engine's mark and its name, for the engines a skill can run on. */
export function EngineChip({ engine }: { engine: SkillEngine }) {
  return <span className="skill-chip" title={ENGINE_NAMES[engine]}><span aria-hidden="true" dangerouslySetInnerHTML={{ __html: ENGINE_ICONS[engine] }} />{ENGINE_NAMES[engine]}</span>;
}

/** Where a skill comes from, as a person would say it. */
export const fromText = (skill: SkillView, words: Words): string =>
  skill.source === "common" ? words.from.common : skill.source === "plugin" ? words.from.plugin(skill.where) : skill.source === "folder" ? words.from.folder : words.from.mine(skill.where);

/** Who can use it, in words ("Every bot", "Only Research, Colab", "No bot uses it yet"). */
export function whoText(skill: SkillView, bots: SkillsView["bots"], words: Words): string {
  const engines = enginesOf(skill);
  const users = usersOf(skill, bots);
  if (engines.length === 0) return words.who.nobody;
  if (users === "all") return engines.length === 3 ? words.who.everyone : words.who.engineBots(engines.map((engine) => ENGINE_NAMES[engine]).join(words.sep));
  return users.length ? words.who.bots(users.join(words.sep)) : words.who.nobody;
}

function SkillLine({ skill, bots, words, detail }: { skill: SkillView; bots: SkillsView["bots"]; words: Words; detail: "from" | "who" }) {
  const engines = enginesOf(skill);
  return (
    <div className="settings-row skill-row">
      <div className="skill-text">
        <span className="skill-name">{skill.name}</span>
        {skill.description && <span className="settings-hint">{skill.description}</span>}
        <span className="skill-meta">
          {detail === "who" && engines.map((engine) => <EngineChip key={engine} engine={engine} />)}
          {detail === "who" && <span>{whoText(skill, bots, words)}</span>}
          <span className="faint">{fromText(skill, words)}</span>
        </span>
      </div>
    </div>
  );
}

/** A titled group with one plain sentence under the title saying what it holds. */
function Section({ title, note, count, children }: { title: string; note: string; count: number; children: ReactNode }) {
  return (
    <section className="settings-group skills-source" aria-label={title}>
      <div className="settings-group-head"><h3>{title}</h3><span className="skills-count">{count}</span></div>
      <p className="skills-source-note">{note}</p>
      {children}
    </section>
  );
}

export function SkillsLibrary({ view, lang }: { view: SkillsView; lang: string | null }) {
  const words = skillsWords(lang).lib;
  const [query, setQuery] = useState("");
  const [showNone, setShowNone] = useState(false);
  const split = useMemo(() => splitByReach(view, query), [view, query]);
  const total = split.everyone.length + split.some.length + split.none.length;
  return (
    <div className="skills-library">
      <p className="skills-lead">{words.lead}</p>
      <input className="settings-search skills-search" type="search" placeholder={words.search} aria-label={words.search} value={query} onChange={(event) => setQuery(event.target.value)} />
      {split.everyone.length > 0 && (
        <Section title={words.groups.allTitle} note={words.groups.allNote} count={split.everyone.length}>
          <div className="settings-card">{split.everyone.map((skill) => <SkillLine key={skill.name} skill={skill} bots={view.bots} words={words} detail="from" />)}</div>
        </Section>
      )}
      {split.some.length > 0 && (
        <Section title={words.groups.someTitle} note={words.groups.someNote} count={split.some.length}>
          <div className="settings-card">{split.some.map((skill) => <SkillLine key={skill.name} skill={skill} bots={view.bots} words={words} detail="who" />)}</div>
        </Section>
      )}
      {split.none.length > 0 && (
        <Section title={words.groups.noneTitle} note={words.groups.noneNote} count={split.none.length}>
          {(showNone || query.trim() !== "") && <div className="settings-card">{split.none.map((skill) => <SkillLine key={skill.name} skill={skill} bots={view.bots} words={words} detail="from" />)}</div>}
          {query.trim() === "" && <button type="button" className="skill-more" aria-expanded={showNone} onClick={() => setShowNone(!showNone)}>{showNone ? words.groups.hide : words.groups.show(split.none.length)}</button>}
        </Section>
      )}
      {total === 0 && <section className="settings-group"><div className="settings-card"><div className="settings-row"><div className="settings-label">{words.noMatch}</div></div></div></section>}
    </div>
  );
}
