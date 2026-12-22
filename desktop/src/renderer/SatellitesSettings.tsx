// Settings → Satellites (card R19, design P): the SSH satellites this Mac hands work to. Shown only while the
// experimental switch is on (Settings.tsx). Reads `satellites.list` (registry, setup runs, SSH and link status) and acts
// with `satellites.add / rename / setFolders / setup / retry / remove`; the alias picker is `satellites.aliases`.
// Every row has a line for its state (satellites-text.ts), and a refusal stays on the row that caused it (CS-14).
// Double press (L-007): an action key is taken synchronously before its request, so a second press sends nothing.
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { SatelliteSetupRunView, SatelliteStatusView, SatelliteView } from "../contract/satellites";
import type { Client } from "./client";
import { EngineMark, engineNames } from "./engine-mark";
import { Icon } from "./icons";
import { Group, Row, why } from "./settings-controls";
import { rowLine, type Lang, type Tone } from "./satellites-text";

/** All the page asks of the window's client (narrow, so a fixture can stand in for it). */
export type SatellitesClient = Pick<Client, "request">;
type ListResult = { satellites: SatelliteView[]; runs?: SatelliteSetupRunView[]; statuses?: SatelliteStatusView[] };
type FolderDraft = { key: number; id?: string; label: string; path: string };

const ENGINES = ["claude", "codex", "agy"] as const;
const POLL_RUNNING_MS = 1_500;
const POLL_IDLE_MS = 5_000;

const t = (lang: Lang, en: string, zh: string) => (lang === "zh-Hant" ? zh : en);

/** One action at a time per key: taken before the request, released after it (L-007, CS-11). */
function useOnce(onDone: () => void) {
  const taken = useRef(new Set<string>());
  const [, redraw] = useState(0);
  const run = useCallback(async (key: string, act: () => Promise<unknown>): Promise<boolean> => {
    if (taken.current.has(key)) return false;
    taken.current.add(key);
    redraw((n) => n + 1);
    try { await act(); return true; } finally {
      taken.current.delete(key);
      redraw((n) => n + 1);
      onDone();
    }
  }, [onDone]);
  return { run, busy: (key: string) => taken.current.has(key) };
}

