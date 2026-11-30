// Settings › Skills › All skills, version B: one table. A row is a skill (what it is, what it does); the next columns say where it comes from and,
// per engine, whether the bots on that engine can use it (a check) or not (a dash). A skill given to chosen bots names them under its words.
import { useMemo, useState } from "react";
import type { SkillsView } from "../contract";
import { ENGINES, matches } from "./skills-library";
import { EngineChip, fromText } from "./skills-parts";
import { skillsWords } from "./skills-text";

type Show = "all" | "used" | "unused";

export function SkillsLibrary({ view, lang }: { view: SkillsView; lang: string | null }) {
  const words = skillsWords(lang).lib;
  const [query, setQuery] = useState("");
  const [show, setShow] = useState<Show>("all");
  const rows = useMemo(() => view.skills.filter((skill) => matches(skill, query) && (show === "all" || (show === "used") === ENGINES.some(engine => !!skill.availableFrom?.[engine]?.length))), [view, query, show]);
  return (
    <div className="skills-library">
      <p className="skills-lead">{words.lead}</p>
      {view.codexChecked !== true && <p className="settings-hint" role="status">{words.matrix.codexUnknown}</p>}
      <div className="skills-toolbar">
        <input className="settings-search skills-search" type="search" placeholder={words.search} aria-label={words.search} value={query} onChange={(event) => setQuery(event.target.value)} />
        <select aria-label={words.matrix.filter} value={show} onChange={(event) => setShow(event.target.value as Show)}>
          <option value="all">{words.matrix.showAll}</option>
          <option value="used">{words.matrix.showUsed}</option>
          <option value="unused">{words.matrix.showUnused}</option>
        </select>
        <span className="skills-count">{words.count(view.skills.length, rows.length)}</span>
      </div>
      {rows.length === 0 ? <section className="settings-group"><div className="settings-card"><div className="settings-row"><div className="settings-label">{words.noMatch}</div></div></div></section> : (
        <table className="skills-matrix">
          <thead>
            <tr>
              <th scope="col">{words.matrix.skill}</th>
              <th scope="col" className="skill-col-from">{words.matrix.from}</th>
              {ENGINES.map((engine) => <th key={engine} scope="col" className="skill-col-engine"><EngineChip engine={engine} withName /></th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((skill) => {
              const given = view.bots.filter(bot => skill.claudeBots?.includes(bot.id)).map(bot => bot.name);
              const sources = [...new Set([skill.where, ...ENGINES.flatMap(engine => skill.availableFrom?.[engine] ?? [])])];
              return (
                <tr key={skill.name}>
                  <td className="skill-cell-skill">
                    <span className="skill-name">{skill.name}</span>
                    {skill.description && <span className="settings-hint" title={skill.description}>{skill.description}</span>}
                    {given.length > 0 && <span className="skill-given">{words.matrix.given(given.join(words.sep))}</span>}
                  </td>
                  <td className="skill-cell-from">{sources.map(where => (
                    <div className="skill-origin" key={where}>
                      <span>{fromText(where, words)}</span>
                      {sources.length > 1 && ENGINES.filter(engine => skill.availableFrom?.[engine]?.includes(where))
                        .map(engine => <EngineChip key={engine} engine={engine} />)}
                    </div>
                  ))}</td>
                  {ENGINES.map((engine) => {
                    const from = skill.availableFrom?.[engine] ?? [];
                    const unknown = engine === "codex" && view.codexChecked !== true;
                    const label = from.length ? `${words.matrix.yes} · ${from.map(where => fromText(where, words)).join(words.sep)}`
                      : unknown ? words.matrix.unknown : words.matrix.no;
                    return (
                      <td key={engine} className="skill-cell-engine">
                        {from.length > 0
                          ? <span className="skill-yes" role="img" aria-label={label} title={label}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg></span>
                          : <span className="skill-no" role="img" aria-label={label} title={label}>{unknown
                            ? <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8" /><path d="M9.5 9a2.5 2.5 0 1 1 3.8 2.1c-.8.5-1.3 1-1.3 1.9M12 16h.01" /></svg>
                            : "—"}</span>}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
