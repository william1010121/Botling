import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PilotBridge, PilotInput, PilotMachine } from "../../contract/pilot";
import { surfaceCatalog, type SurfaceCatalog } from "../../contract/pilot-surfaces";
import { ErrorText, useWrite } from "./actions";
import type { PilotModel } from "./model";
import { Icon } from "../icons";
import { chatSurface, eventSurface, noCursor, routinesSurface, useSurfacePages, type SurfaceConnection } from "./surface-data";
import { usePilotUpdates } from "./updates";

type Theme = "light" | "dark";
const themeKey = "pilot-theme";

export function usePilotTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    const stored = localStorage.getItem(themeKey);
    if (stored === "light" || stored === "dark") return stored;
    return matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  });
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  function changeTheme(value: Theme) {
    setTheme(value);
    localStorage.setItem(themeKey, value);
  }
  return { theme, changeTheme };
}

function SurfaceGrant({ projectId, row, enabled }: {
  projectId: string; row: SurfaceCatalog[number]; enabled: boolean;
}) {
  const { revision, surfaceId: pluginId, granted, title } = row;
  const write = useWrite(`surface-grant:${projectId}:${pluginId}:${revision}`);
  const pending = write.pending?.type === "surfaceGrant" ? write.pending : undefined;
  const label = pending ? `重試 ${title} 的授權變更` : `${granted ? "撤銷" : "授予"} ${title} 的 Surface 授權`;
  return <li>
    <div className="pilot-settings-row">
      <span>{title}</span>
      <button type="button" className="bar-icon pilot-grant" role="switch" aria-checked={granted}
        aria-label={title + " 的 Surface 授權"} title={label} disabled={!enabled || !revision || write.busy}
        onClick={() => {
          if (revision) void write.run(() => ({ type: "surfaceGrant", id: projectId, pluginId,
            revision, surfaceGranted: !granted }));
        }}>
        <Icon name={pending && !write.busy ? "refresh" : granted ? "check" : "plus"} size={14} />
      </button>
    </div>
    <ErrorText status={write.error} />
  </li>;
}

function SurfaceGrants({ projectId, connection }: { projectId: string; connection: SurfaceConnection }) {
  const request = useCallback(() => ({ type: "surfaceCatalog", id: projectId }) satisfies PilotInput, [projectId]);
  const catalog = useSurfacePages(surfaceCatalog, request, noCursor, connection);
  const rows = (catalog.pages[0] ?? []).filter(({ surfaceId }) =>
    ![chatSurface, eventSurface, routinesSurface].includes(surfaceId));
  return <>
    {!connection.online && <small>Surface 授權需要本機 Core 連線。</small>}
    {catalog.error && <div className="pilot-settings-row">
      <ErrorText status={catalog.error} />
      <button type="button" className="bar-icon" aria-label="重新載入 Surface 授權" title="重新載入 Surface 授權"
        disabled={!connection.online || catalog.loading} onClick={catalog.retry}><Icon name="refresh" size={14} /></button>
    </div>}
    {rows.length ? <ul>{rows.map((row) => <SurfaceGrant key={row.surfaceId} projectId={projectId}
      row={row} enabled={connection.online && !catalog.loading && !catalog.error} />)}</ul>
      : connection.online && !catalog.error && <small>{catalog.pages.length ? "沒有可授權的 Surface。" : "載入 Surface…"}</small>}
  </>;
}

type MachineStatus = Readonly<Pick<PilotModel, "get" | "listen">>;
function MachineRow({ machine, status, current }: { machine: PilotMachine; status: MachineStatus; current: boolean }) {
  const { online } = useSyncExternalStore(status.listen, status.get);
  return <li className="pilot-settings-row" aria-current={current ? "true" : undefined}>
    <span>{machine.label}</span>
    <span className="strip-status" data-online={online}><i />{online ? "已連線" : "未連線"}</span>
  </li>;
}

export function PilotSettings({ close, theme, changeTheme, projectId, connection, machines, statusFor, machineId,
  bridge, canRestartCore }: ReturnType<typeof usePilotTheme> & {
  close(): void; projectId?: string; connection: SurfaceConnection;
  machines: readonly PilotMachine[]; statusFor(id: string): MachineStatus; machineId: string;
  bridge: Pick<PilotBridge, "pilotReloadUi" | "pilotRestartCore" | "pilotRestartApp">; canRestartCore: boolean;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const { run, busy, error } = usePilotUpdates(bridge);
  useEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return <dialog ref={modal} className="pilot-settings" aria-labelledby="pilot-settings-title"
    onCancel={(event) => { event.preventDefault(); close(); }}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="pilot-settings-body">
      <header><Icon name="gear" size={16} /><h2 id="pilot-settings-title">Pilot 設定</h2><span className="grow" />
        <button type="button" className="bar-icon" aria-label="關閉設定" title="關閉設定" onClick={close}>
          <Icon name="xmark" size={15} /></button>
      </header>
      <section aria-labelledby="pilot-appearance">
        <h3 id="pilot-appearance">外觀</h3>
        <div className="pilot-settings-row">
          <label htmlFor="pilot-theme">主題</label>
          <span className="select-compact">
            <select id="pilot-theme" value={theme} onChange={(event) =>
              changeTheme(event.target.value === "light" ? "light" : "dark")}>
              <option value="light">淺色</option><option value="dark">深色</option>
            </select><Icon name="chevronDown" size={11} />
          </span>
        </div>
      </section>
      <section aria-labelledby="pilot-grants">
        <h3 id="pilot-grants">本專案外掛與 Surface 授權</h3>
        {projectId ? <SurfaceGrants key={projectId} projectId={projectId} connection={connection} /> : <small>請先選取專案。</small>}
      </section>
      <section aria-labelledby="pilot-machines">
        <h3 id="pilot-machines">連線與多機器</h3>
        <ul>{machines.map((machine) => <MachineRow key={machine.id} machine={machine}
          status={statusFor(machine.id)} current={machine.id === machineId} />)}</ul>
        <div className="pilot-settings-row">
          <span>本機熱更新</span>
          <span className="pilot-settings-shortcuts">
            <button type="button" className="bar-icon" aria-label="重新載入畫面" title="重新載入畫面"
              disabled={!!busy} onClick={() => void run("pilotReloadUi")}><Icon name="refresh" size={14} /></button>
            {canRestartCore && <button type="button" className="bar-icon" aria-label="重啟本機 Core" title="重啟本機 Core"
              disabled={!!busy} onClick={() => void run("pilotRestartCore")}><Icon name="uturn" size={14} /></button>}
          </span>
        </div>
        {busy === "pilotRestartCore" && <small role="status">正在重啟本機 Core…</small>}
        {error && <p className="error" role="alert">{error}</p>}
      </section>
    </div>
  </dialog>;
}
