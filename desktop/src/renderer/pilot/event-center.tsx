import { useCallback, useEffect, useState } from "react";
import { eventCenter, type EventCenterSnapshot } from "../../contract/pilot-surfaces";
import type { PilotTarget } from "../../contract/pilot";
import { ErrorText, useWrite } from "./actions";
import { pageCursor, useSurfacePages, type SurfaceConnection } from "./surface-data";
import { surfaceTitles, timeLabel } from "./surface-text";

type Decision = EventCenterSnapshot["pending"][number];
const outcomeLabels = new Map([
  ["approved", "已核准"], ["rejected", "已拒絕"], ["expired", "已逾期"],
  ["withdrawn", "已撤回"], ["superseded", "已替換"],
]);

export function SourceLink({ target, open, label }: {
  target: PilotTarget; open(target: PilotTarget): void; label?: string;
}) {
  return <button className="text-button" onClick={() => open({ surfaceId: target.surfaceId, entityId: target.entityId })}>
    {label ?? surfaceTitles.get(target.surfaceId) ?? target.surfaceId} ↗
  </button>;
}

function DecisionCard({ item, enabled, open }: {
  item: Decision; enabled: boolean; open(target: PilotTarget): void;
}) {
  const write = useWrite(`event:${item.projectId}:${item.id}:${item.version}`);
  const options = item.options;
  const [answered, setAnswered] = useState(false);
  const pending = write.pending?.type === "eventResolve" ? write.pending : undefined;
  const stale = item.evidence.some((ref) => !ref.available);
  return <article className="surface-card">
    <div><strong>P1 · {item.gate}</strong> <SourceLink target={item} open={open} /></div>
    <small>{item.dueAt === null ? timeLabel(item.requestedAt) : "期限 " + timeLabel(item.dueAt)}</small>
    <div className="actions surface-options">
      {item.evidence.map((ref, index) => ref.available
        ? <SourceLink key={index} target={ref} label={`證據 ${index + 1}`} open={open} />
        : <small key={index}>證據 {index + 1} 無法存取</small>)}
    </div>
    <details className="decision-options">
      <summary>{answered ? "已提交" : "選擇決策"}</summary>
      <div className="actions surface-options">
        {options.map((option) => <button key={option.id}
          disabled={!enabled || write.busy || answered || stale || (!!pending && pending.optionId !== option.id)}
          onClick={async () => {
            if (!enabled || answered || stale || (pending && pending.optionId !== option.id)) return;
            const result = await write.run(() => ({
              type: "eventResolve", id: item.projectId, decisionId: item.id, requestId: crypto.randomUUID(),
              expectedVersion: item.version, optionId: option.id,
            }));
            if (result?.ok) setAnswered(true);
          }}>{pending?.optionId === option.id ? "重試 · " + option.label : option.label}</button>)}
      </div>
    </details>
    <ErrorText status={write.error} />
  </article>;
}

export function EventCenterView({ id, connection, open, markSeen }: {
  id: string; connection: SurfaceConnection; open(target: PilotTarget): void;
  markSeen(deliveryIds: string[]): void;
}) {
  const request = useCallback((before?: number) => ({ type: "eventCenter" as const, id, before }), [id]);
  const page = useSurfacePages(eventCenter, request, pageCursor<number>, connection);
  const current = page.pages[0];
  const [filter, setFilter] = useState("all");
  useEffect(() => {
    if (current) markSeen(current.entries.map(({ deliveryId }) => deliveryId));
  }, [current, markSeen]);
  const events = [...new Map(page.pages.flatMap((row) => row.entries).map((row) => [row.deliveryId, row])).values()]
    .sort((a, b) => a.priority - b.priority || b.seq - a.seq);
  const visible = events.filter((row) => filter === "all" || String(row.priority) === filter);
  return <>
    <ErrorText status={page.error} />
    {page.error && <button onClick={page.retry} disabled={!connection.online}>重新載入事件</button>}
    {current && <>
      <section aria-label="待決策">
        <h2>待決策</h2>
        {!current.pending.length && <p>目前沒有待決策事項。</p>}
        {current.pending.map((item) => <DecisionCard key={item.id + ":" + item.version} item={item}
          enabled={connection.online && !page.error} open={open} />)}
      </section>
      <section aria-label="事件">
        <header><h2>事件</h2><select aria-label="事件等級" value={filter} onChange={(event) => setFilter(event.target.value)}>
          <option value="all">全部等級</option><option value="0">P0</option>
          <option value="1">P1</option><option value="2">P2</option>
        </select></header>
        {!visible.length && <p>沒有符合的事件。</p>}
        {visible.map(({ deliveryId, priority, payload, kind, surfaceId, entityId, recordedAt, count }) =>
          <article className="surface-card" key={deliveryId} data-priority={priority}>
            <strong>P{priority} · {payload.summary ?? payload.gate ??
              (payload.status && outcomeLabels.get(payload.status)) ?? kind}</strong>
            <div><small>{timeLabel(recordedAt)}{count > 1 && ` · 已合併 ${count} 筆`}
              {payload.outcome && " · " + payload.outcome.optionId}</small>
              {" "}<SourceLink target={{ surfaceId, entityId: entityId ?? undefined }} open={open} /></div>
          </article>)}
        {page.more && <button disabled={!connection.online || page.loading} onClick={page.more}>載入較早事件</button>}
      </section>
    </>}
  </>;
}
