// The Resource dispatch tab (資源調度, design B2): an ordinary tab of every bot's tab bar on the desktop. A project bot's tab
// shows its own project (the project bot and its sub bots); the main bot's shows every project, one row each. Upper half:
// this Mac and the account quotas (DispatchSummary). Lower half: how many workers ran at once today (chart 2) above the
// workers' time lanes on the same time axis (chart 1), and today's results (chart 3). A lane opens its worker.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { BotView, SubagentRowView } from "../contract";
import type { Client } from "./client";
import { axisOf, concurrency, ENGINES, orderLanes, projectsOf, results, rowsMayBeCut, scopeOf, taskText, todayLanes,
  type Engine, type Lane, type Step } from "./dispatch-model";
import { DispatchSummary } from "./DispatchSummary";
import { EngineMark, engineNames } from "./engine-mark";
import { SatelliteBadge } from "./satellite-badge";
import { PickMark, pickTitle } from "./worker-pick";
import { Icon } from "./icons";
import type { WorkspaceView } from "./store";
import { clock } from "./worker-panel";

type OpenWorker = (botId: string, row: Pick<SubagentRowView, "id" | "subBot">) => void;
type Axis = ReturnType<typeof axisOf>;

const STATES = {
  running: ["Running", "執行中"], waiting: ["Waiting", "等待"], completed: ["Completed", "完成"], failed: ["Failed", "失敗"], stopped: ["Stopped", "停止"],
} as const;
const glyph = (status: Lane["status"]) => status === "completed" ? "✓" : status === "failed" ? "!" : "";

/** Redraws every 30 seconds so "now" moves on. */
function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

const minutes = (ms: number, zh: boolean) => {
  const total = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(total / 60), rest = total % 60;
  return zh ? (hours ? `${hours} 小時 ${rest} 分` : `${rest} 分`) : (hours ? `${hours}h ${rest}m` : `${rest}m`);
};

/** Chart 2: workers at once, stacked by engine, as steps; the dashed line is Claude's limit per bot. */
function Concurrency({ steps, peak, axis, now, height, limit, zh, mini = false }: {
  steps: Step[]; peak: number; axis: Axis; now: number; height: number; limit?: number; zh: boolean; mini?: boolean;
}) {
  const top = Math.max(peak, mini ? 1 : limit ?? 1, 1) + (mini ? 0.2 : 0.6);
  const y = (value: number) => height - value / top * (height - 2);
  const x = (at: number) => axis.x(at) * 10;
  const xs = [...steps.map(step => x(step.at)), x(now)];
  const layers = ENGINES.map((engine, layer) => {
    const sum = (step: Step, upTo: number) => ENGINES.slice(0, upTo).reduce((total, name) => total + step.counts[name], 0);
    const upper = (k: number) => y(sum(steps[k]!, layer + 1)).toFixed(1), lower = (k: number) => y(sum(steps[k]!, layer)).toFixed(1);
    if (!steps.some(step => step.counts[engine] > 0)) return null;
    let d = `M${xs[0]!.toFixed(1)},${upper(0)}`;
    for (let k = 0; k < steps.length; k++) d += ` H${xs[k + 1]!.toFixed(1)}` + (k + 1 < steps.length ? ` V${upper(k + 1)}` : "");
    d += ` V${lower(steps.length - 1)}`;
    for (let k = steps.length - 1; k >= 0; k--) d += ` H${xs[k]!.toFixed(1)}` + (k > 0 ? ` V${lower(k - 1)}` : "");
    return <path key={engine} className={"area " + engine} d={d + " Z"} />;
  });
  const limitY = !mini && limit ? y(limit) : null;
  return <div className={"dispatch-conc" + (mini ? " mini" : "")} style={{ height }}>
    <svg viewBox={`0 0 1000 ${height}`} preserveAspectRatio="none" aria-hidden="true">
      {layers}
      {limitY !== null && <line className="limit" x1="0" x2="1000" y1={limitY} y2={limitY} />}
    </svg>
    {!mini && <span className="dispatch-peak">{zh ? "高峰" : "Peak"} {peak}</span>}
    {limitY !== null && <span className="dispatch-limit" style={{ top: limitY }}><EngineMark engine="claude" size={10} />{zh ? "每 bot 上限" : "Limit per bot"} {limit}</span>}
  </div>;
}

