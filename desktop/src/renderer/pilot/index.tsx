import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { pilotEngines, type PilotApproval, type PilotBridge, type PilotMachines } from "../../contract/pilot";
import { pilotOrigin } from "../../contract/pilot-wire";
import { HtmlRenders } from "./html-render";
import { History, MessageText } from "./chat";
import { PilotFrameRecordView } from "./frames";
import { PilotModel, PilotWrites } from "./model";
import { ErrorText, failure, PilotActions, useDraft, useWrite } from "./actions";
import type { SurfaceRoute } from "../../contract/pilot-surfaces";
import { DuelCreate } from "./duel";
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
  return <>
    <button type="button" aria-label="新增專案" title="新增專案" onClick={() => setOpen(!open)}>＋</button>
    {open && <form onSubmit={submit}>
      <input aria-label="專案名稱" placeholder="專案名稱" required maxLength={128}
        value={pending?.name ?? name} onChange={(event) => setName(event.target.value)} readOnly={write.busy || !!pending} />
      <button disabled={!online || write.busy || !(pending || name.trim())}>{pending ? "重試" : "建立"}</button>
      <ErrorText status={write.error} />
    </form>}
  </>;
}

function Composer({ id, online, dispatch = false }: {
  id: string; online: boolean; dispatch?: boolean;
}) {
  const draftKey = (dispatch ? "dispatch:" : "send:") + id;
  const [text, setText] = useDraft(draftKey);
  const [composing, setComposing] = useState(false);
  const [engine, setEngine] = useState<(typeof pilotEngines)[number]>("mock");
  const write = useWrite(draftKey);
  const pending = write.pending;
  const body = pending?.type === "send" ? pending.text : pending?.type === "dispatch" ? pending.task : text;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (composing || !body.trim()) return;
    const input = { id, requestId: crypto.randomUUID() };
    if ((await write.run(() => dispatch ? { ...input, type: "dispatch", task: body, engine }
      : { ...input, type: "send", text: body }))?.ok) setText("");
  }
  const label = dispatch ? "派工" : "送出";
  return <form onSubmit={submit} className="composer">
    <textarea aria-label={dispatch ? "派工內容" : "訊息"} placeholder={dispatch ? "派工內容" : "純文字訊息"} rows={2}
      onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
      required maxLength={8192} value={body} readOnly={write.busy || !!pending} onChange={(event) => setText(event.target.value)} />
    <div className="actions">
      {dispatch && <select aria-label="引擎" disabled={write.busy || !!pending}
        value={pending?.type === "dispatch" ? pending.engine : engine} onChange={(event) => {
          const next = pilotEngines.find((name) => name === event.target.value);
          if (next) setEngine(next);
        }}>
        {pilotEngines.map((name) => <option key={name}>{name}</option>)}
      </select>}
      <button disabled={!online || composing || !body.trim() || write.busy}>{pending ? "重試" : label}</button>
    </div>
    <ErrorText status={write.error} />
  </form>;
}

function Approval({ card, enabled }: { card: PilotApproval; enabled: boolean }) {
  const [text, setText] = useDraft(`approval:${card.id}:${card.version}`);
  const write = useWrite(`approval:${card.id}:${card.version}`);
  const pending = write.pending?.type === "decide" ? write.pending.decision : undefined;
  const decide = (choice: "allow" | "deny") => write.run(() => ({
    type: "decide", id: card.id, decision: card.kind === "reply"
      ? { kind: "reply", version: card.version, text }
      : { kind: "approve", version: card.version, decision: choice },
  }));
  const disabled = !enabled || write.busy;
  return <article className="card">
    <p>{card.prompt}</p>
    {card.kind === "reply" ? <form onSubmit={(event) => { event.preventDefault(); void decide("allow"); }}>
      <textarea aria-label="回覆內容" rows={2} required maxLength={8192} readOnly={disabled || !!pending}
        value={pending?.kind === "reply" ? pending.text : text} onChange={(event) => setText(event.target.value)} />
      <button disabled={disabled || !(pending || text.trim())}>{pending ? "重試" : "回覆"}</button>
    </form> : <div className="actions">
      <button disabled={disabled || (pending?.kind === "approve" && pending.decision !== "allow")}
        onClick={() => { void decide("allow"); }}>允許</button>
      <button disabled={disabled || (pending?.kind === "approve" && pending.decision !== "deny")}
        onClick={() => { void decide("deny"); }}>拒絕</button>
    </div>}
    <ErrorText status={write.error} />
  </article>;
}

