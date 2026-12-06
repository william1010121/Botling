import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { z } from "zod";
import { pilotComposerEngines, type PilotBridge, type PilotFrameRecord, type PilotMachines, type PilotPlugin, type PilotSnapshot, type PilotTarget } from "../../contract/pilot";
import { pilotOrigin } from "../../contract/pilot-wire";
import { HtmlRenders } from "./html-render";
import { ChatBoards, History, MessageActions, MessageText } from "./chat";
import { PilotFrameRecordView, frameKey, views } from "./frames";
import { Icon, isIconName } from "../icons";
import { PilotRail } from "./rail";
import { pilotAvatar } from "./avatars";
import { ComposerShell, EnginePicker, sendOnEnter, PinAddTool, PinDock, SendButton, noPinUi, type ComposerEngine, type DockPin,
  type EngineSelection, type PinKind, type PinUi } from "./composer";
import { PilotModel, PilotWrites } from "./model";
import { ErrorText, failure, PilotActions, useDraft, useWrite } from "./actions";
import { surfaceRoute, type SurfaceRoute } from "../../contract/pilot-surfaces";
import { DuelCreate } from "./duel";
import { PilotSettings, usePilotTheme } from "./settings";
import { defaultBotEngines, readBotEngines, saveBotEngines, subscribeBotEngines, withChoice, type BotEngines } from "./preferences";
import { PilotUpdateMenu, ShellNotice } from "./updates";
import { SurfaceShell } from "./shell";
import { chatSurface, readRoute, routeHash } from "./surface-data";

declare global {
  interface Window { pilot: PilotBridge }
}

function hashMachine() { return new URLSearchParams(location.hash.slice(1)).get("machine"); }

function machineFromHash({ machines, defaultMachine }: PilotMachines) {
  const id = hashMachine();
  return machines.find((machine) => machine.id === id)?.id ?? defaultMachine;
}

function machineHash(machineId: string, inventory: PilotMachines, route?: SurfaceRoute) {
  const params = new URLSearchParams(route ? routeHash(route).slice(1) : "");
  if (inventory.machines.length > 1 || machineId !== inventory.defaultMachine) params.set("machine", machineId);
  return params.size ? "#" + params.toString() : "";
}

function CreateProject({ online, model }: { online: boolean; model: PilotModel }) {
  const [name, setName] = useDraft("create");
  const [open, setOpen] = useState(false);
  const write = useWrite("create");
  const pending = write.pending?.type === "create" ? write.pending : undefined;
  async function submit(event: FormEvent) {
    event.preventDefault();
    const id = pending?.id ?? crypto.randomUUID();
    if ((await write.run(() => ({ type: "create", id, name: name.trim() })))?.ok) {
      setName("");
      setOpen(false);
      model.select(id);
    }
  }
  return <div className="rail-new">
    <button type="button" className={"rail-new-button" + (open ? " on" : "")} aria-label="新增專案" title="新增專案" aria-expanded={open}
      onClick={() => setOpen(!open)}><Icon name="plus" size={14} />新增<Icon name="chevronDown" size={10} /></button>
    {open && <form className="rail-new-menu" onSubmit={submit}>
      <input aria-label="專案名稱" placeholder="專案名稱" required maxLength={128} autoFocus
        value={pending?.name ?? name} onChange={(event) => setName(event.target.value)} readOnly={write.busy || !!pending} />
      <button className="primary-button" disabled={!online || write.busy || !(pending || name.trim())}>
        <Icon name={pending ? "refresh" : "check"} size={13} />{pending ? "重試" : "建立"}</button>
      <ErrorText status={write.error} />
    </form>}
  </div>;
}

/** A bot's engines on this machine (all three until changed), following saves from the composer and Settings alike. */
function useBotEngines(machineId: string, botId: string | undefined) {
  const engines = useSyncExternalStore(subscribeBotEngines,
    () => botId ? readBotEngines(machineId, botId) : defaultBotEngines);
  const change = useCallback((next: BotEngines) => !botId || saveBotEngines(machineId, botId, next), [machineId, botId]);
  return { engines, change };
}

