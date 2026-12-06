import { useMemo, type CSSProperties, type ReactNode } from "react";
import { researchSurface, workstreamData, type SurfaceEntity } from "../../contract/pilot-surfaces";
import type { PilotTarget } from "../../contract/pilot";
import { Icon } from "../icons";
import { timeLabel } from "./surface-text";

type Workstream = { row: SurfaceEntity; data: ReturnType<typeof workstreamData.parse> };
type Status = Workstream["data"]["status"];
const stages = new Map<Status, string>([
  ["decision", "等待決策"], ["running", "執行中"], ["waiting", "暫停／等待"], ["ready", "已就緒"],
]);
const staleAfter = 30 * 60_000;
// Gantt geometry (px). Bars and dependency curves are placed from these, so no layout measuring is needed.
const label = 188, col = 148, head = 44, rowHeight = 38, barHeight = 26;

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

function progressOf(row: SurfaceEntity) {
  const done = row.observations.reduce((sum, { payload }) => sum + payload.done, 0);
  const total = row.observations.reduce((sum, { payload }) => sum + payload.total, 0);
  return total ? done / total : undefined;
}

function Section({ icon, title, count, aside, children }: {
  icon: "grid" | "chip" | "flask" | "workflow"; title: string; count?: number; aside?: ReactNode; children: ReactNode;
}) {
  return <section className="panel" aria-label={title}>
    <header className="panel-head">
      <Icon name={icon} size={14} /><h2>{title}</h2>{count !== undefined && <span className="count">{count}</span>}
      <span className="grow" />{aside}
    </header>
    {children}
  </section>;
}

function Gantt({ ordered, levels, selected, select }: {
  ordered: Workstream[]; levels: Map<string, number>; selected?: string; select(id: string): void;
}) {
  const stageCount = Math.max(1, ...levels.values());
  const columns = Array.from({ length: stageCount }, (_, index) => index + 1);
  const index = new Map(ordered.map(({ row }, position) => [row.id, position]));
  const stageOf = (id: string) => levels.get(id) ?? stageCount + 1;
  const width = label + (stageCount + (ordered.some(({ row }) => !levels.has(row.id)) ? 1 : 0)) * col;
  const height = head + ordered.length * rowHeight;
  const barX = (id: string) => label + (stageOf(id) - 1) * col + 10;
  const barY = (id: string) => head + (index.get(id) ?? 0) * rowHeight + (rowHeight - barHeight) / 2;
  const links = ordered.flatMap(({ row, data }) => data.dependsOn.filter((dep) => index.has(dep)).map((dep) => {
    const x1 = barX(dep) + col - 20, y1 = barY(dep) + barHeight / 2;
    const x2 = barX(row.id), y2 = barY(row.id) + barHeight / 2;
    return { key: dep + ">" + row.id, hot: selected === row.id || selected === dep,
      path: `M${x1} ${y1} C${x1 + 26} ${y1},${x2 - 26} ${y2},${x2} ${y2}` };
  }));
  return <div className="gantt-scroll">
    <div className="gantt" style={{ width, height }} role="list" aria-label="工作線依賴時間軸（依賴階段）">
      {columns.map((level) => {
        const members = ordered.filter(({ row }) => stageOf(row.id) === level);
        const running = members.filter(({ data }) => data.status === "running").length;
        return <div className="gantt-stage" key={level} style={{ left: label + (level - 1) * col, width: col, height }}>
          <div className="gantt-stage-head"><strong>階段 {level}</strong>
            <small>{members.length} 條{running > 0 && ` · ${running} 執行中`}</small></div>
        </div>;
      })}
      {ordered.map(({ row }, position) => <div className="gantt-rule" key={row.id} data-selected={selected === row.id}
        style={{ top: head + position * rowHeight, height: rowHeight }} />)}
      <svg className="gantt-links" width={width} height={height} aria-hidden="true">
        {links.map(({ key, path, hot }) => <path key={key} d={path} data-hot={hot} />)}
      </svg>
      {ordered.map(({ row, data }, position) => {
        const progress = progressOf(row);
        const stale = row.stale || Date.now() - data.observedAt > staleAfter;
        return <div role="listitem" className="gantt-name" key={row.id} style={{ top: head + position * rowHeight, height: rowHeight, width: label }}>
          <span className="gantt-title" title={data.title}>{data.title}</span>
          <small>{data.owner}{data.priority === "required" && " · 必交"}</small>
          <button type="button" className="gantt-bar" data-status={data.status} data-selected={selected === row.id} data-stale={stale}
            style={{ left: barX(row.id), top: (rowHeight - barHeight) / 2, width: col - 20 }}
            onClick={() => select(row.id)} title={`${data.title}\n${data.outcome}${data.blocker ? "\n阻塞：" + data.blocker : ""}${stale ? "\n資料待確認" : ""}`}>
            {progress !== undefined && <span className="gantt-fill" style={{ width: `${Math.round(progress * 100)}%` }} />}
            <span className="gantt-bar-text">{stages.get(data.status)}{progress !== undefined && ` · ${Math.round(progress * 100)}%`}</span>
            {data.priority === "required" && <i className="gantt-flag" aria-hidden="true" />}
          </button>
        </div>;
      })}
    </div>
  </div>;
}

