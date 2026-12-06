// The left column, as the app's own (Rail.tsx, RailWorkers.tsx): a row per project with its face and a count pill, under the
// open one its workers (state mark, name over state) and its workflows as jobs (a dot per step, opened to list them).
// The workflows are the Surface OS' own: Research OS workstreams and Design Duel sessions. A click on one opens
// that Surface with the entity as the thread scope. Class names and sizes are the app's (styles/04, 07).
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { z } from "zod";
import { pilotSnapshot, type pilotBots, type PilotSnapshot, type PilotTarget } from "../../contract/pilot";
import {
  duelData, duelSurface, researchSurface, surfaceView, workstreamData, type SurfaceRoute,
} from "../../contract/pilot-surfaces";
import { pilotAvatar } from "./avatars";
import { readManuallyIdleProjects, readPinnedProjects, saveManuallyIdleProjects, savePinnedProjects } from "./preferences";
import { Icon } from "../icons";
import { usePilotActions } from "./actions";
import { useDismiss } from "./composer";
import { noCursor, useSurfacePages, type SurfaceConnection } from "./surface-data";

type Worker = z.infer<typeof pilotSnapshot>["workers"][number];
type Bots = z.infer<typeof pilotBots>;
type Mark = "running" | "done" | "failed" | "waiting" | "idle";
type Member = { id: string; title: string; mark: Mark; state: string; target: PilotTarget };
type Job = { key: string; title: string; icon: "flask" | "duel"; surfaceId: string; members: Member[] };

const markWords: Record<Mark, string> = { running: "執行中", done: "已完成", failed: "失敗", waiting: "待決策", idle: "等待中" };
const shown = 5;
const canPin = ({ role }: Bots[number]) => role === undefined || role === "project";
const rememberRecent = (previous: string[], id: string) =>
  previous[0] === id ? previous : [id, ...previous.filter((recentId) => recentId !== id)].slice(0, shown);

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
    return jobs;
  }, [research.pages, duels.pages]);
}

const order = (mark: Mark) => ["running", "waiting", "failed", "done", "idle"].indexOf(mark);

type Activity = Pick<PilotSnapshot, "workers" | "approvals" | "messages" | "coordinator">;
const noWorkers: Worker[] = [];

function lastMessage(activity: Activity) {
  return activity.messages.reduce((last, row) => Math.max(last, row.id), 0);
}

/** Read the same snapshots the rail already uses for background workers, including approvals and unread replies. */
function useRailActivity(bots: Bots, selected: string | undefined, snapshot: Activity | undefined, connection: SurfaceConnection) {
  const { post } = usePilotActions();
  const [others, setOthers] = useState(() => new Map<string, Activity>());
  const [seen, setSeen] = useState(() => new Map<string, number>());
  const ids = bots.map(({ id }) => id).filter((id) => id !== selected).join("\n");
  const last = snapshot && lastMessage(snapshot);
  useEffect(() => {
    if (selected && last !== undefined) {
      setSeen((prior) => prior.get(selected) === last ? prior : new Map(prior).set(selected, last));
    }
  }, [selected, last]);
  useEffect(() => {
    if (!connection.online || !ids) return;
    let active = true;
    void Promise.all(ids.split("\n").map(async (id) => {
      const result = await post({ type: "snapshot", id });
      const parsed = result.ok ? pilotSnapshot.safeParse(result.value) : undefined;
      return parsed?.success && parsed.data.project.id === id ? [[id, parsed.data] as const] : [];
    })).then((results) => {
      if (!active) return;
      const rows = results.flat();
      setSeen((prior) => {
        const next = new Map(prior);
        // The first successful sample sets the baseline for a bot we have not visited.
        for (const [id, activity] of rows) if (!next.has(id)) next.set(id, lastMessage(activity));
        return next;
      });
      setOthers((prior) => new Map([...prior, ...rows]));
    });
    return () => { active = false; };
  }, [post, ids, connection.online, connection.revision]);
  return (id: string) => {
    const activity = id === selected ? snapshot : others.get(id);
    const baseline = seen.get(id);
    const unread = id === selected || baseline === undefined ? 0
      : activity?.messages.filter((row) => row.id > baseline && row.role !== "user").length ?? 0;
    return { workers: activity?.workers ?? noWorkers, approvals: activity?.approvals.length ?? 0, unread,
      live: !!activity?.coordinator?.live };
  };
}