function StopTurn({ projectId, messageId, enabled }: { projectId: string; messageId: number; enabled: boolean }) {
  const write = useWrite(`cancel:${projectId}:${messageId}`);
  return <>
    <button type="button" disabled={!enabled || write.busy} aria-label="取消回合" title="取消回合"
      onClick={() => void write.run(() => ({ type: "cancel", id: projectId, messageId }))}>■</button>
    <ErrorText status={write.error} />
  </>;
}

function Pilot({ model, writes, postFrame, inventory, switchMachine }: PilotPane & {
  inventory: PilotMachines; switchMachine: (id: string) => void;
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

  const [reloadState, setReloadState] = useState("");
  const [reloading, setReloading] = useState(false);
  async function reloadPlugins() {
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
      setReloading(false);
    }
  }
  useEffect(() => {
    document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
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
  const { online, selected, bots, history, snapshot, before, plugins, error, olderCards, olderAttachments, surfaces, surfaceRevision } = useSyncExternalStore(model.listen, model.get);
  const messages = [...new Map([...history, ...(snapshot?.messages ?? [])].map((row) => [row.id, row])).values()]
    .sort((a, b) => a.id - b.id);

  const cards = [...new Map([...olderCards, ...snapshot?.cards ?? []].map((card) => [card.id, card])).values()];
  const attachments = [...new Map([...olderAttachments, ...snapshot?.attachments ?? []]
    .map((file) => [`${file.messageId}:${file.id}`, file])).values()];
  const turn = snapshot?.coordinator;
  const live = turn?.live;
  return <PilotActions.Provider value={{ writes, post: postFrame, machineId }}>
    <aside>
      {inventory.machines.length > 1 && <select className="machine-picker" aria-label="機器" title="切換機器"
        value={machineId} onChange={(event) => switchMachine(event.target.value)}>
        {inventory.machines.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select>}
      <div className="project-picker">
        <select aria-label="專案" value={selected ?? ""} onChange={(event) => { setDuelSource(undefined); navigate({ projectId: event.target.value, surfaceId: chatSurface }); }}>
          {!bots.length && <option value="">專案</option>}
          {bots.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
        <CreateProject online={online} model={model} />
      </div>
      <details><summary>外掛</summary>
        <button type="button" aria-label="重新載入外掛" title="重新載入外掛" disabled={!online || reloading}
          onClick={() => void reloadPlugins()}>↻</button>
        {reloadState && <p role="status">{reloadState}</p>}
        {plugins.map(({ pluginId, revision, version }) => <div key={pluginId}>{pluginId} · {version ?? revision}</div>)}
      </details>
    </aside>
    <main>
      <header>
        <strong>{snapshot?.project.name ?? "Botling Core Pilot"}</strong>
        <span role="status">{online ? "已連線" : "離線"}</span>
      </header>
      <ErrorText status={error} />
      {snapshot && <>
        <SurfaceShell key={snapshot.project.id} route={path?.projectId === snapshot.project.id ? path :
          { projectId: snapshot.project.id, surfaceId: chatSurface }} navigate={(route) => {
            setDuelSource(undefined);
            navigate(route);
          }} connection={{ online, revision: surfaceRevision }} surfaces={surfaces} plugins={plugins}>
          {({ enabled, open }) => <>
        <History projectId={snapshot.project.id} focusMessage={path?.projectId === snapshot.project.id ? path.entityId : undefined}>
          {before !== null && <button disabled={!online} onClick={() => { void model.older(); }}>載入較早訊息</button>}
          {messages.map((row) => {
            const status = turn?.recent.find(({ messageId }) => row.id === messageId)?.status;
            return <article className={row.role === "user" ? "user" : ""} key={row.id} data-message={row.id}>
              <MessageText row={row} />
              <HtmlRenders machineId={machineId} projectId={snapshot.project.id} renders={row.htmlRenders} />
              {attachments.filter(({ messageId }) => messageId === row.id).map((file) => file.sha256
                ? <a key={file.id} download={file.name}
                  href={`${pilotOrigin}/attachments/${machineId}/${snapshot.project.id}/${file.messageId}/${file.id}`}>{file.name}</a>
                : <small key={file.id}>{file.name}（附件未匯入）</small>)}
              {cards.filter(({ messageId }) => messageId === row.id).map((record) => <PilotFrameRecordView key={record.id}
                record={record} plugins={plugins} projectId={snapshot.project.id} post={postFrame} />)}
              {enabled && row.role === "user" && <button className="chat-duel" type="button" title="用這則訊息建立 Design Duel"
                aria-label="用這則訊息建立 Design Duel" onClick={() => setDuelSource(duelSource === row.id ? undefined : row.id)}>◇</button>}
              {enabled && duelSource === row.id && <DuelCreate key={snapshot.project.id + ":" + row.id}
                projectId={snapshot.project.id} enabled={enabled} chatMessageId={row.id} initialBrief={row.text} created={open} />}
              {status === "queued" && <><small>等待中</small><StopTurn projectId={snapshot.project.id} messageId={row.id}
                enabled={online && snapshot.permissions.reply} /></>}
              {status === "failed" && <small>回合失敗</small>}
              {status === "interrupted" && <small>回合已取消</small>}
            </article>;
          })}
          {live && <article aria-label="進行中的回合">
            {live.text || (live.cancelling ? "正在取消…" : "回覆中…")}
            {live.tool && <div>{live.tool}</div>}
            <StopTurn projectId={snapshot.project.id} messageId={live.messageId}
              enabled={online && snapshot.permissions.reply && !live.cancelling} />
          </article>}
        </History>
        <section key={snapshot.project.id} className="work" aria-label="派工及核准">
          {snapshot.rehearsal && <p>匯入時有 {snapshot.rehearsal.waitingCount} 筆待處理記錄。舊授權需要重新確認。</p>}
          {snapshot.halted && <p>工作佇列已暫停。</p>}
          {snapshot.workers.map((worker) => <article key={worker.id}>
            {worker.status === "queued" ? "等待中" : "執行中"} · {worker.task}
          </article>)}
          {snapshot.approvals.map((card) => <Approval key={card.id + ":" + card.version} card={card}
            enabled={online && (card.kind === "reply" ? snapshot.permissions.reply : snapshot.permissions.approve)} />)}
          <details><summary>派工</summary><Composer id={snapshot.project.id} online={online && !snapshot.halted} dispatch /></details>
          {turn?.halted && <p role="alert">引擎退出尚未確認，回合佇列已暫停。</p>}
          {snapshot.pins?.map((record) => <PilotFrameRecordView key={record.id} record={record}
            plugins={plugins} projectId={snapshot.project.id} post={postFrame} />)}
          {snapshot.permissions.reply && <Composer id={snapshot.project.id} online={online} />}
        </section>
          </>}
        </SurfaceShell>
      </>}
    </main>
  </PilotActions.Provider>;
}

type PilotPane = {
  model: PilotModel;
  writes: PilotWrites;
  postFrame: PilotBridge["post"];
};

function MachinePool({ inventory }: { inventory: PilotMachines }) {
  const [selected, select] = useState(() => machineFromHash(inventory));
  const [panes] = useState(() => new Map(inventory.machines.map(({ id }) => {
    const model = new PilotModel(window.pilot, id);
    const pane: PilotPane = { model, writes: new PilotWrites(model), postFrame: (input) => model.post(input) };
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

  return <Pilot key={selected} {...pane} inventory={inventory} switchMachine={switchMachine} />;
}

const root = createRoot(document.getElementById("root")!);
void window.pilot.machines().then(
  (inventory) => root.render(<MachinePool inventory={inventory} />),
  () => root.render(<ErrorText status={503} />),
);
