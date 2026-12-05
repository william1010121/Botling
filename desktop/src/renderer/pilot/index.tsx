import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { pilotEngines, type PilotApproval, type PilotBridge, type PilotInput } from "../../contract/pilot";
import { pilotOrigin } from "../../contract/pilot-wire";
import { History, MessageText } from "./chat";
import { frameKey, PilotFrame, PilotFrameRecordView, views } from "./frames";
import { PilotModel, PilotWrites } from "./model";

declare global {
  interface Window { pilot: PilotBridge }
}

const model = new PilotModel(window.pilot);
const writes = new PilotWrites(model);
const drafts = new Map<string, string>();
const postFrame: PilotBridge["post"] = (input) => model.post(input);

function failure(status: number) {
  if (status === 409) return "狀態已更新，請確認後重試。";
  if (status === 413) return "內容超出大小上限。";
  if (status === 415) return "資料格式不受支援。";
  if (status === 403) return "此操作未獲授權。";
  return status >= 500 ? "核心無法回應，請重試。" : `操作失敗（${status}）。`;
}

function useWrite(key: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<number>();
  async function run(input: () => PilotInput) {
    setBusy(true);
    setError(undefined);
    try {
      const result = await writes.run(key, input);
      if (result && !result.ok) setError(result.status);
      return result?.ok;
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run, pending: writes.pending(key) };
}

function ErrorText({ status }: { status?: number }) {
  return status ? <div role="alert" className="error">{failure(status)}</div> : null;
}

function CreateProject({ online }: { online: boolean }) {
  const [name, setName] = useState("");
  const [open, setOpen] = useState(false);
  const write = useWrite("create");
  const pending = write.pending?.type === "create" ? write.pending : undefined;
  async function submit(event: FormEvent) {
    event.preventDefault();
    const id = pending?.id ?? crypto.randomUUID();
    if (await write.run(() => ({ type: "create", id, name: name.trim() }))) {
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

function Composer({ id, online, dispatch = false }: { id: string; online: boolean; dispatch?: boolean }) {
  const draftKey = (dispatch ? "dispatch:" : "send:") + id;
  const [text, updateText] = useState(() => drafts.get(draftKey) ?? "");
  const [composing, setComposing] = useState(false);
  function setText(value: string) {
    if (value) drafts.set(draftKey, value);
    else drafts.delete(draftKey);
    updateText(value);
  }
  const [engine, setEngine] = useState<(typeof pilotEngines)[number]>("mock");
  const write = useWrite((dispatch ? "dispatch:" : "send:") + id);
  const pending = write.pending;
  const body = pending?.type === "send" ? pending.text : pending?.type === "dispatch" ? pending.task : text;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (composing || !body.trim()) return;
    const input = { id, requestId: crypto.randomUUID() };
    if (await write.run(() => dispatch ? { ...input, type: "dispatch", task: body, engine }
      : { ...input, type: "send", text: body })) setText("");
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
  const [text, setText] = useState("");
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

function Pilot() {
  const [tab, setTab] = useState<string>();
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
    return model.connect();
  }, []);
  const { online, selected, bots, history, snapshot, before, plugins, error, olderCards, olderAttachments } = useSyncExternalStore(model.listen, model.get);
  const messages = [...new Map([...history, ...(snapshot?.messages ?? [])].map((row) => [row.id, row])).values()]
    .sort((a, b) => a.id - b.id);
  const tabs = views(plugins, "tabs");
  const activeTab = tabs.find((view) => frameKey(view) === tab);
  const cards = [...new Map([...olderCards, ...snapshot?.cards ?? []].map((card) => [card.id, card])).values()];
  const attachments = [...new Map([...olderAttachments, ...snapshot?.attachments ?? []]
    .map((file) => [`${file.messageId}:${file.id}`, file])).values()];
  const turn = snapshot?.coordinator;
  const live = turn?.live;
  return <>
    <aside>
      <div className="project-picker">
        <select aria-label="專案" value={selected ?? ""} onChange={(event) => { setTab(undefined); model.select(event.target.value); }}>
          {!bots.length && <option value="">專案</option>}
          {bots.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
        <CreateProject online={online} />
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
        {tabs.length > 0 && <nav className="tabs" aria-label="專案分頁">
          <button aria-pressed={!activeTab} onClick={() => setTab(undefined)}>聊天</button>
          {tabs.map((view) => <button key={frameKey(view)} aria-pressed={activeTab === view}
            onClick={() => setTab(frameKey(view))}>{view.title}</button>)}
        </nav>}
        {activeTab ? <PilotFrame key={snapshot.project.id + ":" + frameKey(activeTab)}
          view={activeTab} projectId={snapshot.project.id} post={postFrame} /> : <>
        <History projectId={snapshot.project.id}>
          {before !== null && <button disabled={!online} onClick={() => { void model.older(); }}>載入較早訊息</button>}
          {messages.map((row) => {
            const status = turn?.recent.find(({ messageId }) => row.id === messageId)?.status;
            return <article className={row.role === "user" ? "user" : ""} key={row.id} data-message={row.id}>
              <MessageText row={row} />
              {attachments.filter(({ messageId }) => messageId === row.id).map((file) => file.sha256
                ? <a key={file.id} download={file.name}
                  href={`${pilotOrigin}/attachments/${snapshot.project.id}/${file.messageId}/${file.id}`}>{file.name}</a>
                : <small key={file.id}>{file.name}（附件未匯入）</small>)}
              {cards.filter(({ messageId }) => messageId === row.id).map((record) => <PilotFrameRecordView key={record.id}
                record={record} plugins={plugins} projectId={snapshot.project.id} post={postFrame} />)}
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
      </>}
    </main>
  </>;
}

createRoot(document.getElementById("root")!).render(<Pilot />);
