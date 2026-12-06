// The left column, as the app's own (Rail.tsx, RailWorkers.tsx): a row per project with its face and a count pill, under the
// open one its workers (state mark, name over state) and its workflows as jobs (a dot per step, opened to list them).
// The workflows are the Surface OS' own: Research OS workstreams, Design Duel sessions, Routines. A click on one opens
// that Surface with the entity as the thread scope. Class names and sizes are the app's (styles/04, 07).
import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { z } from "zod";
import { pilotSnapshot, type pilotBots, type PilotTarget } from "../../contract/pilot";
import {
  duelData, duelSurface, researchSurface, routineList, surfaceView, workstreamData, type SurfaceRoute,
} from "../../contract/pilot-surfaces";
import { avatarURL, SHAPES } from "../avatars";
import { Icon } from "../icons";
import { usePilotActions } from "./actions";
import { noCursor, routinesSurface, useSurfacePages, type SurfaceConnection } from "./surface-data";

type Worker = z.infer<typeof pilotSnapshot>["workers"][number];
type Bots = z.infer<typeof pilotBots>;
type Mark = "running" | "done" | "failed" | "waiting" | "idle";
type Member = { id: string; title: string; mark: Mark; state: string; target: PilotTarget };
type Job = { key: string; title: string; icon: "flask" | "duel" | "clock"; surfaceId: string; members: Member[] };

const markWords: Record<Mark, string> = { running: "執行中", done: "已完成", failed: "失敗", waiting: "待決策", idle: "等待中" };
const shown = 5;

/** System bots use their v3 shapes. Pilot projects and workers have IDs but no avatar preference. */
function faceOf(id: string, role?: Bots[number]["role"]) {
  if (role === "main") return avatarURL("circle");
  if (role === "maintainer") return avatarURL("diamond");
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return avatarURL(SHAPES[hash % SHAPES.length] ?? "circle");
}

function Mark({ mark }: { mark: Mark }) {
  if (mark === "running") return <span className="rail-wk-mark running" aria-hidden="true" />;
  if (mark === "failed") return <span className="rail-wk-mark failed" aria-hidden="true">!</span>;
  if (mark === "done") return <span className="rail-wk-mark done" aria-hidden="true"><Icon name="check" size={8} /></span>;
  return <span className={`rail-wk-mark ${mark}`} aria-hidden="true" />;
}

function useJobs(projectId: string, connection: SurfaceConnection): Job[] {
  const research = useSurfacePages(surfaceView, useCallback(() =>
    ({ type: "surfaceView" as const, id: projectId, target: { surfaceId: researchSurface } }), [projectId]), noCursor, connection);
  const duels = useSurfacePages(surfaceView, useCallback(() =>
    ({ type: "surfaceView" as const, id: projectId, target: { surfaceId: duelSurface } }), [projectId]), noCursor, connection);
  const routines = useSurfacePages(routineList, useCallback(() =>
    ({ type: "routines" as const, id: projectId }), [projectId]), noCursor, connection);
  return useMemo(() => {
    const jobs: Job[] = [];
    const streams = (research.pages[0]?.state ?? []).flatMap((row) => {
      const parsed = workstreamData.safeParse(row.data);
      return parsed.success ? [{ row, data: parsed.data }] : [];
    });
    if (streams.length) jobs.push({
      key: researchSurface, title: "Research OS", icon: "flask", surfaceId: researchSurface,
      members: streams.map(({ row, data }): Member => ({
        id: row.id, title: data.title, target: { surfaceId: researchSurface, entityId: row.id },
        mark: data.status === "running" ? "running" : data.status === "ready" ? "done" : data.status === "decision" ? "waiting" : "idle",
        state: data.status === "waiting" ? "暫停／等待" : data.status === "decision" ? "等待決策" : data.status === "ready" ? "已就緒" : "執行中",
      })).sort((a, b) => order(a.mark) - order(b.mark)),
    });
    const plans = (duels.pages[0]?.state ?? []).flatMap((row) => {
      const parsed = duelData.safeParse(row.data);
      return parsed.success ? [{ row, data: parsed.data }] : [];
    });
    if (plans.length) jobs.push({
      key: duelSurface, title: "Design Duel", icon: "duel", surfaceId: duelSurface,
      members: plans.map(({ row, data }) => {
        const status = row.command?.status;
        const mark: Mark = status === "running" || status === "queued" ? "running" : status === "completed" ? "done"
          : status === "failed" || status === "interrupted" ? "failed" : data.status === "plan" ? "waiting" : "idle";
        return { id: row.id, title: data.title, mark, state: mark === "waiting" ? "等待確認" : markWords[mark],
          target: { surfaceId: duelSurface, entityId: row.id } };
      }).sort((a, b) => order(a.mark) - order(b.mark)),
    });
    const scheduled = routines.pages[0]?.routines ?? [];
    if (scheduled.length) jobs.push({
      key: routinesSurface, title: "Routines", icon: "clock", surfaceId: routinesSurface,
      members: scheduled.map((row): Member => ({
        id: row.id, title: row.task, target: { surfaceId: routinesSurface },
        mark: row.status === "active" ? "running" : row.status === "fired" ? "done" : row.status === "paused" || row.status === "cancelled" ? "idle" : "waiting",
        state: row.status === "active" ? "啟用" : row.status === "paused" ? "暫停" : row.status === "fired" ? "已觸發" : row.status === "cancelled" ? "已取消" : "等待送出",
      })).sort((a, b) => order(a.mark) - order(b.mark)),
    });
    return jobs;
  }, [research.pages, duels.pages, routines.pages]);
}