function Detail({ item, titles, select }: { item: Workstream; titles: Map<string, string>; select(id: string): void }) {
  const { row, data } = item;
  const blocker = row.blocker?.payload.state === "cleared" ? "阻塞已解除" : row.blocker?.payload.summary ?? data.blocker;
  return <div className="ws-detail" aria-label="工作線詳情">
    <div className="ws-detail-main">
      <strong>{data.title}</strong>
      <span className="status-pill" data-status={data.status}>{stages.get(data.status)}</span>
      {row.stale && <span className="status-pill" data-status="stale">資料待確認</span>}
      {data.priority === "required" && <span className="status-pill" data-status="required">必交</span>}
    </div>
    <p>{data.outcome}</p>
    <dl>
      <dt>交付物</dt><dd>{data.deliverableIds.join("、") || "—"} · {data.owner}</dd>
      <dt>依賴</dt><dd>{data.dependsOn.length
        ? data.dependsOn.map((id) => <button className="chip-link" key={id} onClick={() => select(id)}>{titles.get(id) ?? id}</button>)
        : "無"}</dd>
      {blocker && <><dt>阻塞</dt><dd>{blocker}</dd></>}
      {row.milestone?.payload.summary && <><dt>里程碑</dt><dd>{row.milestone.payload.summary}</dd></>}
      {data.chartRule && <><dt>圖表規則</dt><dd>{data.chartRule}</dd></>}
      <dt>觀測</dt><dd title={data.source}><time dateTime={new Date(data.observedAt).toISOString()}>{timeLabel(data.observedAt)}</time> · {data.source}</dd>
    </dl>
  </div>;
}

function Resources({ rows, select, selected }: { rows: Workstream[]; select(id: string): void; selected?: string }) {
  const lanes = new Map<string, { kind: "GPU" | "CPU"; entries: { id: string; occupant: string; observedAt: number; stale: boolean; status: Status }[] }>();
  for (const { row, data } of rows) {
    for (const { host, kind, device, occupant, observedAt } of data.resources) {
      const key = `${host} · ${device}`;
      const lane = lanes.get(key) ?? { kind, entries: [] };
      lane.entries.push({ id: row.id, occupant, observedAt, stale: Date.now() - observedAt > staleAfter, status: data.status });
      lanes.set(key, lane);
    }
  }
  const sorted = [...lanes.entries()].sort(([a, x], [b, y]) => x.kind.localeCompare(y.kind) || a.localeCompare(b));
  return <Section icon="chip" title="GPU／CPU 資源" count={sorted.length}
    aside={<span className="legend"><i data-status="running" />執行中<i data-status="decision" />等待<i data-status="ready" />就緒<i data-stale="true" />待確認</span>}>
    {!sorted.length && <p className="empty-note">尚無資源觀測。</p>}
    {sorted.map(([lane, { kind, entries }]) => {
      const conflict = new Set(entries.map(({ occupant }) => occupant)).size > 1;
      return <div className="resource-lane" key={lane}>
        <div className="lane-label" title={`${kind} · ${lane}`}>
          <span className="kind-chip" data-kind={kind}>{kind}</span>
          <span className="lane-name">{lane}</span>
          {conflict && <span className="status-pill" data-status="stale">佔用待核對</span>}
        </div>
        <div className="lane-track">
          {entries.sort((a, b) => a.observedAt - b.observedAt).map(({ id, occupant, observedAt, stale, status }, position) =>
            <button key={id + ":" + position} className="lane-block" data-status={status} data-stale={stale} data-selected={selected === id}
              onClick={() => select(id)} title={`${occupant}\n${timeLabel(observedAt)}${stale ? "\n資料待確認" : ""}`}>
              <strong>{occupant}</strong><small>{timeLabel(observedAt)}{stale && " · 待確認"}</small>
            </button>)}
        </div>
      </div>;
    })}
  </Section>;
}

