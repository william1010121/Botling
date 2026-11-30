// Settings › Skills › All skills: every skill the app can see, by where it comes from, with what it does, the engines whose bots load it and the
// bots that have it. Reading only: sharing a skill is the Shared list's job, giving one to a bot that bot's own settings. A click on a skill
// opens what it is and who has it; the filters narrow the list by words, source and engine.
import { useMemo, useState } from "react";
import type { SkillEngine, SkillView, SkillsView } from "../contract";
import { ENGINE_ICONS, ENGINE_NAMES } from "../../../Web/src/engine-icons";
import { Group } from "./settings-controls";
import { ENGINES, NO_FILTER, enginesOf, reachOf, sections, sourceCounts, usersOf, type Filter, type Reach, type Section, type SourceFilter } from "./skills-library";
import { skillsWords } from "./skills-text";

type Words = ReturnType<typeof skillsWords>["lib"];

/** The three engines' marks, lit for those whose bots load the skill (the engine's name is each mark's tooltip). */
export function EngineMarks({ engines, words }: { engines: readonly SkillEngine[]; words: Words }) {
  return (
    <span className="skill-engines" role="group">
      {ENGINES.map((engine) => {
        const on = engines.includes(engine);
        const label = on ? words.loads(ENGINE_NAMES[engine]) : words.doesNotLoad(ENGINE_NAMES[engine]);
        return <span key={engine} className={`skill-engine${on ? " on" : ""}`} title={label} role="img" aria-label={label} dangerouslySetInnerHTML={{ __html: ENGINE_ICONS[engine] }} />;
      })}
    </span>
  );
}

const reachSentence = (reach: Reach, skill: SkillView, words: Words): string => {
  switch (reach.kind) {
    case "everyone": return words.reach.everyone;
    case "engines": return words.reach.engines(engineNames(reach.engines));
    case "bots": return words.reach.bots(reach.names.join(", "));
    case "nobody": return words.reach.nobody(skill.where);
  }
};

const engineNames = (engines: readonly SkillEngine[]) => engines.map((engine) => ENGINE_NAMES[engine]).join(" · ");
const usageText = (reach: Reach, words: Words): string =>
  reach.kind === "engines" ? words.engineBots(engineNames(reach.engines)) : reach.kind === "everyone" ? words.everyBot : reach.kind === "bots" ? words.botCount(reach.names.length) : words.noBot;

function SkillEntry({ skill, bots, open, onToggle, words }: { skill: SkillView; bots: SkillsView["bots"]; open: boolean; onToggle: () => void; words: Words }) {
  const reach = reachOf(skill, bots);
  const users = usersOf(skill, bots);
  return (
    <div className={`skill-entry${open ? " open" : ""}`}>
      <div className="settings-row">
        <button type="button" className="skill-main" aria-expanded={open} onClick={onToggle}>
          <span className="skill-chevron" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6" /></svg></span>
          <span className="skill-text">
            <span className="skill-name">{skill.name}{skill.source === "plugin" && <span className="settings-tag">{skill.where}</span>}</span>
            {skill.description && <span className="settings-hint skill-desc">{skill.description}</span>}
          </span>
        </button>
        <div className="settings-control skill-reach">
          <EngineMarks engines={enginesOf(skill)} words={words} />
          <span className={`skill-users${reach.kind === "nobody" ? " none" : ""}`}>{usageText(reach, words)}</span>
        </div>
      </div>
      {open && (
        <dl className="skill-detail">
          <dt>{words.detailWhere}</dt><dd><code>{skill.where}</code></dd>
          <dt>{words.detailBots}</dt>
          <dd>{reach.kind === "engines" ? words.engineBots(engineNames(reach.engines)) : users === "all" ? words.allBots : users.length ? <span className="skill-bots">{users.map((name) => <span key={name} className="settings-tag">{name}</span>)}</span> : words.noBot}</dd>
          <dd className="skill-sentence">{reachSentence(reach, skill, words)}{reach.kind === "nobody" && <> {words.fix.shared} {words.fix.special}</>}</dd>
        </dl>
      )}
    </div>
  );
}

const sectionTitle = (section: Section, words: Words): string =>
  section.kind === "shared" ? words.sharedTitle : section.kind === "plugin" ? words.pluginTitle : section.kind === "special" ? words.specialTitle : words.mineTitle(section.where);

export function SkillsLibrary({ view, lang }: { view: SkillsView; lang: string | null }) {
  const words = skillsWords(lang).lib;
  const [filter, setFilter] = useState<Filter>(NO_FILTER);
  const [open, setOpen] = useState<string | null>(null);
  const shown = useMemo(() => sections(view, filter), [view, filter]);
  const counts = useMemo(() => sourceCounts(view), [view]);
  const total = shown.reduce((sum, section) => sum + section.skills.length, 0);
  const filtered = filter.query.trim() !== "" || filter.source !== "all" || filter.engine !== "all";
  return (
    <div className="skills-library">
      <div className="skills-filters">
        <input className="settings-search skills-search" type="search" placeholder={words.search} aria-label={words.search} value={filter.query} onChange={(event) => setFilter({ ...filter, query: event.target.value })} />
        <select aria-label={words.sourceLabel} value={filter.source} onChange={(event) => setFilter({ ...filter, source: event.target.value as SourceFilter })}>
          {(["all", "shared", "plugin", "special", "mine"] as const).map((id) => <option key={id} value={id}>{words.sources[id]} · {counts[id]}</option>)}
        </select>
        <select aria-label={words.engineLabel} value={filter.engine} onChange={(event) => setFilter({ ...filter, engine: event.target.value as Filter["engine"] })}>
          {(["all", ...ENGINES] as const).map((id) => <option key={id} value={id}>{words.engines[id]}</option>)}
        </select>
      </div>
      <p className="settings-note skills-legend"><EngineMarks engines={ENGINES} words={words} /><span>{words.legend}</span><span className="skills-count">{words.count(total, view.skills.length)}</span></p>
      {shown.map((section) => (
        <Group key={section.key} title={sectionTitle(section, words)} className="skills-source" action={<span className="settings-tag">{section.skills.length}</span>}>
          {section.skills.map((skill) => (
            <SkillEntry key={skill.name} skill={skill} bots={view.bots} words={words} open={open === skill.name} onToggle={() => setOpen(open === skill.name ? null : skill.name)} />
          ))}
        </Group>
      ))}
      {total === 0 && <section className="settings-group"><div className="settings-card"><div className="settings-row"><div className="settings-label">{words.noMatch}</div>
        {filtered && <button type="button" className="settings-link" onClick={() => setFilter(NO_FILTER)}>{words.clear}</button>}</div></div></section>}
    </div>
  );
}