function Composer({ id, online, canSend, canDispatch, dock, pinTool, usage, engines, remember, manage }: {
  id: string; online: boolean; canSend: boolean; canDispatch: boolean; dock: ReactNode; pinTool: ReactNode;
  usage?: PilotSnapshot["engineUsage"]; engines: BotEngines;
  /** Keep this engine's model and level for the bot (the next switch back to it brings them again). */
  remember(engine: ComposerEngine, choice: EngineSelection): void;
  manage(): void;
}) {
  const [dispatch, setDispatch] = useState(false);
  const draftKey = (dispatch ? "dispatch:" : "send:") + id;
  const [text, setText] = useDraft(draftKey);
  const [composing, setComposing] = useState(false);
  const [appliedPrimary, setAppliedPrimary] = useState(engines.primary);
  const [engine, setEngine] = useState<ComposerEngine>();
  const [picker, setPicker] = useState(false);
  const write = useWrite(draftKey);
  const pending = write.pending;
  const locked = write.busy || !!pending;
  if (!locked && appliedPrimary !== engines.primary) {
    // A new primary engine from Settings: the composer follows it and drops its own pick.
    setAppliedPrimary(engines.primary);
    setEngine(undefined);
    setPicker(false);
  }
  const { enabled } = engines;
  const body = pending?.type === "send" ? pending.text : pending?.type === "dispatch" ? pending.task : text;
  const picked = engine && enabled.includes(engine) ? engine : undefined;
  const configured = picked ?? engines.primary ?? (dispatch ? enabled[0] : undefined);
  const pendingEngine = pending?.type === "dispatch" || pending?.type === "send" ? pending.engine : undefined;
  const shownEngine = pending ? pilotComposerEngines.find((name) => name === pendingEngine) : configured;
  const selection = shownEngine ? engines.choices[shownEngine] : undefined;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!online || !allowed || composing || !body.trim()) return;
    const input = { id, requestId: crypto.randomUUID() };
    const options = { model: selection?.model?.id, effort: selection?.effort };
    setPicker(false);
    await write.run(() => dispatch ? { ...input, ...options, type: "dispatch", task: body, engine: configured ?? enabled[0] ?? "claude" }
      : { ...input, ...options, type: "send", text: body, engine: configured });
  }
  function hotkey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (sendOnEnter(event, composing)) return;
    const slot = /^Digit([1-3])$/.exec(event.code)?.[1];
    const next = slot ? enabled[Number(slot) - 1] : undefined;
    if (!event.altKey || !next || !dispatch || locked) return;
    event.preventDefault();
    setEngine(next);
  }
  const label = dispatch ? "派工" : "送出";
  const allowed = dispatch ? canDispatch : canSend;
  return <ComposerShell onSubmit={submit} strip={dock} mode={dispatch ? "dispatch" : undefined}
    tools={<>
      {pinTool}
      <button type="button" className="cx-tool" aria-pressed={dispatch} disabled={locked}
        aria-label={dispatch ? "派工模式（點一下改回對話）" : "改為派工"} title={dispatch ? "派工模式（點一下改回對話）" : "改為派工"}
        onClick={() => setDispatch(!dispatch)}><Icon name="workflow" size={14} /></button>
      <EnginePicker engine={shownEngine} engines={enabled} open={!locked && picker} setOpen={setPicker} usage={usage}
        choice={selection} disabled={locked} online={online} dispatch={dispatch} pick={setEngine} choose={remember}
        dispatchTo={canDispatch ? (name) => { setEngine(name); setDispatch(true); setPicker(false); } : undefined} manage={manage} />
    </>}
    hint={dispatch && enabled.length > 1 ? `⌥1–⌥${enabled.length} 切換引擎` : undefined}
    error={<ErrorText status={write.error} />}
    send={<SendButton label={pending ? "重試" + label : label} icon={pending ? "refresh" : dispatch ? "workflow" : "arrowUp"}
      disabled={!online || !allowed || composing || !body.trim() || write.busy} />}>
    <textarea aria-label={dispatch ? "派工內容" : "訊息"} placeholder={dispatch ? "要交給 Worker 的工作" : "傳訊息給這個專案的主 Bot"} rows={1}
      onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} onKeyDown={hotkey}
      required maxLength={8192} value={body} readOnly={locked} onChange={(event) => setText(event.target.value)} />
  </ComposerShell>;
}

function StopTurn({ projectId, messageId, enabled }: { projectId: string; messageId: number; enabled: boolean }) {
  const write = useWrite(`cancel:${projectId}:${messageId}`);
  return <>
    <button type="button" className="bar-icon" disabled={!enabled || write.busy} aria-label="取消回合" title="取消回合"
      onClick={() => void write.run(() => ({ type: "cancel", id: projectId, messageId }))}><Icon name="stop" size={13} /></button>
    <ErrorText status={write.error} />
  </>;
}