/** Chart 3: today's ended workers by result; only the failed part is a button. */
function ResultBar({ lanes, zh, small = false, failedOpen, onFailed }: {
  lanes: Lane[]; zh: boolean; small?: boolean; failedOpen?: boolean; onFailed?: () => void;
}) {
  const res = results(lanes);
  const part = (count: number) => ({ width: `${res.total ? count / res.total * 100 : 0}%` });
  const failedTitle = zh ? `失敗 ${res.failed.length}${onFailed ? "，點一下列出" : ""}` : `Failed ${res.failed.length}${onFailed ? ", click to list" : ""}`;
  return <>
    <span className={"dispatch-rbar" + (small ? " small" : "")}>
      {res.completed > 0 && <i className="completed" style={part(res.completed)} title={(zh ? "完成 " : "Completed ") + res.completed} />}
      {res.failed.length > 0 && (onFailed
        ? <button type="button" className={"failed" + (failedOpen ? " on" : "")} style={part(res.failed.length)} title={failedTitle} aria-label={failedTitle}
          aria-expanded={failedOpen} onClick={onFailed} />
        : <i className="failed" style={part(res.failed.length)} title={failedTitle} />)}
      {res.stopped > 0 && <i className="stopped" style={part(res.stopped)} title={(zh ? "停止 " : "Stopped ") + res.stopped} />}
    </span>
    <span className="dispatch-rcount">
      <span className="wk-s completed" aria-hidden="true">✓</span><span title={STATES.completed[zh ? 1 : 0]}>{res.completed}</span>
      <span className="wk-s failed" aria-hidden="true">!</span><span title={STATES.failed[zh ? 1 : 0]}>{res.failed.length}</span>
      <span className="wk-s stopped" aria-hidden="true" /><span title={STATES.stopped[zh ? 1 : 0]}>{res.stopped}</span>
    </span>
  </>;
}

/** The failed workers of today with why (the first line of each one's result, read when the list opens). */
function FailedList({ client, lanes, zh, open, close }: { client: Client; lanes: Lane[]; zh: boolean; open: OpenWorker; close: () => void }) {
  const [why, setWhy] = useState<ReadonlyMap<string, string>>(new Map());
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    for (const lane of lanes.slice(0, 12)) {
      void client.request({ type: "subagent.view", botId: lane.owner.id, subagentId: lane.row.id }, { signal: controller.signal })
        .then(({ subagent }) => {
          const line = subagent?.id === lane.row.id ? subagent.result?.split(/\r?\n/).map(text => text.trim()).find(Boolean) : undefined;
          if (line && !controller.signal.aborted) setWhy(before => new Map(before).set(lane.key, line.slice(0, 160)));
        }).catch(() => { /* the task line stays */ });
    }
    return () => controller.abort();
  }, [client, lanes]);
  useEffect(() => {
    const outside = (event: Event) => { if (event.target instanceof Node && !box.current?.parentElement?.contains(event.target)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); close(); } };
    document.addEventListener("click", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("click", outside); document.removeEventListener("keydown", escape); };
  }, [close]);
  return <div ref={box} className="wk-menu dispatch-fails" role="menu" aria-label={zh ? "今天失敗的 worker" : "Failed today"}>
    {lanes.map(lane => <button key={lane.key} type="button" role="menuitem" className="wk-row" onClick={() => { close(); open(lane.owner.id, lane.row); }}>
      <span className="wk-s failed" aria-hidden="true">!</span>
      {lane.engine && <EngineMark engine={lane.engine} size={12} />}
      <span className="wk-nm">{lane.row.title || "Worker"}</span>
      <span className="wk-nt" title={why.get(lane.key) ?? taskText(lane.row)}>{why.get(lane.key) ?? taskText(lane.row)}</span>
      <span className="wk-tm">{clock(lane.to)}</span>
    </button>)}
  </div>;
}

function Tip({ lane, now, zh }: { lane: Lane; now: number; zh: boolean }) {
  const { row } = lane;
  const running = row.status === "running";
  const wait = running ? row.waitingOn?.title || (row.waitingForNetwork ? (zh ? "等待網路" : "Waiting for network") : "") : "";
  const facts = [row.workerModel, row.pick?.effort, `${clock(lane.from)}–${running ? (zh ? "現在" : "now") : clock(lane.to)}（${minutes((running ? now : lane.to) - lane.from, zh)}）`]
    .filter(Boolean).join(" · ");
  return <span className="dispatch-tip" role="tooltip">
    <b>{row.title || "Worker"}</b> · {STATES[lane.status][zh ? 1 : 0]}{row.host ? ` · ${zh ? "在" : "on"} ${row.host.name}` : ""}
    <span className="dispatch-tip-task">{taskText(row)}</span>
    <span className="m">{lane.engine && <EngineMark engine={lane.engine} size={11} />}
      <SatelliteBadge satellite={row.satellite} lang={zh ? "zh-Hant" : "en"} className="subagent-sat" />{facts}{wait && <><br />{wait}</>}
      {row.pick && <><br />{pickTitle(row.pick, zh ? "zh-Hant" : "en")}</>}</span>
  </span>;
}