const order = (mark: Mark) => ["running", "waiting", "failed", "done", "idle"].indexOf(mark);

/** The workers of the projects that are not on screen (the count pill and the list under their row). */
function useOtherWorkers(bots: Bots, selected: string | undefined, connection: SurfaceConnection) {
  const { post } = usePilotActions();
  const [others, setOthers] = useState(() => new Map<string, Worker[]>());
  const ids = bots.map(({ id }) => id).filter((id) => id !== selected).join("\n");
  useEffect(() => {
    if (!connection.online || !ids) return;
    let active = true;
    void Promise.all(ids.split("\n").map(async (id) => {
      const result = await post({ type: "snapshot", id });
      const parsed = result.ok ? pilotSnapshot.safeParse(result.value) : undefined;
      return [id, parsed?.success ? parsed.data.workers : []] as const;
    })).then((rows) => { if (active) setOthers(new Map(rows)); });
    return () => { active = false; };
  }, [post, ids, connection.online, connection.revision]);
  return others;
}

function WorkerRow({ worker, onOpen }: { worker: Worker; onOpen(): void }) {
  const running = worker.status === "running";
  return <div className={`rail-wk-row ${running ? "running" : "queued"}`}>
    <button type="button" className="rail-wk-open" title={worker.task} onClick={onOpen}>
      <span className="subagent-arrow" aria-hidden="true"><Icon name="turnDownRight" size={11} /></span>
      <img className="rail-wk-avatar" src={faceOf(worker.id)} alt="" />
      <Mark mark={running ? "running" : "idle"} />
      <span className="rail-wk-text">
        <span className="rail-wk-name">{worker.task}</span>
        <span className="rail-wk-meta"><span className="rail-wk-state">{running ? "執行中" : "等待中"}</span></span>
      </span>
    </button>
  </div>;
}

function JobItem({ job, route, open, toggle, openTarget }: {
  job: Job; route: SurfaceRoute; open: boolean; toggle(): void; openTarget(target: PilotTarget): void;
}) {
  const [all, setAll] = useState(false);
  const counts = (["running", "waiting", "failed"] as const).map((mark) => [mark, job.members.filter((m) => m.mark === mark).length] as const)
    .filter(([, n]) => n);
  const meta = [...counts.map(([mark, n]) => `${n} ${markWords[mark]}`), `共 ${job.members.length}`].join("・");
  const failed = job.members.some((m) => m.mark === "failed");
  const visible = all ? job.members : job.members.slice(0, shown);
  const more = job.members.length - visible.length;
  const here = route.surfaceId === job.surfaceId;
  return <div className="rail-wk-jobwrap" data-job={job.key}>
    <div className={`rail-wk-row rail-wk-job${here && !route.entityId ? " selected" : ""}`}>
      <button type="button" className="rail-wk-open" aria-expanded={open} title={job.title} onClick={toggle}>
        <span className="subagent-arrow" aria-hidden="true"><Icon name={job.icon} size={11} /></span>
        <span className="rail-wk-text">
          <span className="rail-wk-jobline">
            <span className="rail-wk-name">{job.title}</span>
            <span className="rail-wk-pips" aria-hidden="true">{job.members.map((m) => <span key={m.id} className={`rail-wk-pip ${m.mark}`} />)}</span>
          </span>
          <span className="rail-wk-meta"><span className={`rail-wk-state${failed ? " has-failed" : ""}`}>{meta}</span></span>
        </span>
        <span className={`rail-wk-chevron${open ? " open" : ""}`} aria-hidden="true"><Icon name="chevronLeft" size={9} /></span>
      </button>
      <button type="button" className="rail-wk-settle" title={`開啟 ${job.title}`} aria-label={`開啟 ${job.title}`}
        onClick={() => openTarget({ surfaceId: job.surfaceId })}><Icon name="arrowUpRight" size={12} /></button>
    </div>
    {open && <div className="rail-wk-members">
      {visible.map((m) => <div key={m.id} className={`rail-wk-row ${m.mark}${here && route.entityId === m.id ? " selected" : ""}`}>
        <button type="button" className="rail-wk-open" title={m.title} onClick={() => openTarget(m.target)}
          aria-current={here && route.entityId === m.id ? "page" : undefined}>
          <Mark mark={m.mark} />
          <span className="rail-wk-text">
            <span className="rail-wk-name">{m.title}</span>
            <span className="rail-wk-meta"><span className="rail-wk-state">{m.state}</span></span>
          </span>
        </button>
      </div>)}
      {(more > 0 || all) && <button type="button" className="rail-wk-more" onClick={() => setAll(!all)}>
        {more > 0 ? `還有 ${more} 個` : "收合"}
        <span className={`rail-wk-chevron${more > 0 ? "" : " open"}`} aria-hidden="true"><Icon name="chevronLeft" size={9} /></span>
      </button>}
    </div>}
  </div>;
}

