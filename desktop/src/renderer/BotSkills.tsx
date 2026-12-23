// The Skills block in a bot's settings (Claude heads only: special skills are linked into a Claude head's --plugin-dir). The skills only this bot has,
// by category, with a switch each (at most `view.max`); the shared skills are said once, with a link to Settings › Skills, where that list is
// edited: a bot's page cannot make a skill shared.
import { useRef, useState } from "react";
import type { SkillsView } from "../contract";
import type { Client } from "./client";
import { Group, Row, why } from "./settings-controls";
import { Kept, useLastAnswer, type LastAnswer } from "./last-answer";
import { botChoices, groupSkills, isSkillsView } from "./skills-model";
import { skillsWords } from "./skills-text";

/** `skills.view`: one answer for every bot and Settings › Skills. A failure is said only when older content stays up. */
export function useSkillsView(client: Client, enabled: boolean, onProblem: (problem: string | null) => void): LastAnswer<SkillsView> {
  return useLastAnswer(client, "skills.view", () => client.request({ type: "skills.view" }), isSkillsView,
    { enabled, onError: (failure, shown) => { if (shown && failure !== null) onProblem(why(failure)); } });
}

export function BotSkills({ client, botId, lang, onProblem, onOpenSkills, answer: asked }: { client: Client; botId: string; lang: string | null; onProblem: (problem: string | null) => void; onOpenSkills?: () => void;
  /** Already asked for by the panel. */
  answer?: LastAnswer<SkillsView> }) {
  const words = skillsWords(lang);
  const own = useSkillsView(client, !asked, onProblem);
  const answer = asked ?? own;
  const view = answer.view;
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  if (!view) return null;
  const me = view.bots.find((bot) => bot.id === botId);
  if (!me) return null;
  const special = new Set(me.special);
  const full = me.special.length >= view.max;
  const choices = botChoices(view, me.special);
  const shared = view.skills.filter((skill) => skill.source === "common" && skill.pending !== "remove").map((skill) => skill.name);
  const give = async (skill: string, on: boolean) => {
    if (!answer.fresh || inFlight.current) return;
    inFlight.current = true; setBusy(true); onProblem(null);
    answer.drop();
    try { if (!answer.take(await client.request({ type: "skills.setBot", botId, skill, on }))) await answer.refresh(); }
    catch (failure) { onProblem(why(failure)); void answer.refresh(); }
    finally { inFlight.current = false; setBusy(false); }
  };
  return (
    <>
      <Group title={words.botTitle} className="bot-skills" note={words.botNote}
        action={<span className="settings-group-action"><span className="settings-hint" aria-label={words.botCount(me.special.length, view.max)}>{words.botCount(me.special.length, view.max)}</span></span>}>
        <Row label={words.sharedByAll} hint={shared.length ? shared.join(", ") : words.sharedByAllNone}>
          {onOpenSkills && <button type="button" className="settings-link" onClick={onOpenSkills}>{words.editShared}</button>}
        </Row>
        {choices.length === 0 && <Row label={words.noneToGive} />}
      </Group>
      {groupSkills(choices).map((group) => (
        <Group key={group.category} title={words.categories[group.category]} className="bot-skills-category">
          {group.skills.map((skill) => (
            <Row key={skill.name} className={special.has(skill.name) ? "own" : undefined}
              label={<>{skill.name}{skill.missing && <span className="settings-tag">{words.missing}</span>}</>}
              hint={skill.missing ? undefined : <>{skill.description && <div>{skill.description}</div>}<div>{skill.where}</div></>}>
              <Kept fresh={answer.fresh} failed={answer.failed}>
                <input type="checkbox" role="switch" aria-label={words.botToggle(skill.name)} checked={special.has(skill.name)}
                  disabled={busy || (!special.has(skill.name) && full)} onChange={(event) => void give(skill.name, event.target.checked)} />
              </Kept>
            </Row>
          ))}
        </Group>
      ))}
      {full && <p className="settings-hint">{words.botFull}</p>}
    </>
  );
}