const labelSegments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function pinLabel(text: string): string {
  const line = text.split(/\r?\n|\r/).map((part) => part.trim()).find(Boolean) ?? "";
  const marks = Array.from(labelSegments.segment(line), ({ segment }) => segment);
  return marks.length <= 14 ? line : marks.slice(0, 13).join("").trim() + "…";
}

/**
 * The pin contribution a chat card can be pinned on: the card's own plugin and revision, and that plugin's one `pinItems`
 * contribution (core `PluginHost.dispatchFrame` only runs a pin record on a contribution the plugin declares for `pinItems`).
 * None, when the plugin declares no pin or several: a card is never pinned onto another plugin's contribution.
 */
export function cardPinView(card: PilotFrameRecord, plugins: readonly PilotPlugin[]) {
  if (card.slot !== "chatCards") return undefined;
  const found = views(plugins, "pinItems").filter((view) => view.pluginId === card.pluginId && view.revision === card.revision);
  return found.length === 1 ? found[0] : undefined;
}

/** The pin made from this card: the same plugin and revision with the card's data unchanged. */
export function cardPinned(card: PilotFrameRecord, pins: readonly PilotFrameRecord[]) {
  const data = JSON.stringify(card.data);
  return pins.find((pin) => pin.pluginId === card.pluginId && pin.revision === card.revision && JSON.stringify(pin.data) === data);
}

const pinMetadata = z.object({
  chip: z.string().catch(""),
  text: z.string().catch(""),
  icon: z.string().catch(""),
  tone: z.enum(["good", "warning", "bad"]).optional().catch(undefined),
});

function dockPins(snapshot: PilotSnapshot, plugins: readonly PilotPlugin[], postFrame: PilotBridge["post"]): DockPin[] {
  // Only pinned plugin cards (the user's call): no workers, failed turns or approvals chips in this row.
  const pins: DockPin[] = [];
  for (const record of snapshot.pins ?? []) {
    const view = views(plugins, "pinItems").find((item) => item.pluginId === record.pluginId && item.revision === record.revision &&
      item.contribution === record.contribution);
    const parsed = pinMetadata.safeParse(record.data);
    const data = parsed.success ? parsed.data : undefined;
    const label = data?.chip || (data?.text.trim() ? pinLabel(data.text) : record.fallback);
    pins.push({
      key: "pin:" + record.id, frameId: record.id, tone: data?.tone, title: view?.title ?? record.contribution,
      icon: data && isIconName(data.icon) ? data.icon : "pin", label,
      body: <PilotFrameRecordView record={record} plugins={plugins} projectId={snapshot.project.id} post={postFrame} />,
    });
  }
  return pins;
}