function WorkerRow({ worker, onOpen }: { worker: Worker; onOpen(): void }) {
  const running = worker.status === "running";
  return <div className={`rail-wk-row ${running ? "running" : "queued"}`}>
    <button type="button" className="rail-wk-open" title={worker.task} onClick={onOpen}>
      <span className="subagent-arrow" aria-hidden="true"><Icon name="turnDownRight" size={11} /></span>
      <img className="rail-wk-avatar" src={pilotAvatar(worker.id, undefined, running ? "open" : "closed")} alt="" />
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

type Theme = "light" | "dark";
const themeWords: Record<Theme, string> = { light: "淺色", dark: "深色" };

/** The ☀ popover (07-compact-chrome.css .quick-settings): value + ▾ rows, and a way to every setting. */
function QuickSettings({ theme, openSettings }: { theme: { value: Theme; change(value: Theme): void }; openSettings?(): void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, root, close);
  return <div ref={root} className="rail-quick">
    <button type="button" className="bar-icon" aria-label="快速設定" title="快速設定" aria-haspopup="dialog" aria-expanded={open}
      onClick={() => setOpen(!open)}><Icon name="sun" size={15} /></button>
    {open && <div className="quick-settings" role="dialog" aria-label="快速設定">
      <label className="qs-row"><span className="qs-label">主題</span>
        <span className="qs-value">{themeWords[theme.value]}<Icon name="chevronDown" size={11} />
          <select aria-label="主題" value={theme.value}
            onChange={(event) => theme.change(event.target.value === "light" ? "light" : "dark")}>
            <option value="light">淺色</option><option value="dark">深色</option>
          </select>
        </span>
      </label>
      {openSettings && <div className="qs-foot">
        <button type="button" className="all-settings" onClick={() => { setOpen(false); openSettings(); }}>所有設定</button>
      </div>}
    </div>}
  </div>;
}

export function PilotRail({ bots, selected, snapshot, route, connection, activityRevision, surfaces, select, openTarget,
  footer, top, openSettings, theme }: {
  bots: Bots; selected?: string; snapshot?: Activity; route: SurfaceRoute; connection: SurfaceConnection;
  activityRevision?: number; surfaces: boolean;
  select(id: string): void; openTarget(target: PilotTarget): void; footer: ReactNode;
  /** Beside the search in the rail's top row (the machine switch). */
  top?: ReactNode;
  openSettings?(): void; theme?: { value: Theme; change(value: Theme): void };
}) {
  const { machineId } = usePilotActions();
  const [search, setSearch] = useState("");
  const searchBox = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // ⌘K (Ctrl+K elsewhere) opens the search, as the app's rail does.
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        searchBox.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const query = search.trim().toLowerCase();
  const [pinned, setPinned] = useState(() => readPinnedProjects(machineId));
  const [pinError, setPinError] = useState(false);
  const [manuallyIdle, setManuallyIdle] = useState(() => readManuallyIdleProjects(machineId));
  const [idleError, setIdleError] = useState(false);
  const [recent, setRecent] = useState<string[]>([]);
  useEffect(() => {
    if (selected && !manuallyIdle.has(selected) && bots.some((bot) => bot.id === selected && canPin(bot))) {
      setRecent((previous) => rememberRecent(previous, selected));
    }
  }, [bots, manuallyIdle, selected]);
  const [idleOpen, setIdleOpen] = useState(false);
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const [jobOpen, setJobOpen] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const activityOf = useRailActivity(bots, selected, snapshot, { ...connection, revision: activityRevision ?? connection.revision });
  const jobs = useJobs(selected ?? "", { ...connection, online: connection.online && surfaces && !!selected });
  const system = [...bots.filter(({ role }) => role === "main"), ...bots.filter(({ role }) => role === "maintainer")];
  const projects = bots.filter(canPin);
  const matching = projects.filter(({ name }) => name.toLowerCase().includes(query));
  const activity = new Map(bots.map(({ id }) => [id, activityOf(id)]));
  const pinnedRows = [...pinned].flatMap((id) => matching.find((bot) => bot.id === id) ?? []);
  const active: Bots = [];
  const idle: Bots = [];
  for (const bot of matching) {
    if (pinned.has(bot.id)) continue;
    const state = activity.get(bot.id)!;
    const awake = bot.id === selected || recent.includes(bot.id) || state.workers.length || state.unread || state.live;
    const isActive = state.approvals > 0 || (awake && !manuallyIdle.has(bot.id));
    (isActive ? active : idle).push(bot);
  }
  const expanded = idleOpen || !!query || idle.some((bot) => bot.id === selected);

  function storeManualIdle(next: ReadonlySet<string>) {
    setManuallyIdle(next);
    setIdleError(!saveManuallyIdleProjects(machineId, next));
  }

  function wakeProject(id: string) {
    if (!manuallyIdle.has(id)) return;
    const next = new Set(manuallyIdle);
    next.delete(id);
    storeManualIdle(next);
  }

  function sendToIdle(id: string) {
    if (!manuallyIdle.has(id)) storeManualIdle(new Set(manuallyIdle).add(id));
    setRecent((previous) => previous.filter((recentId) => recentId !== id));
    setIdleOpen(true);
  }

  function selectProject(id: string, asleep: boolean) {
    if (asleep) wakeProject(id);
    select(id);
  }

  function togglePin(id: string) {
    const next = new Set(pinned);
    if (!next.delete(id)) {
      next.add(id);
      wakeProject(id);
    }
    setPinned(next);
    setPinError(!savePinnedProjects(machineId, next));
  }

  function row({ id, name, role }: Bots[number], asleep = false) {
    const isSelected = id === selected;
    const { workers, approvals, unread, live } = activity.get(id)!;
    const count = workers.length + (isSelected ? jobs.reduce((n, job) => n + job.members.length, 0) : 0);
    const showList = isSelected ? !folded.has(id) : folded.has("+" + id);
    const pin = canPin({ id, name, role });
    const eyes = asleep || (!pin && !isSelected && !count && !live && !unread && !approvals) ? "closed" : "open";
    const on = pinned.has(id);
    const pinLabel = on ? `取消釘選 ${name}` : `釘選 ${name}`;
    // Two tiers, as the app's compact rail: a bot at work (workers, a live turn, unread replies, approvals) gets the taller row.
    const busy = !asleep && (count > 0 || live || unread > 0 || approvals > 0);
    return <div className="bot-entry" key={id}>
      <div className="bot-row-wrap">
        <button type="button" className={`bot-row${isSelected ? " selected" : ""}${asleep ? " asleep" : ""}${busy ? " busy" : ""}`}
          aria-current={isSelected ? "page" : undefined} onClick={() => selectProject(id, asleep)} title={name}>
          <img className="bot-avatar" src={pilotAvatar(id, role, eyes)} alt="" />
          <span className={`bot-name${role === "main" ? " main" : ""}`}>{name}</span>
          {approvals > 0 && <span className="badge waiting bot-approvals" title={`${approvals} 筆待確認`}>{approvals}</span>}
          {unread > 0 && <span className="badge bot-unread" title={`${unread} 則未讀回覆`}>{unread}</span>}
        </button>
        {count > 0 && <button type="button" className="rail-wk-pill" aria-expanded={showList}
          title={showList ? "收合 worker 與 workflow" : "展開 worker 與 workflow"}
          onClick={() => setFolded((prior) => {
            const next = new Set(prior);
            const key = isSelected ? id : "+" + id;
            if (!next.delete(key)) next.add(key);
            return next;
          })}>
          <span className="rail-wk-count">{count}</span>
          <span className={`rail-wk-chevron${showList ? " open" : ""}`} aria-hidden="true"><Icon name="chevronLeft" size={9} /></span>
        </button>}
        {pin && !on && !asleep && approvals === 0 && <button type="button" className="rail-row-action" title="移到閒置" aria-label="移到閒置"
          onClick={() => sendToIdle(id)}>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
            strokeWidth={1.4} strokeLinejoin="round" aria-hidden="true">
            <path d="M13.5 9.2a5.5 5.5 0 0 1-6.7-6.7 5.6 5.6 0 1 0 6.7 6.7Z" />
          </svg>
        </button>}
        {pin && <button type="button" className="rail-row-action rail-pin" title={pinLabel} aria-label={pinLabel} aria-pressed={on}
          onClick={() => togglePin(id)}><Icon name={on ? "pinSlash" : "pin"} size={13} /></button>}
      </div>
      {showList && <div className="rail-wk" data-bot={id}>
        {workers.map((worker) => <WorkerRow key={worker.id} worker={worker} onOpen={() => selectProject(id, asleep)} />)}
        {isSelected && jobs.map((job) => <JobItem key={job.key} job={job} route={route} openTarget={openTarget}
          open={jobOpen.get(job.key) ?? route.surfaceId === job.surfaceId}
          toggle={() => setJobOpen(new Map(jobOpen).set(job.key, !(jobOpen.get(job.key) ?? route.surfaceId === job.surfaceId)))} />)}
      </div>}
    </div>;
  }

  const searchOpen = !!search;
  return <>
    <div className="rail-top">
      {top}
      <label className={"rail-search" + (searchOpen ? " has-query" : "")} title="搜尋專案（⌘K）">
        <Icon name="search" size={13} />
        <input ref={searchBox} type="search" aria-label="搜尋專案" placeholder="搜尋專案" value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") { setSearch(""); event.currentTarget.blur(); }
            const first = pinnedRows[0] ?? active[0] ?? idle[0];
            if (event.key === "Enter" && query && first) { selectProject(first.id, first === idle[0]); setSearch(""); }
          }} />
        <kbd className="rail-search-key" aria-hidden="true">⌘K</kbd>
      </label>
    </div>
    <nav className="bots" aria-label="Bot 與專案">
      {system.map((bot) => row(bot))}
      {pinnedRows.length > 0 && <section aria-label="已釘選">
        <h4 className="rail-section">已釘選</h4>
        {pinnedRows.map((bot) => row(bot))}
      </section>}
      {active.length > 0 && <section aria-label="進行中">
        {pinnedRows.length > 0 && <h4 className="rail-section">進行中</h4>}
        {active.map((bot) => row(bot))}
      </section>}
      {idle.length > 0 && <div className="rail-idle">
        <button type="button" className="rail-idle-row" aria-expanded={expanded} onClick={() => {
          if (query) { setSearch(""); setIdleOpen(false); }
          else setIdleOpen(!idleOpen);
        }}>
          <span className={`rail-wk-chevron${expanded ? " open" : ""}`} aria-hidden="true"><Icon name="chevronLeft" size={11} /></span>
          閒置 <span className="rail-idle-count">{idle.length} 個</span>
        </button>
        {expanded && idle.map((bot) => row(bot, true))}
      </div>}
      {!matching.length && <p className="empty-note rail-empty">
        {query && projects.length ? "找不到符合的專案。" : connection.online ? "還沒有專案。" : "等待連線…"}
      </p>}
    </nav>
    {pinError && <small className="error" role="status">無法儲存釘選</small>}
    {idleError && <small className="error" role="status">無法儲存閒置狀態</small>}
    <div className="rail-foot">
      {footer}
      <div className="rail-foot-actions">
        {openSettings && <button type="button" className="bar-icon" aria-label="設定" title="設定"
          aria-haspopup="dialog" onClick={openSettings}><Icon name="cog" size={15} /></button>}
        {theme && <QuickSettings theme={theme} openSettings={openSettings} />}
      </div>
    </div>
  </>;
}