function Matrix({ rows, select, open }: { rows: Workstream[]; select(id: string): void; open(target: PilotTarget): void }) {
  const groups = rows.filter(({ row }) => row.observations.length);
  const cohorts = [...new Set(groups.flatMap(({ row }) => row.observations.map(({ payload }) => payload.cohort)))];
  const template = { gridTemplateColumns: `minmax(150px, 190px) repeat(${Math.max(1, cohorts.length)}, minmax(72px, 1fr))` };
  return <Section icon="grid" title="實驗矩陣" count={groups.reduce((sum, { row }) => sum + row.observations.length, 0)}
    aside={<span className="legend scale"><small>0%</small><i className="scale-bar" /><small>100%</small></span>}>
    {!groups.length && <p className="empty-note">尚無實驗進度觀測。</p>}
    {!!groups.length && <div className="heatmap" style={template} role="table" aria-label="實驗矩陣">
      <div className="hm-corner" role="columnheader">Run／指標</div>
      {cohorts.map((cohort) => <div className="hm-col" key={cohort} role="columnheader">{cohort}</div>)}
      {groups.map(({ row, data }) => {
        const runs = [...new Set(row.observations.map(({ payload }) => payload.runId + "\n" + payload.metric))];
        return <div className="hm-group" key={row.id} role="rowgroup">
          <button className="hm-group-title" onClick={() => select(row.id)} style={{ gridColumn: "1 / -1" }}>
            <Icon name="workflow" size={12} />{data.title}</button>
          {runs.map((run) => {
            const [runId, metric] = run.split("\n");
            return <div className="hm-row" key={run} role="row">
              <div className="hm-label" role="rowheader" title={`${runId} · ${metric}`}><strong>{metric}</strong><small>{runId}</small></div>
              {cohorts.map((cohort) => {
                const hit = row.observations.find(({ payload }) => payload.runId === runId && payload.metric === metric && payload.cohort === cohort);
                if (!hit) return <div className="hm-cell empty" key={cohort} role="cell">—</div>;
                const { payload, conflict, stale } = hit;
                const ratio = payload.done / payload.total;
                const evidence = payload.evidence;
                return <div className="hm-cell" key={cohort} role="cell" data-conflict={conflict} data-stale={stale} data-done={ratio >= 1}
                  style={{ "--heat": `${Math.round(Math.min(1, ratio) * 100)}%` } as CSSProperties}
                  title={`${metric} · ${runId} · ${cohort}\n${payload.done} / ${payload.total}\n${timeLabel(payload.observedAt)}` +
                    (conflict ? "\n來源衝突" : "") + (stale ? "\n資料待確認" : "")}>
                  <button className="hm-main" onClick={() => select(row.id)}>
                    <strong>{Math.round(ratio * 100)}%</strong><small>{payload.done}/{payload.total}</small></button>
                  {(conflict || stale) && <span className="hm-flag" aria-label={conflict ? "來源衝突" : "資料待確認"}>!</span>}
                  {evidence.available
                    ? <button className="hm-evidence" aria-label="開啟證據" title="開啟證據" onClick={() => open(evidence)}>
                      <Icon name="arrowUpRight" size={11} /></button>
                    : <span className="hm-lock" title="證據無法存取">無證據</span>}
                </div>;
              })}
            </div>;
          })}
        </div>;
      })}
    </div>}
  </Section>;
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
  if (!rows.length) return <p className="empty-note">尚無研究工作線。</p>;
  const current = rows.find(({ row }) => row.id === selected);
  const counts = (["running", "decision", "waiting", "ready"] as const)
    .map((status) => [status, rows.filter(({ data }) => data.status === status).length] as const).filter(([, n]) => n);
  return <div className="research">
    <Section icon="workflow" title="工作線" count={rows.length}
      aside={<span className="legend">{counts.map(([status, n]) => <span key={status}><i data-status={status} />{stages.get(status)} {n}</span>)}</span>}>
      <Gantt ordered={ordered} levels={levels} selected={selected} select={select} />
      {current ? <Detail item={current} titles={titles} select={select} />
        : <p className="empty-note">點選工作線，右側對話會帶入該工作線的範圍。</p>}
    </Section>
    <Resources rows={ordered} select={select} selected={selected} />
    <Matrix rows={ordered} select={select} open={open} />
  </div>;
}