function Pilot({ model, writes, postFrame, inventory, switchMachine, appearance, statusFor }: PilotPane & {
  inventory: PilotMachines; switchMachine: (id: string) => void;
  appearance: ReturnType<typeof usePilotTheme>; statusFor(id: string): PilotModel;
}) {
  const { machineId } = model;
  const [path, setPath] = useState<SurfaceRoute>();
  const navigate = useCallback((route: SurfaceRoute) => {
    if (machineFromHash(inventory) !== machineId) return;
    const hash = machineHash(machineId, inventory, route);
    if (location.hash !== hash) window.history.pushState(null, "", hash);
    setPath(route);
    model.select(route.projectId);
  }, [inventory, machineId, model]);
  const [duelSource, setDuelSource] = useState<number>();
  // The open Settings page (none: closed); the composer's gear opens it on 模型與 Worker.
  const [settingsPage, setSettingsPage] = useState<string>();
  const [pinError, setPinError] = useState<{ projectId: string; message: string }>();
  const [pinUis, setPinUis] = useState(() => new Map<string, PinUi>());

  async function openTarget(target: PilotTarget) {
    const id = model.get().selected;
    const origin = location.hash;
    if (!id) return;
    const result = await model.post({ type: "surfaceOpen", id, target: { surfaceId: target.surfaceId, entityId: target.entityId } });
    const parsed = result.ok ? surfaceRoute.safeParse(result.value) : undefined;
    if (parsed?.success && origin === location.hash && id === model.get().selected) {
      setDuelSource(undefined);
      navigate(parsed.data);
    }
  }

  const [reloadState, setReloadState] = useState("");
  const [reloading, setReloading] = useState(false);
  const reloadPending = useRef(false);
  async function reloadPlugins() {
    if (reloadPending.current || !model.get().online) return;
    reloadPending.current = true;
    setReloading(true);
    setReloadState("");
    try {
      const result = await model.post({ type: "reloadPlugins" });
      if (!result.ok) {
        setReloadState(failure(result.status));
        return;
      }
      if (result.value && typeof result.value === "object" && "rejected" in result.value &&
        Array.isArray(result.value.rejected) && result.value.rejected.length) {
        setReloadState(`無法載入：${result.value.rejected.join("、")}`);
      }
      model.refresh(true);
    } finally {
      reloadPending.current = false;
      setReloading(false);
    }
  }
  useEffect(() => {
    const fromLocation = () => {
      if (machineFromHash(inventory) !== machineId) return;
      const id = hashMachine();
      const route = id === null || id === machineId ? readRoute(location.hash) : undefined;
      setPath(route);
      if (route) model.select(route.projectId);
    };
    fromLocation();
    window.addEventListener("hashchange", fromLocation);
    return () => {
      window.removeEventListener("hashchange", fromLocation);
    };
  }, [inventory, machineId, model]);
  const { online, selected, bots, history, snapshot, before, plugins, error, olderCards, olderAttachments, surfaces, surfaceRevision, railRevision } = useSyncExternalStore(model.listen, model.get);
  const botEngines = useBotEngines(machineId, selected);
  const messages = [...new Map([...history, ...(snapshot?.messages ?? [])].map((row) => [row.id, row])).values()]
    .sort((a, b) => a.id - b.id);

  const cards = [...new Map([...olderCards, ...snapshot?.cards ?? []].map((card) => [card.id, card])).values()];
  const attachments = [...new Map([...olderAttachments, ...snapshot?.attachments ?? []]
    .map((file) => [`${file.messageId}:${file.id}`, file])).values()];
  const turn = snapshot?.coordinator;
  const live = turn?.live;
  const pinProject = snapshot?.project.id;
  const pins = snapshot ? dockPins(snapshot, plugins, postFrame) : [];
  // One pin row for the whole page: the same chips and open cards on every Surface of this project.
  const kinds: PinKind[] = views(plugins, "pinItems").map((view) => ({
    id: frameKey(view), title: view.title,
    async create(text) {
      // Time first, so the core's id order is the order they were pinned.
      const frameId = "pin_" + Date.now().toString(36) + crypto.randomUUID().replaceAll("-", "").slice(0, 8);
      const result = await writes.run("pin:add:" + pinProject + ":" + frameKey(view), () => ({
        type: "framePin", id: pinProject!, pluginId: view.pluginId, revision: view.revision, contribution: view.contribution, frameId, text,
      }));
      if (!result?.ok) return "無法釘選" + (result ? `（${result.status}）` : "");
    },
  }));
  async function pinCard(card: PilotFrameRecord, view: NonNullable<ReturnType<typeof cardPinView>>) {
    const frameId = "pin_" + Date.now().toString(36) + crypto.randomUUID().replaceAll("-", "").slice(0, 8);
    const result = await writes.run("pin:card:" + pinProject + ":" + card.id, () => ({
      type: "framePinCard", id: pinProject!, pluginId: card.pluginId, revision: card.revision, contribution: view.contribution,
      frameId, fallback: card.fallback, data: card.data,
    }));
    return result?.ok ? undefined : "無法釘選" + (result ? `（${result.status}）` : "");
  }
  async function unpin(frameId: string) {
    const result = await writes.run("pin:remove:" + pinProject + ":" + frameId, () => ({ type: "frameUnpin", id: pinProject!, frameId }));
    return result?.ok ? undefined : "無法取消釘選" + (result ? `（${result.status}）` : "");
  }
  const pinUi = pinProject ? pinUis.get(pinProject) ?? noPinUi : noPinUi;
  const changePins = (next: PinUi) => { if (pinProject) setPinUis((all) => new Map(all).set(pinProject, next)); };
  const dock = pinProject && <PinDock pins={pins} kinds={kinds} online={online} remove={(pin) => unpin(pin.frameId!)}
    ui={pinUi} change={changePins} />;
  const pinTool = pinProject && <PinAddTool ui={pinUi} change={changePins} />;
  /** Quote a reply into this project's message draft and put the cursor there. */
  function quote(projectId: string, text: string) {
    const key = "send:" + projectId;
    const quoted = text.trim().split(/\r?\n/).map((line) => "> " + line).join("\n") + "\n\n";
    const prior = writes.draft(key) ?? "";
    writes.setDraft(key, prior.trim() ? prior.trimEnd() + "\n\n" + quoted : quoted, "");
    document.querySelector<HTMLTextAreaElement>('textarea[aria-label="訊息"]')?.focus();
  }
  const canRestartCore = inventory.canRestartCore === true && machineId === "local";
  const updates = <PilotUpdateMenu bridge={window.pilot} canRestartCore={canRestartCore} />;
  const project = snapshot?.project;
  const workerFace = project && pilotAvatar("worker:" + project.id, undefined);
  // The top bar's left: the face and name, and a state only when there is one (offline, a reply streaming), as the app's strip.
  const lead = <span className="strip-lead">
    {project && <img className="strip-avatar" src={pilotAvatar(project.id, project.role)} alt="" />}
    <span className="strip-name">{project?.name ?? "Botling"}</span>
    {!online ? <span role="status" className="strip-status" data-status="disconnected"><i />離線</span>
      : live ? <span role="status" className="strip-status" data-status="working"><i />{live.cancelling ? "正在取消…" : "回覆中"}</span>
      : null}
  </span>;
  const machinePicker = inventory.machines.length > 1 && <label className="rail-machine" title="切換機器">
    <Icon name="chip" size={12} />
    <span className="rail-machine-name">{inventory.machines.find(({ id }) => id === machineId)?.label ?? machineId}</span>
    <Icon name="chevronDown" size={10} />
    <select aria-label="機器" value={machineId} onChange={(event) => switchMachine(event.target.value)}>
      {inventory.machines.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </select>
  </label>;
  return <PilotActions.Provider value={{ writes, post: postFrame, machineId }}>
    <aside className="rail">
      <PilotRail bots={bots} selected={selected} snapshot={snapshot} activityRevision={railRevision}
        route={path && path.projectId === selected ? path : { projectId: selected ?? "", surfaceId: chatSurface }}
        connection={{ online, revision: surfaceRevision }} surfaces={surfaces} top={machinePicker}
        select={(id) => { setDuelSource(undefined); navigate({ projectId: id, surfaceId: chatSurface }); }}
        openTarget={(target) => { void openTarget(target); }}
        openSettings={() => setSettingsPage("一般")}
        theme={{ value: appearance.theme, change: appearance.changeTheme }}
        footer={<CreateProject online={online} model={model} />} />
    </aside>
    <main>
      {!snapshot && <header className="surface-bar">
        <div className="surface-crumb">{lead}</div><span />
        <div className="surface-bar-end">{updates}</div>
      </header>}
      <ShellNotice notice={inventory.shellNotice} />
      <ErrorText status={error} />
      {!snapshot && <div className="pilot-empty" role="status">
        <img src={pilotAvatar("botling", "main")} alt="" />
        <strong>{bots.length ? "選一個專案開始" : online ? "還沒有專案" : "等待連線…"}</strong>
        <span>{bots.length ? "從左側選擇專案，或用「新增」建立一個。" : online ? "用左下角的「新增」建立第一個專案。" : "連上 Core 後會列出專案。"}</span>
      </div>}
      {snapshot && <>
        <SurfaceShell key={snapshot.project.id} route={path?.projectId === snapshot.project.id ? path :
          { projectId: snapshot.project.id, surfaceId: chatSurface }} navigate={(route) => {
            setDuelSource(undefined);
            navigate(route);
          }} connection={{ online, revision: surfaceRevision }} surfaces={surfaces} plugins={plugins}
          approvals={snapshot.approvals} permissions={snapshot.permissions} lead={lead} trail={updates}
          floor={dock || pinTool ? <div className="cx-floor">{dock}<span className="grow" />{pinTool}</div> : null}>
          {({ enabled, open }) => <>
        <History board projectId={snapshot.project.id} focusMessage={path?.projectId === snapshot.project.id ? path.entityId : undefined}>
          {before !== null && <button className="soft-button" disabled={!online} onClick={() => { void model.older(); }}>載入較早訊息</button>}
          {!messages.length && !live && <div className="chat-empty">
            <img src={pilotAvatar(snapshot.project.id, snapshot.project.role)} alt="" />
            <strong>{snapshot.project.name}</strong>
            <span>傳一則訊息給這個專案的主 Bot 開始對話。</span>
          </div>}
          <ChatBoards rows={messages} renderMessage={(row) => {
            const status = turn?.recent.find(({ messageId }) => row.id === messageId)?.status;
            const worker = row.role === "worker";
            return <article className={row.role === "user" ? "user" : "note"} key={row.id} data-message={row.id}>
              {row.role !== "user" && <div className="chat-byline">
                <img src={worker ? workerFace : pilotAvatar(snapshot.project.id, snapshot.project.role)} alt="" />
                <span className="chat-byline-name">{worker ? "Worker" : snapshot.project.name}</span>
              </div>}
              <MessageText row={row} />
              <HtmlRenders machineId={machineId} projectId={snapshot.project.id} renders={row.htmlRenders} />
              {attachments.filter(({ messageId }) => messageId === row.id).map((file) => file.sha256
                ? <a key={file.id} className="file-chip" download={file.name}
                  href={`${pilotOrigin}/attachments/${machineId}/${snapshot.project.id}/${file.messageId}/${file.id}`}>
                  <Icon name="doc" size={13} /><span>{file.name}</span></a>
                : <small key={file.id} className="file-chip missing">{file.name}（附件未匯入）</small>)}
              {cards.filter(({ messageId }) => messageId === row.id).map((record) => {
                const view = cardPinView(record, plugins);
                const pinned = cardPinned(record, snapshot.pins ?? []);
                const label = pinned ? "取消釘選此卡片" : view ? "釘選此卡片" : "此外掛沒有宣告可釘選的卡片";
                return <div className="chat-card" key={record.id} data-card={record.id}>
                  <PilotFrameRecordView record={record} plugins={plugins} projectId={snapshot.project.id} post={postFrame} />
                  <button type="button" className={"bar-icon card-pin" + (pinned ? " on" : "")} aria-label={label} title={label}
                    aria-pressed={!!pinned} disabled={!online || (!pinned && !view)}
                    onClick={async () => {
                      setPinError(undefined);
                      const message = pinned ? await unpin(pinned.id) : view && await pinCard(record, view);
                      if (message) setPinError({ projectId: snapshot.project.id, message });
                    }}><Icon name="pin" size={13} /></button>
                </div>;
              })}
              <MessageActions text={row.text} quote={row.role === "user" ? undefined : () => quote(snapshot.project.id, row.text)}>
                {enabled && row.role === "user" && <button className="chat-duel bar-icon" type="button" title="用這則訊息建立 Design Duel"
                  aria-label="用這則訊息建立 Design Duel" onClick={() => setDuelSource(duelSource === row.id ? undefined : row.id)}><Icon name="duel" size={13} /></button>}
              </MessageActions>
              {enabled && duelSource === row.id && <DuelCreate key={snapshot.project.id + ":" + row.id}
                projectId={snapshot.project.id} enabled={enabled} chatMessageId={row.id} initialBrief={row.text} created={open} />}
              {status === "queued" && <div className="turn-line"><small className="turn-status" data-status="queued">等待中</small>
                <StopTurn projectId={snapshot.project.id} messageId={row.id} enabled={online && snapshot.permissions.reply} /></div>}
              {status === "failed" && <small className="turn-status" data-status="failed">回合失敗</small>}
              {status === "interrupted" && <small className="turn-status" data-status="interrupted">回合已取消</small>}
            </article>;
          }} live={live && <article className="note live" aria-label="進行中的回合" data-cancelling={live.cancelling || undefined}>
            <div className="chat-byline">
              <img src={pilotAvatar(snapshot.project.id, snapshot.project.role)} alt="" />
              <span className="chat-byline-name">{snapshot.project.name}</span>
            </div>
            {live.text ? <MessageText row={{ id: live.messageId, role: "coordinator", text: live.text }} />
              : <span className="dots" role="status" aria-label={live.cancelling ? "正在取消…" : "回覆中…"}><i /><i /><i /></span>}
            {live.tool && <div className="tool-step" role="status" title={live.tool}>
              <i className="tool-spin" aria-hidden="true" /><Icon name="terminal" size={12} /><span>{live.tool}</span></div>}
            {live.text && live.cancelling && <small className="turn-status">正在取消…</small>}
            <div className="note-actions live-actions">
              <StopTurn projectId={snapshot.project.id} messageId={live.messageId}
                enabled={online && snapshot.permissions.reply && !live.cancelling} />
            </div>
          </article>} />
        </History>
        {(snapshot.rehearsal || snapshot.halted || turn?.halted) && <section key={snapshot.project.id} className="work" aria-label="工作佇列">
          {snapshot.rehearsal && <p className="notice">匯入時有 {snapshot.rehearsal.waitingCount} 筆待處理記錄。舊授權需要重新確認。</p>}
          {snapshot.halted && <p className="notice">工作佇列已暫停。</p>}
          {turn?.halted && <p role="alert" className="notice warn">引擎退出尚未確認，回合佇列已暫停。</p>}
        </section>}
        <div className="composer-dock">
          {pinError?.projectId === snapshot.project.id && <div className="error" role="alert">{pinError.message}</div>}
          <Composer key={snapshot.project.id} id={snapshot.project.id} online={online} canSend={snapshot.permissions.reply}
            canDispatch={!snapshot.halted} dock={dock} pinTool={pinTool} usage={snapshot.engineUsage}
            engines={botEngines.engines} manage={() => setSettingsPage("模型與 Worker")}
            remember={(engine, choice) => botEngines.change(withChoice(botEngines.engines, engine, choice))} />
        </div>
          </>}
        </SurfaceShell>
      </>}
    </main>
    {settingsPage && <PilotSettings key={selected} {...appearance} close={() => setSettingsPage(undefined)} page={settingsPage} projectId={selected}
      projectName={bots.find(({ id }) => id === selected)?.name} online={online}
      connection={{ online: online && surfaces, revision: surfaceRevision }} machines={inventory.machines} statusFor={statusFor}
      machineId={machineId} bridge={window.pilot} canRestartCore={canRestartCore}
      plugins={plugins} reload={{ run: reloadPlugins, busy: reloading, message: reloadState }}
      engines={botEngines.engines} changeEngines={botEngines.change} snapshot={snapshot} />}
  </PilotActions.Provider>;
}

type PilotPane = {
  model: PilotModel;
  writes: PilotWrites;
  postFrame: PilotBridge["post"];
};

export function MachinePool({ inventory }: { inventory: PilotMachines }) {
  const appearance = usePilotTheme();
  const [selected, select] = useState(() => machineFromHash(inventory));
  const [panes] = useState(() => new Map(inventory.machines.map(({ id }) => {
    const model = new PilotModel(window.pilot, id);
    const pane: PilotPane = { model, writes: new PilotWrites(model, id, () => window.sessionStorage), postFrame: (input) => model.post(input) };
    return [id, pane];
  })));
  const subscriptions = useRef(new Map<string, () => void>());
  const pane = panes.get(selected)!;
  useEffect(() => {
    if (!subscriptions.current.has(selected)) subscriptions.current.set(selected, pane.model.connect());
  }, [pane, selected]);
  useEffect(() => {
    const active = subscriptions.current;
    const fromLocation = () => select(machineFromHash(inventory));
    window.addEventListener("hashchange", fromLocation);
    return () => {
      window.removeEventListener("hashchange", fromLocation);
      for (const stop of active.values()) stop();
      active.clear();
    };
  }, [inventory]);

  function switchMachine(id: string) {
    const next = panes.get(id);
    if (!next || id === selected) return;
    const projectId = next.model.get().selected;
    window.history.pushState(null, "", machineHash(id, inventory,
      projectId ? { projectId, surfaceId: chatSurface } : undefined));
    select(id);
  }

  return <Pilot key={selected} {...pane} inventory={inventory} switchMachine={switchMachine}
    appearance={appearance} statusFor={(id) => panes.get(id)!.model} />;
}

// macOS draws its window buttons over the rail's top row (hiddenInset); the rail's top keeps clear of them (08-traffic-lights.css).
if (/Mac/.test(navigator.platform || navigator.userAgent)) document.documentElement.dataset.trafficLights = "";

const container = document.getElementById("root");
if (container) {
  const root = createRoot(container);
  void window.pilot.machines().then(
    (inventory) => root.render(<MachinePool inventory={inventory} />),
    () => root.render(<ErrorText status={503} />),
  );
}
