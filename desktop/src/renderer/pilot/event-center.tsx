import { useCallback, useEffect, useState } from "react";
import { eventCenter, type EventCenterSnapshot } from "../../contract/pilot-surfaces";
import type { PilotApproval, PilotSnapshot, PilotTarget } from "../../contract/pilot";
import { Icon } from "../icons";
import { ErrorText, useDraft, useWrite } from "./actions";
import { pageCursor, useSurfacePages, type SurfaceConnection } from "./surface-data";
import { surfaceIcons, surfaceTitles, timeLabel } from "./surface-text";

type Decision = EventCenterSnapshot["pending"][number];
const outcomeLabels = new Map([
  ["approved", "已核准"], ["rejected", "已拒絕"], ["expired", "已逾期"],
  ["withdrawn", "已撤回"], ["superseded", "已替換"],
]);

export function SourceLink({ target, open, label }: {
  target: PilotTarget; open(target: PilotTarget): void; label?: string;
}) {
  const name = label ?? surfaceTitles.get(target.surfaceId) ?? target.surfaceId;
  const icon = surfaceIcons.get(target.surfaceId);
  return <button className="text-button source-link" title={`跳到 ${name}${target.entityId ? " · " + target.entityId : ""}`}
    onClick={() => open({ surfaceId: target.surfaceId, entityId: target.entityId })}>
    {icon && <Icon name={icon} size={12} />}<span>{name}</span>
    {target.entityId && <span className="source-id">{target.entityId}</span>}<Icon name="arrowUpRight" size={11} />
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
  return <article className="surface-card decision" data-priority="1" data-answered={answered}>
    <header className="decision-head">
      <span className="level-pill" data-level="1">P1</span>
      <strong className="decision-gate">{item.gate}</strong>
    </header>
    <div className="decision-meta">
      <small className="decision-time"><Icon name="clock" size={11} />{item.dueAt === null ? timeLabel(item.requestedAt) : "期限 " + timeLabel(item.dueAt)}</small>
      <span className="grow" />
      <SourceLink target={item} open={open} />
    </div>
    {item.evidence.length > 0 && <div className="evidence-row">
      <small>證據</small>
      {item.evidence.map((ref, index) => ref.available
        ? <SourceLink key={index} target={ref} label={`證據 ${index + 1}`} open={open} />
        : <small className="evidence-missing" key={index}>證據 {index + 1} 無法存取</small>)}
    </div>}
    <div className="decision-options" role="group" aria-label="決策選項">
      {options.map((option) => <button key={option.id} className="option-button" data-result={option.result}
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
    {answered && <small className="decision-done"><Icon name="check" size={12} />已提交</small>}
    {stale && !answered && <small className="decision-done warn">證據無法存取，暫不能拍板</small>}
    <ErrorText status={write.error} />
  </article>;
}

const noApprovals: readonly PilotApproval[] = [];

function EngineRequest({ projectId, card, enabled }: {
  projectId: string; card: PilotApproval; enabled: boolean;
}) {
  const key = `approval:${projectId}:${card.id}:${card.version}`;
  const [text, setText] = useDraft(key);
  const write = useWrite(key);
  const [answered, setAnswered] = useState(false);
  const pending = write.pending?.type === "decide" ? write.pending.decision : undefined;
  const reply = card.kind === "reply";
  const disabled = !enabled || write.busy || answered;

  async function decide(choice?: "allow" | "deny") {
    if (disabled || (pending?.kind === "approve" && pending.decision !== choice)) return;
    if (reply ? !(pending?.kind === "reply" || text.trim()) : !choice) return;
    const result = await write.run(() => ({
      type: "decide", id: card.id, decision: choice
        ? { kind: "approve", version: card.version, decision: choice }
        : { kind: "reply", version: card.version, text },
    }));
    if (result?.ok) {
      setText("");
      setAnswered(true);
    }
  }

  return <article className="surface-card decision" data-priority="1" data-answered={answered}>
    <header className="decision-head">
      <span className="level-pill" data-level="1">P1</span>
      <strong className="decision-gate">{reply ? "引擎請求回覆" : "引擎請求核准"}</strong>
    </header>
    <p className="engine-request-prompt">{card.prompt}</p>
    {reply ? <form onSubmit={(event) => { event.preventDefault(); void decide(); }}>
      <textarea aria-label="回覆內容" rows={2} required maxLength={8192} readOnly={disabled || !!pending}
        value={pending?.kind === "reply" ? pending.text : text} onChange={(event) => setText(event.target.value)} />
      <div className="decision-options">
        <button className="option-button" disabled={disabled || !(pending || text.trim())}>{pending ? "重試回覆" : "回覆"}</button>
      </div>
    </form> : <div className="decision-options" role="group" aria-label="引擎核准選項">
      <button type="button" className="option-button" data-result="approved"
        disabled={disabled || (pending?.kind === "approve" && pending.decision !== "allow")}
        onClick={() => void decide("allow")}>{pending?.kind === "approve" && pending.decision === "allow" ? "重試允許" : "允許"}</button>
      <button type="button" className="option-button" data-result="rejected"
        disabled={disabled || (pending?.kind === "approve" && pending.decision !== "deny")}
        onClick={() => void decide("deny")}>{pending?.kind === "approve" && pending.decision === "deny" ? "重試拒絕" : "拒絕"}</button>
    </div>}
    {answered && <small className="decision-done"><Icon name="check" size={12} />已提交</small>}
    <ErrorText status={write.error} />
  </article>;
}

export function EventCenterView({ id, connection, open, markSeen, approvals = noApprovals,
  approvalPermissions, approvalOnline }: {
  id: string; connection: SurfaceConnection; open(target: PilotTarget): void;
  markSeen(deliveryIds: string[]): void;
  approvals?: readonly PilotApproval[];
  approvalPermissions?: PilotSnapshot["permissions"];
  approvalOnline?: boolean;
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
  const decisions = current?.pending ?? [];
  const pendingCount = decisions.length + approvals.length;
  const levelCount = [0, 1, 2].map((level) =>
    events.filter((row) => row.priority === level).length + (level === 1 ? pendingCount : 0));
  return <div className="event-center">
    <ErrorText status={page.error} />
    {page.error && <button className="soft-button" onClick={page.retry} disabled={!connection.online}><Icon name="refresh" size={13} />重新載入事件</button>}
    <>
      <div className="level-summary" aria-label="事件等級統計">
        {[0, 1, 2].map((level) => <span className="level-stat" key={level} data-level={level}>
          <i />P{level}<strong>{levelCount[level]}</strong></span>)}
      </div>
      <section className="panel" aria-label="待決策">
        <header className="panel-head"><Icon name="checkCircle" size={14} /><h2>待決策</h2>
          <span className="count">{pendingCount}</span></header>
        {!pendingCount && <p className="empty-note">目前沒有待決策事項。</p>}
        <div className="decision-grid">
          {decisions.map((item) => <DecisionCard key={item.id + ":" + item.version} item={item}
            enabled={connection.online && !page.error} open={open} />)}
          {approvals.map((card) => <EngineRequest key={card.id + ":" + card.version} projectId={id} card={card}
            enabled={!!approvalOnline && !!approvalPermissions?.[card.kind]} />)}
        </div>
      </section>
      {current && <section className="panel" aria-label="事件">
        <header className="panel-head"><Icon name="bell" size={14} /><h2>事件</h2><span className="count">{visible.length}</span>
          <span className="grow" />
          <label className="select-compact" title="事件等級">
            <select aria-label="事件等級" value={filter} onChange={(event) => setFilter(event.target.value)}>
              <option value="all">全部等級</option><option value="0">P0</option>
              <option value="1">P1</option><option value="2">P2</option>
            </select><Icon name="chevronDown" size={11} />
          </label>
        </header>
        {!visible.length && <p className="empty-note">沒有符合的事件。</p>}
        <ul className="event-list">
          {visible.map(({ deliveryId, priority, payload, kind, surfaceId, entityId, recordedAt, count }) =>
            <li className="event-row" key={deliveryId} data-priority={priority}>
              <span className="level-pill" data-level={priority}>P{priority}</span>
              <div className="event-main">
                <strong>{payload.summary ?? payload.gate ?? (payload.status && outcomeLabels.get(payload.status)) ?? kind}</strong>
                <small>{timeLabel(recordedAt)}{count > 1 && ` · 已合併 ${count} 筆`}
                  {payload.outcome && " · " + payload.outcome.optionId}</small>
              </div>
              <SourceLink target={{ surfaceId, entityId: entityId ?? undefined }} open={open} />
            </li>)}
        </ul>
        {page.more && <button className="soft-button" disabled={!connection.online || page.loading} onClick={page.more}>載入較早事件</button>}
      </section>}
    </>
  </div>;
}
