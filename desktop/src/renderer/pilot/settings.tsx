import { Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  pilotComposerEngines, pilotEfforts, pilotModelId, pilotPermissionModes, type PilotBridge, type PilotInput,
  type PilotMachine, type PilotPlugin, type PilotSnapshot, type PilotWorkerDefaultsPatch,
} from "../../contract/pilot";
import { surfaceCatalog, type SurfaceCatalog } from "../../contract/pilot-surfaces";
import { failure, useWrite } from "./actions";
import type { PilotModel } from "./model";
import { Icon, type IconName } from "../icons";
import { EFFORTS, effortOptions, Group, Row, SelectSetting } from "../settings-controls";
import { EngineMark, EngineOptions, effortLabel, engineNames, localEfforts, useEngineModels } from "./composer";
import { chatSurface, eventSurface, noCursor, routinesSurface, useSurfacePages, type SurfaceConnection } from "./surface-data";
import type { ComposerDefaults } from "./preferences";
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

const themeOptions = [{ id: "light", label: "淺色" }, { id: "dark", label: "深色" }] as const;
const themeOf = (value: string | null): Theme => value === "light" ? "light" : "dark";
const updateActions = [
  { id: "pilotReloadUi", label: "重新載入畫面", icon: "refresh" },
  { id: "pilotRestartCore", label: "重啟本機 Core", icon: "uturn" },
  { id: "pilotRestartApp", label: "重啟 App", icon: "stop" },
] as const;

type SearchRow = { id: string; terms: string; content: ReactNode };
type SettingsCard = { title: string; rows: SearchRow[]; action?: ReactNode; note?: ReactNode };
type SettingsPage = { title: string; cards: SettingsCard[] };

function settingRow(label: string, value: ReactNode, searchable = ""): SearchRow {
  return { id: label, terms: label + " " + searchable, content: <Row label={label}>{value}</Row> };
}

function SurfaceGrant({ projectId, row, enabled }: {
  projectId: string; row: SurfaceCatalog[number]; enabled: boolean;
}) {
  const { revision, surfaceId: pluginId, granted, title } = row;
  const write = useWrite(`surface-grant:${projectId}:${pluginId}:${revision}`);
  const retry = write.pending?.type === "surfaceGrant" && !write.busy;
  const label = retry ? `重試 ${title} 的授權變更` : `${granted ? "撤銷" : "授予"} ${title} 的 Surface 授權`;
  return <Row label={title} hint={write.error && <span role="alert">{failure(write.error)}</span>}>
    <button type="button" className="pilot-grant" role="switch" aria-checked={granted}
      aria-label={title + " 的 Surface 授權"} title={label} disabled={!enabled || !revision || write.busy}
      onClick={() => {
        if (revision) void write.run(() => ({ type: "surfaceGrant", id: projectId, pluginId,
          revision, surfaceGranted: !granted }));
      }}>
      {retry && <Icon name="refresh" size={10} />}
    </button>
  </Row>;
}

function useGrantCard(projectId: string | undefined, connection: SurfaceConnection): SettingsCard {
  const enabled = !!projectId && connection.online;
  const request = useCallback(() => ({ type: "surfaceCatalog", id: projectId ?? "" }) satisfies PilotInput, [projectId]);
  const catalog = useSurfacePages(surfaceCatalog, request, noCursor, { ...connection, online: enabled });
  const rows = (catalog.pages[0] ?? []).filter(({ surfaceId }) =>
    ![chatSurface, eventSurface, routinesSurface].includes(surfaceId));
  return {
    title: "專案 Surface 授權",
    rows: projectId ? rows.map((row) => ({
      id: row.surfaceId,
      terms: row.title + " " + row.surfaceId,
      content: <SurfaceGrant key={projectId} projectId={projectId} row={row} enabled={enabled && !catalog.loading && !catalog.error} />,
    })) : [],
    action: catalog.error && <SettingsAction label="重新載入 Surface 授權" icon="refresh"
      disabled={!enabled || catalog.loading} onClick={catalog.retry} />,
    note: !projectId ? "請先選取專案。" : !enabled ? "Surface 授權需要可用的 Core 連線。"
      : catalog.error ? <span role="alert">{failure(catalog.error)}</span>
      : !rows.length ? (catalog.pages.length ? "沒有可授權的 Surface。" : "載入 Surface…") : undefined,
  };
}

