import { useCallback, useState, type FormEvent } from "react";
import { surfaceThread, type SurfaceRoute } from "../../contract/pilot-surfaces";
import { ErrorText, useWrite } from "./actions";
import { HtmlRenders } from "./html-render";
import { History, MessageText } from "./chat";
import { pageCursor, routeHash, useSurfacePages, type SurfaceConnection } from "./surface-data";

const drafts = new Map<string, string>();
export const jobLabel = {
  queued: "等待中", running: "執行中", completed: "已完成", interrupted: "已取消", failed: "執行失敗",
};

export function ThreadDrawer({ route, title, connection, close }: {
  route: SurfaceRoute; title: string; connection: SurfaceConnection; close(): void;
}) {
  const key = routeHash(route);
  const { projectId, surfaceId, entityId } = route;
  const request = useCallback((before?: number) => ({
    type: "surfaceThread" as const, id: projectId, target: { surfaceId, entityId }, before,
  }), [projectId, surfaceId, entityId]);
  const page = useSurfacePages(surfaceThread, request, pageCursor<number>, connection);
  const [draft, setDraft] = useState(() => drafts.get(key) ?? "");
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
    if (result?.ok) {
      drafts.delete(key);
      setDraft("");
    }
    if (result?.ok || result?.status === 409 || result?.status === 403) page.retry();
  }

  return <section className="thread-drawer" aria-label={title + " 對話"}>
    <header><strong>{title} · 對話</strong>
      <button aria-label="關閉對話" title="關閉對話" onClick={close}>×</button>
    </header>
    {entityId && <small className="scope-id" title={entityId}>{entityId}</small>}
    <ErrorText status={page.error} />
    {page.error && <button disabled={!connection.online} onClick={page.retry}>重新載入對話</button>}
    <History projectId={key}>
      {page.more && <button disabled={page.loading || !connection.online} onClick={page.more}>載入較早訊息</button>}
      {current && !messages.length && <p>這個範圍還沒有訊息。</p>}
      {messages.map((row) => <div className="thread-turn" key={row.sequence} data-message={row.sequence}>
        <article className="user">{row.text}</article>
        {(row.reply || !!row.htmlRenders?.length) && <article>
          {row.reply && <MessageText row={{ id: row.sequence, text: row.reply, role: "coordinator" }} />}
          <HtmlRenders projectId={projectId} renders={row.htmlRenders} />
        </article>}
        {(row.status !== "completed" || !row.reply) &&
          <small>{row.exitPending ? "等待引擎退出" : jobLabel[row.status]}</small>}
      </div>)}
    </History>
    {current?.execution === "verified-engine-required" && <p role="status">這個專案需要已驗證的 Surface 引擎才能送出訊息。</p>}
    {current?.execution === "thread-unavailable" && <p role="status">這個 Surface 提供唯讀對話記錄。</p>}
    {current?.execution === "available" && <form className="composer" onSubmit={send}>
      <textarea rows={2} maxLength={8192} aria-label="Surface 訊息" placeholder="傳訊息給這個 Surface 的主 Bot"
        readOnly={write.busy || !!pending} value={body} onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)} onChange={(event) => {
          setDraft(event.target.value);
          if (event.target.value) drafts.set(key, event.target.value);
          else drafts.delete(key);
        }} />
      <div className="actions"><button disabled={!writable || write.busy || composing || !body.trim()}>
        {pending ? "重試" : "送出"}
      </button></div>
      <ErrorText status={write.error} />
    </form>}
  </section>;
}
