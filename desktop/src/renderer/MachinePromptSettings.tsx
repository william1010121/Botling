// Settings → Machine prompt: the user's own instructions for one machine (this one, or an SSH satellite), given to every
// bot and worker that runs there. Reads `machinePrompts.get`, saves with `machinePrompts.set`. An unsaved text is kept
// (per machine, in this window's local storage) across pages, closing Settings and a reload, and is marked as unsaved.
import React, { useEffect, useRef, useState } from "react";
import { MACHINE_PROMPT_MAX, type MachinePromptsView } from "../contract/machine-prompts";
import type { SatelliteView } from "../contract/satellites";
import type { Client } from "./client";
import { Icon } from "./icons";
import { Group, Row, why } from "./settings-controls";

/** All the page asks of the window's client (narrow, so a fixture can stand in for it). */
export type MachinePromptClient = Pick<Client, "request">;

const t = (lang: "en" | "zh-Hant", en: string, zh: string) => (lang === "zh-Hant" ? zh : en);
/** "" is this machine. */
const draftKey = (machine: string) => `botling.machinePromptDraft.${machine || "local"}`;
const keptDraft = (machine: string): string | null => { try { return window.localStorage.getItem(draftKey(machine)); } catch { return null; } };
const keepDraft = (machine: string, text: string | null) => {
  try {
    if (text === null) window.localStorage.removeItem(draftKey(machine));
    else window.localStorage.setItem(draftKey(machine), text);
  } catch { /* no storage: the draft lasts while the page does */ }
};

export function MachinePromptSettings({ client, lang, satellitesOn }: { client: MachinePromptClient; lang: "en" | "zh-Hant"; satellitesOn: boolean }) {
  const [view, setView] = useState<MachinePromptsView | null>(null);
  const [satellites, setSatellites] = useState<Pick<SatelliteView, "id" | "name">[]>([]);
  const [machine, setMachine] = useState("");
  /** Typed here and not saved; a key that is absent shows the draft kept from before, if any. */
  const [drafts, setDrafts] = useState<Record<string, string | null>>({});
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const taken = useRef(false);
  useEffect(() => {
    let live = true;
    void client.request({ type: "machinePrompts.get" }).then(
      (value) => { if (live) setView(value as MachinePromptsView); },
      (failure) => { if (live) setLoadProblem(why(failure)); });
    if (satellitesOn) void client.request({ type: "satellites.list" }).then(
      (value) => { if (live) setSatellites((value as { satellites: SatelliteView[] }).satellites); },
      (failure) => { if (live) setLoadProblem(why(failure)); });
    return () => { live = false; };
  }, [client, satellitesOn]);

  const savedOf = (id: string) => (id ? view?.satellites[id] : view?.local) ?? "";
  const draftOf = (id: string) => (id in drafts ? drafts[id]! : keptDraft(id));
  const unsaved = (id: string) => { const draft = draftOf(id); return view !== null && draft !== null && draft.trim() !== savedOf(id); };
  const text = draftOf(machine) ?? savedOf(machine);
  const length = text.trim().length;
  const over = length > MACHINE_PROMPT_MAX;
  const dirty = unsaved(machine);

  const edit = (value: string) => {
    setDrafts((all) => ({ ...all, [machine]: value }));
    keepDraft(machine, value.trim() === savedOf(machine) ? null : value);
    setProblems(({ [machine]: _, ...rest }) => rest);
  };
  const discard = () => {
    setDrafts((all) => ({ ...all, [machine]: null }));
    keepDraft(machine, null);
    setProblems(({ [machine]: _, ...rest }) => rest);
  };
  const save = async () => {
    if (taken.current || !dirty || over) return;
    taken.current = true;
    setSaving(true);
    const id = machine, sent = text;
    setProblems(({ [id]: _, ...rest }) => rest);
    try {
      const next = await client.request({ type: "machinePrompts.set", ...(id ? { satelliteId: id } : {}), text: sent }) as MachinePromptsView;
      setView(next);
      // Typed on while it was being saved: that stays as the unsaved text.
      setDrafts((all) => {
        const now = id in all ? all[id] : keptDraft(id);
        if (now !== sent) return all;
        keepDraft(id, null);
        return { ...all, [id]: null };
      });
    } catch (failure) {
      setProblems((all) => ({ ...all, [id]: why(failure) }));
    } finally {
      taken.current = false;
      setSaving(false);
    }
  };

  const machines = [{ id: "", name: t(lang, "This Mac", "這台 Mac") }, ...satellites.map(({ id, name }) => ({ id, name }))];
  const label = t(lang, "Machine prompt", "機器提示詞");
  const saveTitle = t(lang, "Save", "儲存");
  const discardTitle = t(lang, "Discard the unsaved changes", "捨棄未儲存的修改");
  return (
    <Group title={label} className="machine-prompt-group"
      note={machine
        ? t(lang, "Given to workers on this satellite. Applies from the next task or follow-up message sent to it.", "給這台衛星機上的工作者。下一次交辦工作或追加訊息起生效。")
        : t(lang, "Given to every bot and worker on this Mac. New workers get it at once; bots from their next message once idle (Claude bots start a new session).",
          "給這台 Mac 上的每個 bot 與工作者。新開的工作者立即套用；bot 閒下來後的下一則訊息起套用（Claude bot 會換新 session）。")}>
      {machines.length > 1 && <Row label={t(lang, "Machine", "機器")}>
        <select aria-label={t(lang, "Machine", "機器")} value={machine} onChange={(event) => setMachine(event.target.value)}>
          {machines.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}{unsaved(entry.id) ? " •" : ""}</option>)}
        </select>
      </Row>}
      <div className="settings-prompt machine-prompt">
        <textarea aria-label={label} rows={10} spellCheck={false} disabled={view === null} value={text}
          placeholder={view === null ? (loadProblem ? "" : t(lang, "Loading…", "載入中…")) : t(lang, "Nothing is added while this is empty.", "留空時不會加入任何內容。")}
          onChange={(event) => edit(event.target.value)}
          // Escape that ends an input method's composition must not also close Settings.
          onKeyDown={(event) => { if (event.key === "Escape" && event.nativeEvent.isComposing) event.stopPropagation(); }} />
        <div className="machine-prompt-foot">
          <span className={`settings-hint${over ? " over" : ""}`}>{length} / {MACHINE_PROMPT_MAX}</span>
          {dirty && <span className="settings-hint machine-prompt-unsaved" role="status">{t(lang, "Unsaved", "未儲存")}</span>}
          <span className="machine-prompt-actions">
            {dirty && <button type="button" className="satellite-icon-button" title={discardTitle} aria-label={discardTitle}
              disabled={saving} onClick={discard}><Icon name="uturn" size={13} /></button>}
            <button type="button" className={`satellite-icon-button${dirty && !over ? " primary" : ""}`} title={saveTitle} aria-label={saveTitle}
              disabled={!dirty || over || saving} onClick={() => void save()}><Icon name="check" size={13} /></button>
          </span>
        </div>
        {over && <div className="settings-hint over" role="alert">{t(lang, `Too long: the limit is ${MACHINE_PROMPT_MAX} characters.`, `太長：上限是 ${MACHINE_PROMPT_MAX} 字。`)}</div>}
        {problems[machine] && <div className="settings-hint over" role="alert">{t(lang, "Not saved: ", "沒有儲存：")}{problems[machine]}</div>}
        {loadProblem && <div className="settings-hint over" role="alert">{loadProblem}</div>}
      </div>
    </Group>
  );
}
