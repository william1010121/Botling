// Settings › Skills › All skills, version B: one table. A row is a skill (what it is, what it does); the next columns say where it comes from and,
// per engine, whether the bots on that engine can use it (a check) or not (a dash). A skill given to chosen bots names them under its words.
import { useMemo, useState } from "react";
import type { SkillsView } from "../contract";
import { ENGINES, enginesOf, matches, reachGroup, usersOf } from "./skills-library";
import { EngineChip, fromText } from "./skills-parts";
import { skillsWords } from "./skills-text";

type Show = "all" | "used" | "unused";

export function SkillsLibrary({ view, lang }: { view: SkillsView; lang: string | null }) {
  const words = skillsWords(lang).lib;
  const [query, setQuery] = useState("");
  const [show, setShow] = useState<Show>("all");
  const rows = useMemo(() => view.skills.filter((skill) => matches(skill, query) && (show === "all" || (show === "used") === (reachGroup(skill) !== "none"))), [view, query, show]);
  return (
    <div className="skills-library">
      <p className="skills-lead">{words.lead}</p>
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
              {ENGINES.map((engine) => <th key={engine} scope="col" className="skill-col-engine"><EngineChip engine={engine} /></th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((skill) => {
              const users = usersOf(skill, view.bots);
              return (
                <tr key={skill.name}>
                  <td className="skill-cell-skill">
                    <span className="skill-name">{skill.name}</span>
                    {skill.description && <span className="settings-hint">{skill.description}</span>}
                    {users !== "all" && users.length > 0 && <span className="skill-given">{words.matrix.given(users.join(words.sep))}</span>}
                  </td>
                  <td className="skill-cell-from">{fromText(skill, words)}</td>
                  {ENGINES.map((engine) => {
                    const on = enginesOf(skill).includes(engine);
                    return (
                      <td key={engine} className="skill-cell-engine">
                        {on
                          ? <span className="skill-yes" role="img" aria-label={words.matrix.yes} title={words.matrix.yes}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg></span>
                          : <span className="skill-no" role="img" aria-label={words.matrix.no} title={words.matrix.no}>—</span>}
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