export function SatellitesSettings({ client, lang }: { client: SatellitesClient; lang: Lang }) {
  const [data, setData] = useState<ListResult | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [rowProblem, setRowProblem] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const refresh = useCallback(() => {
    void client.request({ type: "satellites.list" }).then((value) => { setData(value as ListResult); setProblem(null); }, (failure) => setProblem(why(failure)));
  }, [client]);
  const once = useOnce(refresh);
  const running = (data?.runs ?? []).some((run) => run.phase === "running");
  useEffect(() => { refresh(); }, [refresh]);
  // Until R15's `srv:` rows carry these states, the page asks again: often while a setup runs, now and then otherwise.
  useEffect(() => {
    const timer = window.setInterval(refresh, running ? POLL_RUNNING_MS : POLL_IDLE_MS);
    return () => window.clearInterval(timer);
  }, [refresh, running]);
  const fail = (id: string, failure: unknown) => setRowProblem((all) => ({ ...all, [id]: why(failure) }));
  const clear = (id: string) => setRowProblem((all) => { const next = { ...all }; delete next[id]; return next; });
  const act = (id: string, verb: string, request: () => Promise<unknown>) => {
    clear(id);
    void once.run(`${verb}:${id}`, request).catch((failure) => fail(id, failure));
  };

  const satellites = data?.satellites ?? [];
  return (
    <>
      <Group title={t(lang, "Satellites", "衛星機")} className="satellites-group"
        action={<button type="button" className="satellite-icon-button" title={t(lang, "Add a satellite", "加入衛星機")} aria-label={t(lang, "Add a satellite", "加入衛星機")}
          aria-expanded={adding} onClick={() => setAdding(!adding)}><Icon name="plus" size={13} /></button>}
        note={<>{t(lang, "Handoffs to a satellite that is set up need no approval.", "交給已設定好的衛星機的工作不需要批准。")}{" "}
          {t(lang, "Linux machines only, reached by an alias in your ssh config.", "只支援 Linux，經由 ssh config 的別名連線。")}</>}>
        {!data && !problem && <Row label={<span role="status">{t(lang, "Loading…", "載入中…")}</span>} />}
        {data && satellites.length === 0 && <Row label={t(lang, "No satellites yet", "還沒有衛星機")}
          hint={t(lang, "Add one with + to run workers on another Linux machine over SSH.", "按 + 加入一台，透過 SSH 在另一台 Linux 機器上跑工作者。")} />}
        {satellites.map((satellite) => {
          const run = data?.runs?.find((entry) => entry.satelliteId === satellite.id);
          const status = data?.statuses?.find((entry) => entry.satelliteId === satellite.id);
          const line = rowLine(satellite, run, status, lang);
          const settingUp = run?.phase === "running" || once.busy(`setup:${satellite.id}`);
          const setupLabel = satellite.state === "ready" ? t(lang, "Update", "更新") : t(lang, "Set up", "設定");
          return (
            <React.Fragment key={satellite.id}>
              <Row className={`satellite-row tone-${line.tone}`}
                label={<>
                  <div className="satellite-name"><StatusDot tone={line.tone} />{satellite.name}<span className="settings-tag" title={t(lang, "SSH alias", "SSH 別名")}>{satellite.alias}</span></div>
                  <div className={`settings-hint satellite-line tone-${line.tone}`} role={line.tone === "error" ? "alert" : "status"}>{line.text}</div>
                  {line.command && <div className="satellite-command"><code>{line.command}</code>
                    <button type="button" className="satellite-icon-button" title={t(lang, "Copy the command", "複製指令")} aria-label={t(lang, "Copy the command", "複製指令")}
                      onClick={() => void navigator.clipboard?.writeText(line.command!)}><Icon name="copy" size={12} /></button></div>}
                  {satellite.folders.length > 0 && <div className="settings-hint satellite-folders" title={t(lang, "Allowed folders", "允許的資料夾")}>
                    {satellite.folders.map((folder) => <span key={folder.id}><b>{folder.label}</b> {folder.path}</span>)}</div>}
                  {rowProblem[satellite.id] && <div className="settings-hint satellite-line tone-error" role="alert">{rowProblem[satellite.id]}</div>}
                </>}>
                {satellite.state === "ready" && <EngineMarks status={status} lang={lang} />}
                {line.retry && <button type="button" className="satellite-icon-button" title={t(lang, "Retry", "重試")} aria-label={t(lang, "Retry", "重試")}
                  disabled={once.busy(`retry:${satellite.id}`)}
                  onClick={() => act(satellite.id, "retry", () => client.request({ type: "satellites.retry", satelliteId: satellite.id }))}><Icon name="uturn" size={13} /></button>}
                <button type="button" className="satellite-icon-button" title={setupLabel} aria-label={`${setupLabel} ${satellite.name}`} disabled={settingUp || satellite.corrupt === true}
                  onClick={() => act(satellite.id, "setup", () => client.request({ type: "satellites.setup", satelliteId: satellite.id }))}><Icon name="download" size={13} /></button>
                <button type="button" className="satellite-icon-button" title={t(lang, "Name and folders", "名稱與資料夾")} aria-label={t(lang, "Name and folders", "名稱與資料夾")}
                  aria-expanded={editing === satellite.id} onClick={() => setEditing(editing === satellite.id ? null : satellite.id)}><Icon name="sliders" size={13} /></button>
                <button type="button" className={`satellite-icon-button${confirmRemove === satellite.id ? " danger" : ""}`}
                  title={confirmRemove === satellite.id ? t(lang, "Click again to remove", "再按一次移除") : t(lang, "Remove", "移除")}
                  aria-label={confirmRemove === satellite.id ? t(lang, "Click again to remove", "再按一次移除") : `${t(lang, "Remove", "移除")} ${satellite.name}`}
                  disabled={once.busy(`remove:${satellite.id}`)}
                  onBlur={() => setConfirmRemove((current) => (current === satellite.id ? null : current))}
                  onClick={() => {
                    if (confirmRemove !== satellite.id) { setConfirmRemove(satellite.id); return; }
                    setConfirmRemove(null);
                    act(satellite.id, "remove", () => client.request({ type: "satellites.remove", satelliteId: satellite.id }));
                  }}><Icon name="trash" size={13} /></button>
              </Row>
              {editing === satellite.id && <SatelliteForm client={client} lang={lang} satellite={satellite} once={once}
                onDone={() => setEditing(null)} onProblem={(failure) => fail(satellite.id, failure)} />}
            </React.Fragment>
          );
        })}
      </Group>
      {problem && <p className="settings-problem" role="alert">{problem}</p>}
      {adding && <Group title={t(lang, "Add a satellite", "加入衛星機")}>
        <SatelliteForm client={client} lang={lang} once={once} onDone={() => setAdding(false)}
          onProblem={(failure, id) => (id ? fail(id, failure) : setProblem(why(failure)))} />
      </Group>}
    </>
  );
}