function LaneRow({ lane, axis, now, zh, tag, open }: { lane: Lane; axis: Axis; now: number; zh: boolean; tag: string | null; open: OpenWorker }) {
  const { row, status } = lane;
  const live = row.status === "running";
  const left = axis.x(lane.from), right = axis.x(live ? now : lane.to);
  const waitWidth = lane.waitSince !== null && right > left ? (right - axis.x(lane.waitSince)) / (right - left) * 100 : 0;
  const name = row.title || "Worker";
  return <button type="button" className="dispatch-lane" data-status={status} data-worker={row.id} onClick={() => open(lane.owner.id, row)}
    aria-label={`${name}, ${STATES[status][zh ? 1 : 0]}${tag ? `, ${tag}` : ""}`}>
    <span className="who">
      <span className={`wk-s ${status}`} aria-hidden="true">{glyph(status)}</span>
      {lane.engine && <span className="dispatch-engine" title={engineNames[lane.engine]}><EngineMark engine={lane.engine} size={12} /></span>}
      <span className="wk-nm">{name}</span>
      <PickMark pick={row.pick} lang={zh ? "zh-Hant" : "en"} className="wk-pick" />
      {tag && <span className="dispatch-botag">{tag}</span>}
    </span>
    <span className="track" style={{ "--tip-x": `${right}%` } as CSSProperties}>
      <span className={`dispatch-bar ${status}${live ? " live" : ""}`} style={{ left: `${left}%`, width: `${Math.max(right - left, 0)}%` }}>
        {waitWidth > 0 && <i className="dispatch-wait" style={{ width: `${Math.min(100, waitWidth)}%` }} />}
        {lane.network && <i className="dispatch-wait-cap" />}
      </span>
      <Tip lane={lane} now={now} zh={zh} />
    </span>
  </button>;
}

/** The grid lines and the "now" line over every row, in the track column. */
function NowLayer({ axis, now }: { axis: Axis; now: number }) {
  return <div className="dispatch-nowwrap" aria-hidden="true"><span /><span className="track">
    {axis.ticks.map(at => <i key={at} className="dispatch-gl" style={{ left: `${axis.x(at)}%` }} />)}
    <i className="dispatch-now" style={{ left: `${axis.x(now)}%` }} />
  </span></div>;
}

function AxisRow({ axis, now, cut, zh }: { axis: Axis; now: number; cut: boolean; zh: boolean }) {
  return <div className="dispatch-axis">
    <span className="who">{cut && <span className="dispatch-cut" title={zh ? "每個 bot 只保留最近 100 列，今天較早的 worker 可能不在圖上" : "Each bot keeps its last 100 rows; earlier workers of today may be missing"}>
      {zh ? "較早的紀錄已截斷" : "Earlier rows cut"}</span>}</span>
    <span className="track">
      {axis.ticks.map((at, i) => <span key={at} className={"dispatch-tick" + (i % 2 ? " odd" : "")} style={{ left: `${axis.x(at)}%` }}>{clock(at).replace(/^0/, "")}</span>)}
      <b className="dispatch-now-label" style={{ left: `${axis.x(now)}%` }}>{zh ? "現在" : "Now"} {clock(now)}</b>
    </span>
  </div>;
}

