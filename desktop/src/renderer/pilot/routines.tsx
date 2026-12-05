import { useCallback, useRef, useState } from "react";
import type { z } from "zod";
import { routineList, type routine } from "../../contract/pilot-surfaces";
import type { PilotSurfaceInput } from "../../contract/pilot";
import { ErrorText, usePilotActions } from "./actions";
import { pageCursor, useSurfacePages, type SurfaceConnection } from "./surface-data";
import { timeLabel } from "./surface-text";

type Operation = Extract<PilotSurfaceInput, { type: "routineControl" }>["operation"];
const statuses = {
  active: "啟用", paused: "暫停", cancelled: "已取消", pending_delivery: "等待送出", fired: "已觸發",
  delivery_uncertain: "送出狀態待核對",
};
const operationLabels = { pause: "暫停", resume: "恢復", cancel: "取消排程" };

function RoutineRow({ id, row, enabled, refresh }: {
  id: string; row: z.infer<typeof routine>; enabled: boolean; refresh(): void;
}) {
  const { post } = usePilotActions();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<number>();
  const options: Operation[] = row.status === "active" ? ["pause", "cancel"] :
    row.status === "paused" ? ["resume", "cancel"] : [];
  const [choice, setChoice] = useState<Operation | "">("");
  return <article className="surface-card">
    <strong>{row.task}</strong>
    <small>{statuses[row.status]} · {row.at ? timeLabel(row.at) : row.cron} · {row.timezone}</small>
    {!!options.length && <form className="actions" onSubmit={async (event) => {
      event.preventDefault();
      if (!enabled || lock.current || !choice || !options.includes(choice)) return;
      lock.current = true;
      setBusy(true);
      setError(undefined);
      setChoice("");
      try {
        const result = await post({ type: "routineControl", id, routineId: row.id, operation: choice });
        if (!result.ok) setError(result.status);
      } finally {
        refresh();
        lock.current = false;
        setBusy(false);
      }
    }}>
      <select value={choice} aria-label={row.task + " 操作"} disabled={!enabled || busy}
        onChange={(event) => setChoice(options.find((option) => option === event.target.value) ?? "")}>
        <option value="">操作</option>
        {options.map((operation) => <option key={operation} value={operation}>{operationLabels[operation]}</option>)}
      </select>
      <button disabled={!enabled || busy || !choice}>套用</button>
    </form>}
    <ErrorText status={error} />
  </article>;
}

export function RoutinesView({ id, connection }: { id: string; connection: SurfaceConnection }) {
  const request = useCallback((before?: string) => ({ type: "routines" as const, id, before }), [id]);
  const page = useSurfacePages(routineList, request, pageCursor<string>, connection);
  const rows = page.pages.flatMap(({ routines }) => routines);
  return <>
    <ErrorText status={page.error} />
    {page.error && <button disabled={!connection.online} onClick={page.retry}>重新載入排程</button>}
    {!!page.pages.length && !rows.length && <p>目前沒有排程。</p>}
    {rows.map((row) => <RoutineRow key={row.id} row={row} id={id} refresh={page.retry}
      enabled={connection.online && !page.loading && !page.error} />)}
    {page.more && <button disabled={page.loading || !connection.online} onClick={page.more}>載入更多排程</button>}
  </>;
}
