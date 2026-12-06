import { Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  pilotComposerEngines, pilotEfforts, pilotModelId, type PilotBridge, type PilotInput,
  type PilotMachine, type PilotPlugin, type PilotSnapshot, type PilotWorkerDefaultsPatch,
} from "../../contract/pilot";
import { surfaceCatalog, type SurfaceCatalog } from "../../contract/pilot-surfaces";
import { failure, useWrite } from "./actions";
import type { PilotModel } from "./model";
import { Icon, type IconName } from "../icons";
import { EFFORTS, effortOptions, Group, Row, Segmented, SelectSetting } from "../settings-controls";
import { EngineMark, EngineOptions, engineNames, useEngineModels } from "./composer";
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

const themeOptions = [{ id: "light", label: "Light" }, { id: "dark", label: "Dark" }] as const;
const updateActions = [
  { id: "pilotReloadUi", label: "Reload UI", icon: "refresh" },
  { id: "pilotRestartCore", label: "Restart Local Core", icon: "uturn" },
  { id: "pilotRestartApp", label: "Restart App", icon: "stop" },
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
    title: "Project Surface grants",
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

const engines = pilotComposerEngines.map((id) => ({ id, label: engineNames[id] }));

function DefaultModel({ defaults, change, online }: {
  defaults: ComposerDefaults; change(value: ComposerDefaults): void; online: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { engine, model, effort } = defaults;
  const label = EFFORTS.find(({ id }) => id === effort)?.label;
  if (!engine) return <span className="settings-hint">Core default</span>;
  return <details className="pilot-default-model" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary aria-label="Default model and effort">
      <span>{model?.name ?? "Default model"}{label && " · " + label}</span><Icon name="chevronDown" size={11} />
    </summary>
    {open && <EngineOptions key={engine} engine={engine} choice={defaults} online={online} inline
      choose={(choice) => change({ engine, ...choice })} />}
  </details>;
}

const customWorkerModel = {
  check: (value: string) => pilotModelId.safeParse(value).success,
  placeholder: "Model ID",
  invalid: "Invalid model ID.",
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
  const rows = [
    settingRow("Running workers", snapshot?.workers.filter(({ status }) => status === "running").length ?? "—"),
    settingRow("Queued workers", snapshot?.workers.filter(({ status }) => status === "queued").length ?? "—"),
  ];
  if (engine !== undefined && project?.role === "project") rows.push(
    settingRow("Worker engine", <span className="select-compact pilot-default-engine">
      {engine && <EngineMark engine={engine} />}
      <SelectSetting label="Worker engine" options={engines} value={engine} blank="Core default" disabled={disabled}
        onChange={(id) => save({ defaultWorkerEngine: pilotComposerEngines.find((value) => value === id) ?? null,
          defaultWorkerModel: null, defaultWorkerEffort: null })} />
      <Icon name="chevronDown" size={11} />
    </span>),
    settingRow("Worker model", <SelectSetting label="Worker model" value={model ?? null} blank="Engine default"
      disabled={disabled || engine === "mock"} custom={customWorkerModel}
      options={(models ?? []).map(({ id, name }) => ({ id, label: name }))}
      onChange={(id) => {
        const next = models?.find((row) => row.id === id);
        save({ defaultWorkerModel: id,
          ...(effort && next && !next.efforts.includes(effort) && { defaultWorkerEffort: null }) });
      }} />, selectedModel?.name ?? model ?? undefined),
    settingRow("Worker effort", <SelectSetting label="Worker effort" options={supportedEfforts}
      value={effort ?? null} blank="Engine default" disabled={disabled || engine === "mock"}
      onChange={(value) => save({ defaultWorkerEffort: value === null ? null : pilotEfforts.parse(value) })} />),
  );
  return {
    title: "Project workers",
    rows,
    action: pending && !write.busy && <SettingsAction label="Retry worker defaults" icon="refresh"
      disabled={!enabled} onClick={() => void write.run(() => pending)} />,
    note: write.error && <span role="alert">{failure(write.error)}</span>,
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
  const [section, setSection] = useState("General");
  const [search, setSearch] = useState("");
  const [confirmRestart, setConfirmRestart] = useState(false);
  const { run, busy, error, clearError } = usePilotUpdates(bridge);
  const grants = useGrantCard(projectId, connection);
  const projectWorkers = useWorkerDefaultsCard(snapshot, online, section === "Models & workers" || !!search.trim());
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

  const machineLabel = machines.find(({ id }) => id === machineId)?.label ?? machineId;
  const groups: { title: string; pages: SettingsPage[] }[] = [
    { title: "App", pages: [
      { title: "General", cards: [{ title: "Pilot", rows: [
        settingRow("Current project", projectName ?? "—", projectName),
        settingRow("Current machine", machineLabel, machineLabel),
      ] }] },
      { title: "Appearance", cards: [{ title: "Theme", rows: [
        settingRow("Color theme", <Segmented label="Color theme" options={themeOptions} value={theme} onChange={changeTheme} />, "Light Dark 主題"),
      ] }] },
    ] },
    { title: "Bots", pages: [
      { title: "Models & workers", cards: [
        { title: "Composer defaults", rows: [
          settingRow("Engine", <span className="select-compact pilot-default-engine">
            {defaults.engine && <EngineMark engine={defaults.engine} />}
            <SelectSetting label="Default engine" options={engines} value={defaults.engine ?? null} blank="Core default"
              onChange={(id) => saveDefaults({ engine: pilotComposerEngines.find((engine) => engine === id) })} />
            <Icon name="chevronDown" size={11} />
          </span>, engines.map(({ label }) => label).join(" ")),
          settingRow("Model & effort", <DefaultModel defaults={defaults} online={online} change={saveDefaults} />, defaults.model?.name),
        ], note: defaultsError && <span role="alert">無法儲存預設模型設定。</span> },
        projectWorkers,
      ] },
      { title: "Permissions", cards: [grants] },
    ] },
    { title: "Connect", pages: [
      { title: "Machines", cards: [{ title: "Configured machines", rows: machines.map((machine) => ({
        id: machine.id, terms: machine.label + " " + machine.id,
        content: <MachineRow machine={machine} status={statusFor(machine.id)} current={machine.id === machineId} />,
      })) }] },
      { title: "Plugins", cards: [{
        title: "Installed plugins",
        action: <SettingsAction label="重新載入外掛" icon="refresh" disabled={!online || reload.busy}
          onClick={() => void reload.run()} />,
        note: reload.message ? <span role="status">{reload.message}</span>
          : !online ? "外掛清單需要 Core 連線。" : !plugins.length ? "沒有已載入的外掛。" : undefined,
        rows: plugins.map(({ pluginId, revision, version }) => ({
          id: pluginId, terms: [pluginId, version, revision].join(" "),
          content: <Row label={pluginId}><span className="pilot-setting-version">{version ?? revision}</span></Row>,
        })),
      }, grants] },
    ] },
    { title: "Advanced", pages: [
      { title: "Updates & Developer", cards: [{
        title: "Pilot updates",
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

  return <dialog ref={modal} className="pilot-settings" aria-label="Settings"
    onCancel={(event) => { event.preventDefault(); close(); }}
    onKeyDown={(event) => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); close(); }
    }}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="pilot-settings-layout">
      <nav className="settings-side" aria-label="Settings sections">
        <input className="settings-search" type="search" autoFocus placeholder="Search settings" aria-label="Search settings"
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
          <h2 id="pilot-settings-title">{current?.title ?? "No match"}</h2>
          <button type="button" className="settings-done" onClick={close}>Done</button>
        </header>
        <div className="settings-body" key={current?.title}>
          {current?.cards.map((card) => card.rows.length
            ? <Group key={card.title} title={card.title} action={card.action} note={card.note}>
              {card.rows.map(({ id, content }) => <Fragment key={id}>{content}</Fragment>)}
            </Group>
            : <Group key={card.title} title={card.title} action={card.action}>
              <Row label={card.note} />
            </Group>)}
          {current?.title === "Updates & Developer" && confirmRestart && <Group title="Restart App">
            <Row label="重啟 App 會中斷本機執行中的工作。">
              <button type="button" disabled={!!busy} onClick={() => { setConfirmRestart(false); clearError(); }}>取消</button>
              <button type="button" disabled={!!busy} onClick={() => void run("pilotRestartApp")}>
                {busy ? "正在重啟…" : "確認重啟"}
              </button>
            </Row>
          </Group>}
          {current?.title === "Updates & Developer" && error && <p className="error" role="alert">{error}</p>}
        </div>
      </section>
    </div>
  </dialog>;
}