function Timeline({ lanes, axis, now, zh, rootId, cut, limit, open, head }: {
  lanes: Lane[]; axis: Axis; now: number; zh: boolean; rootId: string; cut: boolean; limit?: number; open: OpenWorker; head: ReactNode;
}) {
  const [more, setMore] = useState(false);
  const { running, ended, visible, folded, span } = orderLanes(lanes);
  const { steps, peak } = concurrency(lanes, axis.from, now);
  const tag = (lane: Lane) => lane.owner.id === rootId ? null : lane.owner.name;
  const row = (lane: Lane) => <LaneRow key={lane.key} lane={lane} axis={axis} now={now} zh={zh} tag={tag(lane)} open={open} />;
  return <div className="dispatch-tl">
    <NowLayer axis={axis} now={now} />
    <div className="dispatch-tl-head"><span className="who dispatch-axis-note">{head}</span>
      <span className="track"><Concurrency steps={steps} peak={peak} axis={axis} now={now} height={56} limit={limit} zh={zh} /></span></div>
    <AxisRow axis={axis} now={now} cut={cut} zh={zh} />
    {!lanes.length && <p className="dispatch-empty">{zh ? "今天還沒有 worker" : "No workers today yet"}</p>}
    {running.length > 0 && <div className="dispatch-sec">{zh ? "進行中" : "Running"} <span className="dispatch-n">{running.length}</span></div>}
    {running.map(row)}
    {ended.length > 0 && <div className="dispatch-sec">{zh ? "今天結束" : "Ended today"} <span className="dispatch-n">{ended.length}</span>
      {folded.length > 0 && <span className="dispatch-aside">{zh ? `顯示最新 ${visible.length} 條，失敗的一律顯示` : `Newest ${visible.length}; failed always shown`}</span>}</div>}
    {visible.map(row)}
    {more && folded.map(row)}
    {folded.length > 0 && span && <button type="button" className="dispatch-more" aria-expanded={more} onClick={() => setMore(!more)}>
      <Icon name="chevronLeft" size={10} />{more ? (zh ? "收起" : "Show fewer")
        : zh ? `再顯示 ${folded.length} 條（${clock(span.from)}–${clock(span.to)}）` : `Show ${folded.length} more (${clock(span.from)}–${clock(span.to)})`}</button>}
  </div>;
}

function Legend({ zh }: { zh: boolean }) {
  return <div className="dispatch-legend">
    <span><i className="dispatch-bar running" />{zh ? "執行中" : "Running"}</span>
    <span><i className="dispatch-bar waiting"><i className="dispatch-wait" style={{ width: "100%" }} /></i>{zh ? "等待（自 waitingOn.since）" : "Waiting (since waitingOn.since)"}</span>
    <span><i className="dispatch-bar running"><i className="dispatch-wait-cap" /></i>{zh ? "等待網路（開始時間不明，只標尾端）" : "Waiting for network (start unknown, end marked)"}</span>
    <span><i className="dispatch-bar completed" />{zh ? "完成" : "Completed"}</span>
    <span><i className="dispatch-bar failed" />{zh ? "失敗" : "Failed"}</span>
    <span><i className="dispatch-bar stopped" />{zh ? "停止" : "Stopped"}</span>
    <span title={zh ? "已結束的 worker 只照最後的狀態上色" : "Ended workers are coloured by their final state only"}>
      {zh ? "同時執行：" : "At once: "}{ENGINES.map(engine => <EngineMark key={engine} engine={engine} size={11} />)}{zh ? "疊色" : "stacked"}</span>
  </div>;
}

/** The main bot's tab: one row per project with its strip, results and running workers; ↗ opens that project's tab. */
function Projects({ bots, axis, now, zh, open, openProject }: {
  bots: BotView[]; axis: Axis; now: number; zh: boolean; open: OpenWorker; openProject: (botId: string) => void;
}) {
  const rows = projectsOf(bots).map(({ project, members }) => ({ project, lanes: todayLanes(members, now) }))
    .filter(({ project, lanes }) => project.role !== "main" || lanes.length > 0);
  const running = (lanes: Lane[]) => lanes.filter(lane => lane.row.status === "running");
  rows.sort((a, b) => running(b.lanes).length - running(a.lanes).length || Number(b.lanes.length > 0) - Number(a.lanes.length > 0));
  return <>{rows.map(({ project, lanes }) => {
    const mark = <span className="wk-sq root" aria-hidden="true">{(project.name.trim()[0] ?? "?").toUpperCase()}</span>;
    if (!lanes.length) return <div key={project.id} className="dispatch-proj quiet">
      <div className="who">{mark}<span className="pn">{project.name}</span><span className="dispatch-n">{zh ? "今天沒有 worker" : "No workers today"}</span></div>
    </div>;
    const live = running(lanes).sort((a, b) => a.from - b.from);
    const { steps, peak } = concurrency(lanes, axis.from, now);
    const openTitle = zh ? `開啟 ${project.name} 的資源調度` : `Open ${project.name}'s resource dispatch`;
    return <div key={project.id} className="dispatch-proj" data-project={project.id}>
      <div className="dispatch-proj-h">
        <div className="who-col">
          <div className="who">{mark}<span className="pn" title={project.name}>{project.name}</span>
            <span className="dispatch-n">{live.length} {zh ? "執行中" : "running"}</span>
            <button type="button" className="dispatch-open" title={openTitle} aria-label={openTitle} onClick={() => openProject(project.id)}>
              <Icon name="arrowUpRight" size={12} /></button></div>
          <div className="dispatch-pres"><ResultBar lanes={lanes} zh={zh} small /></div>
        </div>
        <span className="track"><Concurrency steps={steps} peak={peak} axis={axis} now={now} height={30} zh={zh} mini /></span>
      </div>
      {live.map(lane => <LaneRow key={lane.key} lane={lane} axis={axis} now={now} zh={zh} tag={lane.owner.id === project.id ? null : lane.owner.name} open={open} />)}
    </div>;
  })}</>;
}

