import { useCallback, useRef, useState } from "react";
import type { z } from "zod";
import { routineList, type routine } from "../../contract/pilot-surfaces";
import type { PilotSurfaceInput } from "../../contract/pilot";
import { Icon, type IconName } from "../icons";
import { ErrorText, usePilotActions } from "./actions";
import { pageCursor, useSurfacePages, type SurfaceConnection } from "./surface-data";
import { timeLabel } from "./surface-text";

type Operation = Extract<PilotSurfaceInput, { type: "routineControl" }>["operation"];
const statuses = {
  active: "啟用", paused: "暫停", cancelled: "已取消", pending_delivery: "等待送出", fired: "已觸發",
  delivery_uncertain: "送出狀態待核對",
};
const operationLabels = { pause: "暫停", resume: "恢復", cancel: "取消排程" };
const operationIcons: Record<Operation, IconName> = { pause: "pause", resume: "play", cancel: "stop" };
const kinds = { once: "單次", recurring: "週期", watch: "監看" };
const statusTone = {
  active: "running", paused: "waiting", cancelled: "stale", pending_delivery: "decision", fired: "ready", delivery_uncertain: "stale",
} as const;

function RoutineRow({ id, row, enabled, refresh }: {
  id: string; row: z.infer<typeof routine>; enabled: boolean; refresh(): void;
}) {
  const { post } = usePilotActions();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<number>();
  const options: Operation[] = row.status === "active" ? ["pause", "cancel"] :
    row.status === "paused" ? ["resume", "cancel"] : [];
  const [armed, setArmed] = useState(false);
  async function apply(operation: Operation) {
    if (!enabled || lock.current || !options.includes(operation)) return;
    if (operation === "cancel" && !armed) { setArmed(true); return; }
    lock.current = true;
    setBusy(true);
    setError(undefined);
    setArmed(false);
    try {
      const result = await post({ type: "routineControl", id, routineId: row.id, operation });
      if (!result.ok) setError(result.status);
    } finally {
      refresh();
      lock.current = false;
      setBusy(false);
    }
  }
  return <article className="surface-card routine-card" data-status={row.status}>
    <span className="routine-mark" aria-hidden="true"><Icon name={row.kind === "recurring" ? "refresh" : row.kind === "watch" ? "safari" : "clock"} size={14} /></span>
    <div className="routine-main">
      <strong>{row.task}</strong>
      <small>{kinds[row.kind]} · {row.at ? timeLabel(row.at) : row.cron} · {row.timezone}</small>
    </div>
    <span className="status-pill" data-status={statusTone[row.status]}>{statuses[row.status]}</span>
    <div className="routine-actions" role="group" aria-label={row.task + " 操作"} onBlur={() => setArmed(false)}>
      {options.map((operation) => <button key={operation} className="bar-icon" data-armed={operation === "cancel" && armed}
        disabled={!enabled || busy} aria-label={operationLabels[operation]} title={operation === "cancel" && armed ? "再按一次確認取消排程" : operationLabels[operation]}
        onClick={() => void apply(operation)}><Icon name={operationIcons[operation]} size={14} /></button>)}
    </div>
    <ErrorText status={error} />
  </article>;
}

export function RoutinesView({ id, connection }: { id: string; connection: SurfaceConnection }) {
  const request = useCallback((before?: string) => ({ type: "routines" as const, id, before }), [id]);
  const page = useSurfacePages(routineList, request, pageCursor<string>, connection);
  const rows = page.pages.flatMap(({ routines }) => routines);
  return <div className="routines-page">
    <section className="panel" aria-label="排程">
      <header className="panel-head"><Icon name="clock" size={14} /><h2>排程</h2><span className="count">{rows.length}</span>
        <span className="grow" />
        <button className="bar-icon" aria-label="重新載入排程" title="重新載入排程" disabled={!connection.online || page.loading}
          onClick={page.retry}><Icon name="refresh" size={14} /></button>
      </header>
      <ErrorText status={page.error} />
      {!!page.pages.length && !rows.length && <p className="empty-note">目前沒有排程。</p>}
      <div className="routine-list">
        {rows.map((row) => <RoutineRow key={row.id} row={row} id={id} refresh={page.retry}
          enabled={connection.online && !page.loading && !page.error} />)}
      </div>
      {page.more && <button className="soft-button" disabled={page.loading || !connection.online} onClick={page.more}>載入更多排程</button>}
    </section>
  </div>;
}
