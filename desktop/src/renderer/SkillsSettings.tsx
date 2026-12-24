// Settings › Skills: the skills the app can give a bot, in categories, and the shared list (the skills every bot has). A switch on a skill
// marks the shared list changed ("Pending"); the change applies by itself when no bot is running, and when one is the page asks: apply now
// (naming who runs), when idle, or cancel. The core does the work (skills-service.ts); this shows what it says. Which bot has which special
// skill is that bot's own settings (BotSkills in BotPanelSettings).
import { useEffect, useRef, useState } from "react";
import type { SkillsView } from "../contract";
import type { Client } from "./client";
import { Group, Row, Segmented, why } from "./settings-controls";
import { Kept, useLastAnswer } from "./last-answer";
import { SkillsLibrary } from "./SkillsLibrary";
import { canShare, groupSkills, isSkillsView, pendingCounts, runningNames, sharedOn } from "./skills-model";
import { skillsWords } from "./skills-text";

export function SkillsSettings({ client, lang }: { client: Client; lang: string | null }) {
  const words = skillsWords(lang);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // All skills (what each is, where it comes from, who loads it) opens first; the Shared list is where sharing is edited.
  const [tab, setTab] = useState<"all" | "shared">("all");
  // A toast is for what was applied while this page was open; closing it hides that one application.
  const [openedAt] = useState(() => Date.now());
  const [dismissed, setDismissed] = useState(0);
  // One request at a time from this page: a double tap or a retry never sends twice.
  const inFlight = useRef(false);

  // A page never draws an answer it cannot read (a client that answers every command alike): it says skills are unavailable instead.
  // The last view is drawn at once; its switches and buttons wait for this opening's own answer.
  const answer = useLastAnswer(client, "skills.view", () => client.request({ type: "skills.view" }), isSkillsView, { onError: () => setFailed(words.unavailable) });
  const { view, refresh } = answer;
  const waiting = view ? pendingCounts(view).any : false;
  // Edits wait for the bots and apply by themselves: look again while some are pending.
  useEffect(() => {
    if (!waiting) return;
    const poll = setInterval(() => void refresh(), 3_000);
    return () => clearInterval(poll);
  }, [waiting, refresh]);
  useEffect(() => { if (!waiting) setConfirming(false); }, [waiting]);

  const run = async (action: () => Promise<SkillsView>) => {
    if (!answer.fresh || inFlight.current) return;
    inFlight.current = true; setBusy(true); setFailed(null);
    answer.drop();
    try { if (!answer.take(await action())) { setFailed(words.unavailable); void refresh(); } }
    catch (failure) { setFailed(why(failure)); void refresh(); setConfirming(false); }
    finally { inFlight.current = false; setBusy(false); }
  };

  if (failed && !view) return <section className="settings-group" aria-label={words.title}><h3>{words.title}</h3><p className="settings-note">{failed}</p></section>;
  if (!view) return <p className="settings-note" role="status">{words.loading}</p>;
  const counts = pendingCounts(view);
  const done = view.lastApplied && view.lastApplied.at >= openedAt && view.lastApplied.at > dismissed ? view.lastApplied : null;
  const apply = (mode: "now" | "whenIdle" | "cancel") => run(() => client.request({ type: "skills.apply", mode, ...(mode === "now" ? { seen: view.running.map((bot) => bot.id) } : {}) }));
  const sharedNow = view.skills.filter((skill) => skill.source === "common" && skill.pending !== "remove").length;

  return (
    <>
      {failed && <p className="settings-problem" role="alert">{failed}</p>}
      <div className="skills-views"><Segmented label={words.lib.views} options={[{ id: "all", label: words.lib.all }, { id: "shared", label: words.lib.sharedList }] as const} value={tab} onChange={setTab} /></div>
      {counts.any && (
        <Group title={words.pendingTitle} className="skills-pending">
          <div className="settings-row" role="group" aria-label={words.pendingTitle}>
            <div className="settings-label">
              {words.pendingBody(counts.add, counts.remove)}
              {view.running.length > 0 && <div className="settings-hint">{words.runningNow(runningNames(view))}</div>}
              {view.pending.whenIdle && <div className="settings-hint" role="status">{words.waitingIdle}</div>}
            </div>
            <div className="settings-control">
              <Kept fresh={answer.fresh} failed={answer.failed}>
              {confirming
                ? <><button type="button" disabled={busy} onClick={() => void apply("now").then(() => setConfirming(false))}>{busy ? words.applying : words.applyConfirm}</button> <button type="button" disabled={busy} onClick={() => setConfirming(false)}>{words.back}</button></>
                : <>
                    <button type="button" disabled={busy} onClick={() => (view.running.length > 0 ? setConfirming(true) : void apply("now"))}>{words.applyNow}</button>{" "}
                    {!view.pending.whenIdle && view.running.length > 0 && <><button type="button" disabled={busy} onClick={() => void apply("whenIdle")}>{words.applyWhenIdle}</button>{" "}</>}
                    <button type="button" disabled={busy} onClick={() => void apply("cancel")}>{words.applyCancel}</button>
                  </>}
              </Kept>
            </div>
          </div>
        </Group>
      )}
      {tab === "all" && <SkillsLibrary view={view} lang={lang} />}
      {tab === "shared" && <>
      <p className="settings-note">{words.note}</p>
      {view.skills.length === 0 && <section className="settings-group"><div className="settings-card"><div className="settings-row"><div className="settings-label">{words.none}</div></div></div></section>}
      {groupSkills(view.skills).map((group) => (
        <Group key={group.category} title={words.categories[group.category]} className="skills-category">
          {group.skills.map((skill) => (
            <Row key={skill.name} className={skill.pending ? "own" : undefined}
              label={<>{skill.name}{skill.source === "plugin" && <span className="settings-tag">{words.pluginTag}</span>}{skill.pending && <span className="settings-tag">{words.pendingTag}</span>}</>}
              hint={<>{skill.description && <div>{skill.description}</div>}<div>{skill.pending ? (skill.pending === "add" ? words.pendingAdd : words.pendingRemove) : skill.where}</div></>}>
              {canShare(skill) && <Kept fresh={answer.fresh} failed={answer.failed}>
                {skill.pending && <><button type="button" className="settings-link" disabled={busy} onClick={() => void run(() => client.request({ type: "skills.common", skill: skill.name, op: "undo" }))}>{words.undo}</button>{" "}</>}
                <input type="checkbox" role="switch" aria-label={words.sharedToggle(skill.name)} checked={sharedOn(skill)} disabled={busy}
                  onChange={(event) => void run(() => client.request({ type: "skills.common", skill: skill.name, op: event.target.checked ? "add" : "remove" }))} />
              </Kept>}
            </Row>
          ))}
        </Group>
      ))}
      <p className="settings-hint" aria-live="polite">{words.shared}: {sharedNow}</p>
      </>}
      {done && (
        <div className="plugins-toast" role="status">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
          <span className="plugins-result">{words.toast(done.add.length, done.remove.length, done.bots)}{done.failed.length > 0 && ` ${words.toastFailed(done.failed.join(", "))}`}</span>
          <button type="button" className="settings-link" onClick={() => setDismissed(done.at)}>{words.dismiss}</button>
        </div>
      )}
    </>
  );
}