export function DispatchTab({ client, view, bot, openSubagent, openProject }: {
  client: Client; view: WorkspaceView; bot: BotView; openSubagent: OpenWorker; openProject: (botId: string) => void;
}) {
  const zh = view.settings?.effectiveLanguage === "zh-Hant";
  const now = useNow();
  const [failedOpen, setFailedOpen] = useState(false);
  const main = bot.role === "main";
  const scope = scopeOf(view.bots, bot);
  const lanes = todayLanes(scope, now);
  const axis = axisOf(lanes, now);
  const stale = view.coreSwap === "updating";
  const rootId = bot.parent ?? bot.id;
  const root = view.bots.find(candidate => candidate.id === rootId) ?? bot;
  const subs = scope.filter(candidate => candidate.parent === rootId);
  const runningBy = Object.fromEntries(ENGINES.map(engine => [engine,
    lanes.filter(lane => lane.row.status === "running" && lane.engine === engine).length])) as Record<Engine, number>;
  const res = results(lanes);
  const limit = view.settings?.claudeWorkerLimit;
  const cut = rowsMayBeCut(scope, now);
  const name = zh ? "資源調度" : "Resource dispatch";
  const projectCount = projectsOf(view.bots).filter(({ project }) => project.role !== "main").length;
  return <section className="main-tab dispatch-tab" aria-label={name} data-scope={main ? "all" : "project"}>
    <DispatchSummary client={client} scope={scope} main={main} stale={stale} running={runningBy} limit={limit} zh={zh} />
    <div className="dispatch-today">
      <h3>{zh ? "今天" : "Today"} · {main ? (zh ? "全部專案" : "All projects") : `${root.name}${zh ? " 專案" : ""}`}
        <span className="dispatch-n">{main ? (zh ? `${projectCount} 個專案` : `${projectCount} projects`)
          : subs.length ? `${zh ? "含子 bot " : "with sub bots "}${subs.map(sub => sub.name).join(zh ? "、" : ", ")}` : ""}</span>
        {stale && <small role="status" className="dispatch-warn">{zh ? "核心更新中 · 先前快照" : "Core updating · previous snapshot"}</small>}</h3>
      <div className="dispatch-results" title={zh ? "今天結束的 worker" : "Workers ended today"}>
        <span className="dispatch-rlabel">{zh ? "今天結果" : "Today's results"}</span>
        <ResultBar lanes={lanes} zh={zh} failedOpen={failedOpen} onFailed={res.failed.length ? () => setFailedOpen(!failedOpen) : undefined} />
        {failedOpen && res.failed.length > 0 && <FailedList client={client} lanes={res.failed} zh={zh} open={openSubagent} close={() => setFailedOpen(false)} />}
      </div>
    </div>
    {main
      ? <div className="dispatch-tl">
        <NowLayer axis={axis} now={now} />
        <div className="dispatch-tl-head"><span className="who dispatch-axis-note">{zh ? "全部同時執行" : "All at once"}</span>
          <span className="track"><Concurrency {...concurrency(lanes, axis.from, now)} axis={axis} now={now} height={56} limit={limit} zh={zh} /></span></div>
        <AxisRow axis={axis} now={now} cut={cut} zh={zh} />
        <Projects bots={view.bots} axis={axis} now={now} zh={zh} open={openSubagent} openProject={openProject} />
      </div>
      : <Timeline lanes={lanes} axis={axis} now={now} zh={zh} rootId={rootId} cut={cut} limit={limit} open={openSubagent}
        head={zh ? "同時執行" : "At once"} />}
    {main ? <p className="dispatch-foot">{zh ? "每個專案一列：同時執行小圖、今天結果比例、進行中的 worker；點 ↗ 開該專案的資源調度分頁看完整時間軸"
      : "One row per project: workers at once, today's results and running workers; ↗ opens the project's own tab with the full timeline"}</p>
      : <Legend zh={zh} />}
  </section>;
}