export function PilotRail({ bots, selected, workers, route, connection, surfaces, select, openTarget, footer, openSettings, toggleTheme }: {
  bots: Bots; selected?: string; workers: Worker[]; route: SurfaceRoute; connection: SurfaceConnection; surfaces: boolean;
  select(id: string): void; openTarget(target: PilotTarget): void; footer: ReactNode; openSettings?(): void; toggleTheme?(): void;
}) {
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const main = bots.filter(({ role }) => role === "main");
  const maintainers = bots.filter(({ role }) => role === "maintainer");
  const projects = bots.filter(({ role }) => role === undefined || role === "project");
  const matching = projects.filter(({ name }) => name.toLowerCase().includes(query));
  const systemCount = main.length + maintainers.length;
  const others = useOtherWorkers(bots, selected, connection);
  const jobs = useJobs(selected ?? "", { ...connection, online: connection.online && surfaces && !!selected });
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const [jobOpen, setJobOpen] = useState<Record<string, boolean>>({});
  const listOf = (id: string) => id === selected ? workers : others.get(id) ?? [];
  return <>
    <div className="rail-top-row"><span className="rail-mark" aria-hidden="true"><Icon name="sparkles" size={14} /></span><strong>Botling</strong></div>
    <label className="rail-search"><Icon name="search" size={13} />
      <input type="search" aria-label="搜尋專案" placeholder="搜尋專案" value={search}
        onChange={(event) => setSearch(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") setSearch("");
          if (event.key === "Enter" && matching[0]) select(matching[0].id);
        }} />
    </label>
    <nav className="bots" aria-label="Bot 與專案">
      {[...main, ...maintainers, ...matching].map(({ id, name, role }, index) => {
        const isSelected = id === selected;
        const list = listOf(id);
        const running = list.filter((w) => w.status === "running").length;
        const count = list.length + (isSelected ? jobs.reduce((n, job) => n + job.members.filter((m) => m.mark === "running").length, 0) : 0);
        const showList = isSelected ? !folded.has(id) : folded.has("+" + id);
        return <Fragment key={id}>
          {index === systemCount && <div className="rail-section">專案</div>}
          <div className="bot-entry">
            <div className={`bot-row-wrap${count ? " has-workers" : ""}`}>
              <button type="button" className={`bot-row${isSelected ? " selected" : ""}${running ? " busy" : ""}`} aria-current={isSelected ? "page" : undefined}
                onClick={() => select(id)} title={name}>
                <img className="bot-avatar" src={faceOf(id, role)} alt="" />
                <span className="bot-name main">{name}</span>
              </button>
              {count > 0 && <button type="button" className="rail-wk-pill" aria-expanded={showList}
                title={showList ? "收合 worker 與 workflow" : "展開 worker 與 workflow"}
                onClick={() => setFolded((prior) => {
                  const next = new Set(prior);
                  const key = isSelected ? id : "+" + id;
                  if (next.has(key)) next.delete(key); else next.add(key);
                  return next;
                })}>
                <Icon name="workflow" size={11} /><span className="rail-wk-count">{count}</span>
                <span className={`rail-wk-chevron${showList ? " open" : ""}`} aria-hidden="true"><Icon name="chevronLeft" size={9} /></span>
              </button>}
            </div>
            {showList && <div className="rail-wk" data-bot={id}>
              {list.map((worker) => <WorkerRow key={worker.id} worker={worker} onOpen={() => select(id)} />)}
              {isSelected && jobs.map((job) => <JobItem key={job.key} job={job} route={route} openTarget={openTarget}
                open={jobOpen[job.key] ?? route.surfaceId === job.surfaceId}
                toggle={() => setJobOpen({ ...jobOpen, [job.key]: !(jobOpen[job.key] ?? route.surfaceId === job.surfaceId) })} />)}
            </div>}
          </div>
        </Fragment>;
      })}
      {!matching.length && <>
        <div className="rail-section">專案</div>
        <p className="empty-note rail-empty">{query && projects.length ? "找不到符合的專案。" : connection.online ? "還沒有專案。" : "等待連線…"}</p>
      </>}
    </nav>
    <div className="rail-foot">
      {footer}
      <div className="rail-foot-actions">
        {openSettings && <button type="button" className="bar-icon" aria-label="設定" title="設定"
          aria-haspopup="dialog" onClick={openSettings}><Icon name="cog" size={15} /></button>}
        {toggleTheme && <button type="button" className="bar-icon" aria-label="切換主題" title="切換主題"
          onClick={toggleTheme}><Icon name="sun" size={15} /></button>}
      </div>
    </div>
  </>;
}