function StatusDot({ tone }: { tone: Tone }) {
  return <span className={`satellite-dot tone-${tone}`} aria-hidden="true" />;
}

/** The satellite's engines: bright when found and signed in there (its capabilities), dim otherwise (UI-01: marks, not text). */
function EngineMarks({ status, lang }: { status: SatelliteStatusView | undefined; lang: Lang }) {
  const link = status?.link ?? null;
  return (
    <span className="satellite-engines">
      {ENGINES.map((engine) => {
        const offered = link?.engines.includes(engine) ?? false;
        const title = link === null
          ? `${engineNames[engine]}: ${t(lang, "known once connected", "連線後才知道")}`
          : `${engineNames[engine]}: ${offered ? t(lang, "found and signed in", "已找到並已登入") : t(lang, "not found or not signed in", "未找到或未登入")}`;
        return <span key={engine} className={`satellite-engine${offered ? " on" : ""}`} title={title} aria-label={title} role="img"><EngineMark engine={engine} size={13} /></span>;
      })}
    </span>
  );
}

/** Add (alias, name, allowed folders) or edit (name, allowed folders). Folders are resolved on the satellite. */
function SatelliteForm({ client, lang, satellite, once, onDone, onProblem }: {
  client: SatellitesClient; lang: Lang; satellite?: SatelliteView; once: ReturnType<typeof useOnce>;
  onDone: () => void; onProblem: (failure: unknown, satelliteId?: string) => void;
}) {
  const [aliases, setAliases] = useState<string[] | null>(null);
  const [alias, setAlias] = useState("");
  const [name, setName] = useState(satellite?.name ?? "");
  const next = useRef(0);
  const [folders, setFolders] = useState<FolderDraft[]>(() => (satellite?.folders ?? []).map((folder) => ({ key: next.current++, id: folder.id, label: folder.label, path: folder.path })));
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (satellite) return;
    let live = true;
    void client.request({ type: "satellites.aliases" }).then(
      (value) => { if (live) setAliases((value as { aliases: string[] }).aliases); },
      (failure) => { if (live) { setAliases([]); setProblem(why(failure)); } });
    return () => { live = false; };
  }, [client, satellite]);
  const key = satellite ? `edit:${satellite.id}` : "add";
  const wanted = folders.filter((folder) => folder.label.trim() || folder.path.trim())
    .map((folder) => ({ ...(folder.id ? { id: folder.id } : {}), label: folder.label.trim(), path: folder.path.trim() }));
  const foldersChanged = JSON.stringify(wanted) !== JSON.stringify((satellite?.folders ?? []).map(({ id, label, path }) => ({ id, label, path })));
  const submit = async () => {
    setProblem(null);
    let id = satellite?.id;
    try {
      if (!satellite) {
        const added = await client.request({ type: "satellites.add", alias, ...(name.trim() ? { name: name.trim() } : {}) }) as { satellite: SatelliteView };
        id = added.satellite.id;
      } else if (name.trim() && name.trim() !== satellite.name) {
        await client.request({ type: "satellites.rename", satelliteId: satellite.id, name: name.trim() });
      }
      if (id && (satellite ? foldersChanged : wanted.length > 0)) {
        // Added but its folders refused (e.g. not reachable yet): the satellite stays; the refusal shows on its row.
        try { await client.request({ type: "satellites.setFolders", satelliteId: id, folders: wanted }); }
        catch (failure) { onProblem(failure, id); }
      }
      onDone();
    } catch (failure) {
      setProblem(why(failure));
    }
  };
  const busy = once.busy(key);
  return (
    <div className="satellite-form">
      {!satellite && <Row label={t(lang, "SSH alias", "SSH 別名")} hint={aliases?.length === 0 ? t(lang, "No Host entries in ~/.ssh/config.", "~/.ssh/config 裡沒有 Host 項目。") : undefined}>
        <select aria-label={t(lang, "SSH alias", "SSH 別名")} value={alias} disabled={!aliases?.length} onChange={(event) => setAlias(event.target.value)}>
          <option value="">{aliases === null ? t(lang, "Loading…", "載入中…") : t(lang, "Pick an alias…", "選擇別名…")}</option>
          {aliases?.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
        </select>
      </Row>}
      <Row label={t(lang, "Name", "名稱")} hint={t(lang, "One word; places read <name>/<folder>.", "一個字；位置寫作 <名稱>/<資料夾>。")}>
        <input type="text" aria-label={t(lang, "Name", "名稱")} placeholder={satellite?.name ?? (alias || t(lang, "same as the alias", "與別名相同"))}
          value={name} onChange={(event) => setName(event.target.value)} />
      </Row>
      <Row label={t(lang, "Allowed folders", "允許的資料夾")} hint={t(lang, "Workers start only in these folders on the satellite.", "工作者只會在衛星機上這些資料夾啟動。")}>
        <button type="button" className="satellite-icon-button" title={t(lang, "Add a folder", "加入資料夾")} aria-label={t(lang, "Add a folder", "加入資料夾")}
          onClick={() => setFolders((all) => [...all, { key: next.current++, label: "", path: "" }])}><Icon name="plus" size={13} /></button>
      </Row>
      {folders.map((folder) => (
        <div key={folder.key} className="settings-row satellite-folder-row">
          <div className="settings-control">
            <input type="text" className="satellite-folder-label" aria-label={t(lang, "Folder label", "資料夾標籤")} placeholder={t(lang, "label", "標籤")} value={folder.label}
              onChange={(event) => setFolders((all) => all.map((entry) => (entry.key === folder.key ? { ...entry, label: event.target.value } : entry)))} />
            <input type="text" className="satellite-folder-path" aria-label={t(lang, "Folder path on the satellite", "衛星機上的資料夾路徑")}
              placeholder="/home/you/project" value={folder.path}
              onChange={(event) => setFolders((all) => all.map((entry) => (entry.key === folder.key ? { ...entry, path: event.target.value } : entry)))} />
            <button type="button" className="satellite-icon-button" title={t(lang, "Remove the folder", "移除資料夾")} aria-label={t(lang, "Remove the folder", "移除資料夾")}
              onClick={() => setFolders((all) => all.filter((entry) => entry.key !== folder.key))}><Icon name="xmark" size={12} /></button>
          </div>
        </div>
      ))}
      {problem && <p className="settings-hint satellite-line tone-error" role="alert">{problem}</p>}
      <div className="settings-actions settings-actions-end satellite-form-actions">
        <button type="button" onClick={onDone}>{t(lang, "Cancel", "取消")}</button>
        <button type="button" className="settings-done" disabled={busy || (!satellite && !alias)} onClick={() => void once.run(key, submit)}>
          {satellite ? t(lang, "Save", "儲存") : t(lang, "Add", "加入")}</button>
      </div>
    </div>
  );
}
