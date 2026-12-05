import { useMemo } from "react";
import { researchSurface, workstreamData, type SurfaceEntity } from "../../contract/pilot-surfaces";
import type { PilotTarget } from "../../contract/pilot";
import { timeLabel } from "./surface-text";

type Workstream = { row: SurfaceEntity; data: ReturnType<typeof workstreamData.parse> };
const stages = new Map([
  ["decision", "等待決策"], ["running", "執行中"], ["waiting", "暫停／等待"], ["ready", "已就緒"],
]);

function dependencyLevels(rows: Workstream[]) {
  const levels = new Map<string, number>();
  const pending = new Map(rows.map((item) => [item.row.id, item]));
  while (pending.size) {
    let advanced = false;
    for (const [id, { data }] of pending) {
      if (data.dependsOn.some((dep) => pending.has(dep))) continue;
      levels.set(id, 1 + Math.max(0, ...data.dependsOn.map((dep) => levels.get(dep) ?? 0)));
      pending.delete(id);
      advanced = true;
    }
    if (!advanced) break;
  }
  return levels;
}

export function ResearchView({ entities, selected, open }: {
  entities: SurfaceEntity[]; selected?: string; open(target: PilotTarget): void;
}) {
  const rows = useMemo(() => entities.flatMap((row) => {
    const parsed = workstreamData.safeParse(row.data);
    return parsed.success ? [{ row, data: parsed.data }] : [];
  }), [entities]);
  const levels = useMemo(() => dependencyLevels(rows), [rows]);
  const titles = new Map(rows.map(({ row, data }) => [row.id, data.title]));
  const ordered = [...rows].sort((a, b) => (levels.get(a.row.id) ?? 0) - (levels.get(b.row.id) ?? 0) ||
    a.data.observedAt - b.data.observedAt);
  function select(id: string) { open({ surfaceId: researchSurface, entityId: id }); }
  const lanes = new Map<string, { id: string; occupant: string; observedAt: number; stale: boolean }[]>();
  for (const { row, data } of rows) {
    for (const { host, kind, device, occupant, observedAt } of data.resources) {
      const key = `${host} · ${kind} · ${device}`;
      const entries = lanes.get(key) ?? [];
      entries.push({ id: row.id, occupant, observedAt, stale: Date.now() - observedAt > 30 * 60_000 });
      lanes.set(key, entries);
    }
  }
  if (!rows.length) return <p>尚無研究工作線。</p>;
  const stageCount = Math.max(1, ...levels.values());
  const timeline = new Map<number, Workstream[]>();
  for (const item of ordered) {
    const level = levels.get(item.row.id) ?? stageCount + 1;
    const owners = timeline.get(level) ?? [];
    owners.push(item);
    timeline.set(level, owners);
  }
  return <>
    <section aria-label="工作線">
      <h2>工作線</h2>
      <ol className="dependency-timeline" aria-label="工作線依賴時間軸（依賴階段）">
        {[...timeline.entries()].map(([level, items]) => <li key={level}>
          <small>階段 {level}</small>
          {items.map(({ row, data }) => <button key={row.id} data-selected={selected === row.id}
            onClick={() => select(row.id)} title={data.outcome}>{data.title}</button>)}
        </li>)}
      </ol>
      <div className="surface-table"><table>
        <thead><tr><th>工作線／交付物</th><th>依賴</th><th>狀態</th><th>觀測時間</th></tr></thead>
        <tbody>{ordered.map(({ row, data }) => <tr key={row.id} data-selected={selected === row.id}>
          <td><button className="text-button" onClick={() => select(row.id)}>{data.title}</button>
            <small>{data.deliverableIds.join("、")} · {data.owner}{data.priority === "required" && " · 必交"}</small>
            <small>{data.outcome}</small></td>
          <td>{data.dependsOn.map((id) => <button className="text-button" key={id} onClick={() => select(id)}>
            {titles.get(id) ?? id}
          </button>)}</td>
          <td>{stages.get(data.status)}{row.stale && <small>資料待確認</small>}
            <small>{row.blocker?.payload.state === "cleared" ? "阻塞已解除" : row.blocker?.payload.summary ?? data.blocker}</small>
            {row.milestone?.payload.summary && <small>{row.milestone.payload.summary}</small>}
            {data.chartRule && <small>圖表規則 · {data.chartRule}</small>}</td>
          <td title={data.source}><time dateTime={new Date(data.observedAt).toISOString()}>{timeLabel(data.observedAt)}</time>
            <small>{data.source}</small></td>
        </tr>)}</tbody>
      </table></div>
    </section>
    <section aria-label="GPU 與 CPU 資源">
      <h2>GPU／CPU 資源</h2>
      {!lanes.size && <p>尚無資源觀測。</p>}
      {[...lanes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([lane, entries]) =>
        <div className="resource-lane" key={lane}>
          <strong>{lane}</strong>
          <div>{new Set(entries.map(({ occupant }) => occupant)).size > 1 && <small>佔用資料待核對</small>}
            {entries.map(({ id, occupant, observedAt, stale }, index) => <button key={id + ":" + index}
              className="text-button" onClick={() => select(id)}>
              {occupant} · {timeLabel(observedAt)}{stale && " · 資料待確認"}
            </button>)}
          </div>
        </div>)}
    </section>
    <section aria-label="實驗矩陣">
      <h2>實驗矩陣</h2>
      {!rows.some(({ row }) => row.observations.length) && <p>尚無實驗進度觀測。</p>}
      <div className="surface-table"><table>
        <thead><tr><th>工作線</th><th>Run／Cohort</th><th>指標</th><th>進度</th><th>來源</th></tr></thead>
        <tbody>{rows.flatMap(({ row, data }) => row.observations.map(({ key, producer, payload, conflict, stale }) => {
          const evidence = payload.evidence;
          return (
            <tr key={JSON.stringify([row.id, key, producer])}>
                <td><button className="text-button" onClick={() => select(row.id)}>{data.title}</button></td>
                <td>{payload.runId} · {payload.cohort}</td><td>{payload.metric}</td>
                <td><progress value={payload.done} max={payload.total} aria-label={payload.metric} />
                  <small>{payload.done} / {payload.total}{conflict && " · 來源衝突"}{stale && " · 資料待確認"}</small></td>
                <td><small>{timeLabel(payload.observedAt)}</small>
                  {evidence.available
                    ? <button className="text-button" onClick={() => open(evidence)}>開啟證據 ↗</button>
                    : <small>證據無法存取</small>}</td>
            </tr>
          );
        }))}</tbody>
      </table></div>
    </section>
  </>;
}
