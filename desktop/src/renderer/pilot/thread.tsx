import { useCallback, useState, type FormEvent } from "react";
import { surfaceThread, type SurfaceRoute } from "../../contract/pilot-surfaces";
import { Icon } from "../icons";
import { ErrorText, useDraft, usePilotActions, useWrite } from "./actions";
import { History, MessageText } from "./chat";
import { ComposerShell, SendButton, sendOnEnter } from "./composer";
import { HtmlRenders } from "./html-render";
import { pageCursor, routeHash, useSurfacePages, type SurfaceConnection } from "./surface-data";

export const jobLabel = {
  queued: "等待中", running: "執行中", completed: "已完成", interrupted: "已取消", failed: "執行失敗",
};

export function ThreadDrawer({ route, title, connection, close, clearScope }: {
  route: SurfaceRoute; title: string; connection: SurfaceConnection; close(): void; clearScope?(): void;
}) {
  const { machineId } = usePilotActions();
  const key = routeHash(route);
  const { projectId, surfaceId, entityId } = route;
  const request = useCallback((before?: number) => ({
    type: "surfaceThread" as const, id: projectId, target: { surfaceId, entityId }, before,
  }), [projectId, surfaceId, entityId]);
  const page = useSurfacePages(surfaceThread, request, pageCursor<number>, connection);
  const [draft, setDraft] = useDraft("thread:" + key);
  const [composing, setComposing] = useState(false);
  const write = useWrite("thread:" + key);
  const pending = write.pending?.type === "surfaceSend" ? write.pending : undefined;
  const body = pending?.text ?? draft;
  const current = page.pages[0];
  const messages = [...page.pages].reverse().flatMap((row) => row.messages);
  const writable = connection.online && current?.execution === "available" && !page.error;

  async function send(event: FormEvent) {
    event.preventDefault();
    if (composing || !writable || !body.trim()) return;
    const result = await write.run(() => ({
      type: "surfaceSend", id: projectId, target: { surfaceId, entityId }, requestId: crypto.randomUUID(), text: body,
    }));
    if (result?.ok) setDraft("");
    if (result?.ok || result?.status === 409 || result?.status === 403) page.retry();
  }

  return <section className="thread-drawer" aria-label={title + " 對話"}>
    <header className="thread-head">
      <span className="thread-avatar" aria-hidden="true"><Icon name="sparkles" size={13} /></span>
      <div className="thread-title"><strong>{title}</strong><small>主 Bot</small></div>
      <button className="bar-icon" aria-label="關閉對話" title="關閉對話" onClick={close}><Icon name="xmark" size={14} /></button>
    </header>
    <div className="thread-scope">
      <small>範圍</small>
      {entityId
        ? <span className="scope-chip static" title={entityId}><span className="scope-chip-id">{entityId}</span>
          {clearScope && <button type="button" aria-label="改為整個 Surface" title="改為整個 Surface" onClick={clearScope}>
            <Icon name="xmark" size={11} /></button>}</span>
        : <span className="scope-chip static muted">整個 Surface</span>}
    </div>
    <ErrorText status={page.error} />
    {page.error && <button className="soft-button" disabled={!connection.online} onClick={page.retry}><Icon name="refresh" size={13} />重新載入對話</button>}
    <History projectId={key}>
      {page.more && <button className="soft-button" disabled={page.loading || !connection.online} onClick={page.more}>載入較早訊息</button>}
      {current && !messages.length && <p className="empty-note">這個範圍還沒有訊息。</p>}
      {messages.map((row) => <div className="thread-turn" key={row.sequence} data-message={row.sequence}>
        <article className="user">{row.text}</article>
        {(row.reply || !!row.htmlRenders?.length) && <article>
          {row.reply && <MessageText row={{ id: row.sequence, text: row.reply, role: "coordinator" }} />}
          <HtmlRenders machineId={machineId} projectId={projectId} renders={row.htmlRenders} />
        </article>}
        {(row.status !== "completed" || !row.reply) &&
          <small className="turn-status" data-status={row.status}>{row.exitPending ? "等待引擎退出" : jobLabel[row.status]}</small>}
      </div>)}
    </History>
    {current?.execution === "verified-engine-required" && <p className="empty-note" role="status">這個專案需要已驗證的 Surface 引擎才能送出訊息。</p>}
    {current?.execution === "thread-unavailable" && <p className="empty-note" role="status">這個 Surface 提供唯讀對話記錄。</p>}
    {current?.execution === "available" && <ComposerShell onSubmit={send} error={<ErrorText status={write.error} />}
      tools={<span className="cx-scope" title={entityId ? "範圍：" + entityId : "範圍：整個 Surface"}>
        <Icon name="sparkles" size={13} />{entityId ?? "整個 Surface"}</span>}
      send={<SendButton label={pending ? "重試送出" : "送出"} icon={pending ? "refresh" : "arrowUp"}
        disabled={!writable || write.busy || composing || !body.trim()} />}>
      <textarea rows={2} maxLength={8192} aria-label="Surface 訊息" placeholder="傳訊息給這個 Surface 的主 Bot"
        readOnly={write.busy || !!pending} value={body} onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)} onKeyDown={(event) => sendOnEnter(event, composing)}
        onChange={(event) => setDraft(event.target.value)} />
    </ComposerShell>}
  </section>;
}