function SettingsAction({ label, icon, disabled, onClick }: {
  label: string; icon: IconName; disabled?: boolean; onClick(): void;
}) {
  return <button type="button" className="bar-icon" aria-label={label} title={label} disabled={disabled}
    onClick={onClick}><Icon name={icon} size={14} /></button>;
}

type MachineStatus = Readonly<Pick<PilotModel, "get" | "listen">>;
function MachineRow({ machine, status, current }: { machine: PilotMachine; status: MachineStatus; current: boolean }) {
  const { online } = useSyncExternalStore(status.listen, status.get);
  return <Row label={<span aria-current={current ? "true" : undefined}>{machine.label}</span>}>
    <span className="strip-status" data-online={online}><i />{online ? "已連線" : "未連線"}</span>
  </Row>;
}

const updatesPage = "更新與開發者";
const machineHere = (machines: readonly PilotMachine[], id: string) => machines.find((machine) => machine.id === id)?.label ?? id;

const engines = pilotComposerEngines.map((id) => ({ id, label: engineNames[id] }));

function DefaultModel({ defaults, change, online }: {
  defaults: ComposerDefaults; change(value: ComposerDefaults): void; online: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { engine, model, effort } = defaults;
  const label = effortLabel(effort);
  if (!engine) return <span className="settings-hint">由 Core 決定</span>;
  return <details className="pilot-default-model" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary aria-label="預設模型與推理強度">
      <span>{model?.name ?? "預設模型"}{label && " · " + label}</span><Icon name="chevronDown" size={11} />
    </summary>
    {open && <EngineOptions key={engine} engine={engine} choice={defaults} online={online}
      choose={(choice) => change({ engine, ...choice })} />}
  </details>;
}

const permissionWords = { ask: "每次詢問", "workspace-write": "可寫入工作區", full: "完全存取" } as const;
const permissionOptions = pilotPermissionModes.map((id) => ({ id, label: permissionWords[id] }));

/** The project's permission mode (Core PATCH /api/bots/:id through `projectSettings`); main and Maintainer keep theirs. */
function usePermissionCard(snapshot: PilotSnapshot | undefined, online: boolean): SettingsCard {
  const project = snapshot?.project;
  const mode = project?.permissionMode;
  const editable = !!project && project.role !== "main" && project.role !== "maintainer" && mode !== undefined;
  const write = useWrite("project-settings:" + project?.id);
  const pending = write.pending?.type === "projectSettings" ? write.pending : undefined;
  const disabled = !online || !editable || write.busy || !!pending;
  const rows: SearchRow[] = project && editable ? [settingRow("權限模式", <span className="select-compact">
    <SelectSetting label="專案權限模式" options={permissionOptions} value={mode ?? null} disabled={disabled} onChange={(value) => {
      const next = pilotPermissionModes.find((id) => id === value);
      if (next && next !== mode && !disabled) void write.run(() => ({ type: "projectSettings", id: project.id, permissionMode: next }));
    }} />
    <Icon name="chevronDown" size={11} />
  </span>, "permission ask workspace-write full " + permissionOptions.map(({ label }) => label).join(" "))] : [];
  return {
    title: "專案權限模式",
    rows,
    action: pending && !write.busy && <SettingsAction label="重試權限模式" icon="refresh"
      disabled={!online} onClick={() => void write.run(() => pending)} />,
    note: write.error ? <span role="alert">{failure(write.error)}</span>
      : !project ? "請先選取專案。"
      : project.role === "main" || project.role === "maintainer" ? "主 Bot 與 Maintainer 的權限模式不在這裡調整。"
      : mode === undefined ? "這個 Core 沒有提供權限模式。"
      : mode === "full" ? <span className="permission-full">完全存取：Worker 不經詢問即可執行指令並寫入任何檔案。</span>
      : mode === "ask" ? "每個需要權限的動作都會先詢問你。" : "Worker 可直接寫入專案資料夾，其他動作會先詢問。",
  };
}

const customWorkerModel = {
  check: (value: string) => pilotModelId.safeParse(value).success,
  placeholder: "模型 ID",
  invalid: "模型 ID 格式不正確。",
};

function useWorkerDefaultsCard(snapshot: PilotSnapshot | undefined, online: boolean, visible: boolean): SettingsCard {
  const project = snapshot?.project;
  const { defaultWorkerEngine: engine, defaultWorkerModel: model, defaultWorkerEffort: effort } = project ?? {};
  const enabled = online && project?.role === "project" && engine !== undefined;
  const write = useWrite("worker-defaults:" + project?.id);
  const pending = write.pending?.type === "workerDefaults" ? write.pending : undefined;
  const disabled = !enabled || write.busy || !!pending;
  const engineId = pilotComposerEngines.find((id) => id === engine);
  const { rows: models } = useEngineModels(engineId, enabled && visible);
  const selectedModel = models?.find(({ id }) => id === model);
  const efforts = engineId ? effortOptions(engineId) : EFFORTS;
  const supportedEfforts = selectedModel ? efforts.filter(({ id }) => selectedModel.efforts.includes(id)) : efforts;
  function save(patch: PilotWorkerDefaultsPatch) {
    if (!disabled && project) void write.run(() => ({ type: "workerDefaults", id: project.id, patch }));
  }
  const rows: SearchRow[] = [];
  if (engine !== undefined && project?.role === "project") rows.push(
    settingRow("Worker 引擎", <span className="select-compact pilot-default-engine">
      {engine && <EngineMark engine={engine} />}
      <SelectSetting label="Worker 引擎" options={engines} value={engine} blank="由 Core 決定" disabled={disabled}
        onChange={(id) => save({ defaultWorkerEngine: pilotComposerEngines.find((value) => value === id) ?? null,
          defaultWorkerModel: null, defaultWorkerEffort: null })} />
      <Icon name="chevronDown" size={11} />
    </span>),
    settingRow("Worker 模型", <SelectSetting label="Worker 模型" value={model ?? null} blank="引擎預設"
      disabled={disabled || engine === "mock"} custom={customWorkerModel}
      options={(models ?? []).map(({ id, name }) => ({ id, label: name }))}
      onChange={(id) => {
        const next = models?.find((row) => row.id === id);
        save({ defaultWorkerModel: id,
          ...(effort && next && !next.efforts.includes(effort) && { defaultWorkerEffort: null }) });
      }} />, selectedModel?.name ?? model ?? undefined),
    settingRow("Worker 推理強度", <SelectSetting label="Worker 推理強度" options={localEfforts(supportedEfforts)}
      value={effort ?? null} blank="引擎預設" disabled={disabled || engine === "mock"}
      onChange={(value) => save({ defaultWorkerEffort: value === null ? null : pilotEfforts.parse(value) })} />),
  );
  return {
    title: "專案 Worker",
    rows,
    action: pending && !write.busy && <SettingsAction label="重試 Worker 預設值" icon="refresh"
      disabled={!enabled} onClick={() => void write.run(() => pending)} />,
    note: write.error ? <span role="alert">{failure(write.error)}</span>
      : !rows.length ? (project ? "這個 Bot 沒有 Worker 預設值。" : "請先選取專案。") : undefined,
  };
}

export function PilotSettings({ close, theme, changeTheme, projectId, projectName, online, connection, machines, statusFor, machineId,
  bridge, canRestartCore, plugins, reload, defaults, changeDefaults, snapshot }: ReturnType<typeof usePilotTheme> & {
  close(): void; projectId?: string; projectName?: string; online: boolean; connection: SurfaceConnection;
  machines: readonly PilotMachine[]; statusFor(id: string): MachineStatus; machineId: string;
  bridge: Pick<PilotBridge, "pilotReloadUi" | "pilotRestartCore" | "pilotRestartApp">; canRestartCore: boolean;
  plugins: readonly PilotPlugin[]; reload: { run(): Promise<void>; busy: boolean; message: string };
  defaults: ComposerDefaults; changeDefaults(value: ComposerDefaults): void; snapshot?: PilotSnapshot;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const [section, setSection] = useState("一般");
  const [search, setSearch] = useState("");
  const [confirmRestart, setConfirmRestart] = useState(false);
  const { run, busy, error, clearError } = usePilotUpdates(bridge);
  const grants = useGrantCard(projectId, connection);
  const permission = usePermissionCard(snapshot, online);
  const projectWorkers = useWorkerDefaultsCard(snapshot, online, section === "模型與 Worker" || !!search.trim());
  const [defaultsError, setDefaultsError] = useState(false);
  function saveDefaults(value: ComposerDefaults) {
    try {
      changeDefaults(value);
      setDefaultsError(false);
    } catch {
      setDefaultsError(true);
    }
  }
  useEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const machineLabel = machineHere(machines, machineId);
  const count = (status: string) => snapshot?.workers.filter((worker) => worker.status === status).length ?? "—";
  const groups: { title: string; pages: SettingsPage[] }[] = [
    { title: "應用程式", pages: [
      { title: "一般", cards: [{ title: "Pilot", rows: [
        settingRow("目前專案", projectName ?? "—", projectName),
        settingRow("目前機器", machineLabel, machineLabel),
      ] }, { title: "專案狀態", rows: [
        settingRow("執行中的 Worker", count("running"), "running workers"),
        settingRow("排隊中的 Worker", count("queued"), "queued workers"),
      ] }] },
      { title: "外觀", cards: [{ title: "主題", rows: [
        settingRow("色彩主題", <span className="select-compact">
          <SelectSetting label="色彩主題" options={themeOptions} value={theme} onChange={(value) => changeTheme(themeOf(value))} />
          <Icon name="chevronDown" size={11} />
        </span>, "淺色 深色 theme light dark"),
      ] }] },
    ] },
    { title: "Bot", pages: [
      { title: "模型與 Worker", cards: [
        { title: "對話框預設", rows: [
          settingRow("引擎", <span className="select-compact pilot-default-engine">
            {defaults.engine && <EngineMark engine={defaults.engine} />}
            <SelectSetting label="預設引擎" options={engines} value={defaults.engine ?? null} blank="由 Core 決定"
              onChange={(id) => saveDefaults({ engine: pilotComposerEngines.find((engine) => engine === id) })} />
            <Icon name="chevronDown" size={11} />
          </span>, engines.map(({ label }) => label).join(" ")),
          settingRow("模型與推理強度", <DefaultModel defaults={defaults} online={online} change={saveDefaults} />, defaults.model?.name),
        ], note: defaultsError && <span role="alert">無法儲存預設模型設定。</span> },
        projectWorkers,
      ] },
      { title: "權限", cards: [permission, grants] },
    ] },
    { title: "連線", pages: [
      { title: "機器", cards: [{ title: "已設定的機器", rows: machines.map((machine) => ({
        id: machine.id, terms: machine.label + " " + machine.id,
        content: <MachineRow machine={machine} status={statusFor(machine.id)} current={machine.id === machineId} />,
      })) }] },
      { title: "外掛", cards: [{
        title: "已安裝外掛",
        action: <SettingsAction label="重新載入外掛" icon="refresh" disabled={!online || reload.busy}
          onClick={() => void reload.run()} />,
        note: reload.message ? <span role="status">{reload.message}</span>
          : !online ? "外掛清單需要 Core 連線。" : !plugins.length ? "沒有已載入的外掛。" : undefined,
        rows: plugins.map(({ pluginId, revision, version }) => ({
          id: pluginId, terms: [pluginId, version, revision].join(" "),
          content: <Row label={pluginId}><span className="pilot-setting-version">{version ?? revision}</span></Row>,
        })),
      }] },
    ] },
    { title: "進階", pages: [
      { title: updatesPage, cards: [{
        title: "Pilot 更新",
        rows: updateActions.filter(({ id }) => id !== "pilotRestartCore" || canRestartCore).map(({ id, label, icon }) =>
          settingRow(label, <SettingsAction label={label} icon={icon} disabled={!!busy || confirmRestart} onClick={() => {
            if (id === "pilotRestartApp") { clearError(); setConfirmRestart(true); }
            else void run(id);
          }} />)),
        note: busy === "pilotRestartCore" ? <span role="status">正在重啟本機 Core…</span> : undefined,
      }] },
    ] },
  ];

  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (text: string) => words.every((word) => text.toLowerCase().includes(word));
  const visible = groups.map(({ title, pages }) => ({
    title, pages: pages.map((page) => ({
      ...page,
      cards: page.cards.map((card) => {
        const prefix = [title, page.title, card.title].join(" ");
        return { ...card, matches: matches(prefix), rows: card.rows.filter(({ terms }) => matches(prefix + " " + terms)) };
      }).filter((card) => card.matches || card.rows.length > 0),
    })).filter((page) => page.cards.length > 0),
  })).filter((group) => group.pages.length > 0);
  const pages = visible.flatMap((group) => group.pages);
  const current = pages.find((page) => page.title === section) ?? pages[0];

  return <dialog ref={modal} className="pilot-settings" aria-label="設定"
    onCancel={(event) => { event.preventDefault(); close(); }}
    onKeyDown={(event) => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); close(); }
    }}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="pilot-settings-layout">
      <nav className="settings-side" aria-label="設定分類">
        <input className="settings-search" type="search" autoFocus placeholder="搜尋設定" aria-label="搜尋設定"
          value={search} onChange={(event) => setSearch(event.target.value)} />
        {visible.map((group) => <div key={group.title} className="settings-nav-group" role="group" aria-label={group.title}>
          <div className="settings-nav-title">{group.title}</div>
          {group.pages.map((page) => <button key={page.title} type="button" className="settings-tab"
            aria-current={current?.title === page.title ? "page" : undefined}
            onClick={() => setSection(page.title)}>{page.title}</button>)}
        </div>)}
      </nav>
      <section className="settings-main" aria-labelledby="pilot-settings-title">
        <header className="settings-header">
          <h2 id="pilot-settings-title">{current?.title ?? "沒有符合的設定"}</h2>
          <button type="button" className="settings-done" onClick={close}>完成</button>
        </header>
        <div className="settings-body" key={current?.title}>
          {current?.cards.map((card) => card.rows.length
            ? <Group key={card.title} title={card.title} action={card.action} note={card.note}>
              {card.rows.map(({ id, content }) => <Fragment key={id}>{content}</Fragment>)}
            </Group>
            : <Group key={card.title} title={card.title} action={card.action}>
              <Row label={card.note} />
            </Group>)}
          {current?.title === updatesPage && confirmRestart && <Group title="重啟 App">
            <Row label="重啟 App 會中斷本機執行中的工作。">
              <button type="button" className="soft-button" disabled={!!busy}
                onClick={() => { setConfirmRestart(false); clearError(); }}>取消</button>
              <button type="button" className="primary-button" disabled={!!busy} onClick={() => void run("pilotRestartApp")}>
                {busy ? "正在重啟…" : "確認重啟"}
              </button>
            </Row>
          </Group>}
          {current?.title === updatesPage && error && <p className="error" role="alert">{error}</p>}
        </div>
      </section>
    </div>
  </dialog>;
}
