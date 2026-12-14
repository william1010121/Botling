// The left column's worker list under a bot row (rail-workers.ts decides what shows): each worker one item, its
// worker name over its state and time, and "Settle down" (the settle clock) on a finished one; a sub bot's worker
// labelled with its sub bot, one on another machine with that machine. One job's workers are one item: its name, a small dot per worker (running, done,
// failed), failures, count and time below; a click opens it to list them. No blue dot on either: the bot row's count
// is where news shows. Then "N more".
import type { SubagentRowView } from "../contract";
import { Icon } from "./icons";
import { PickMark } from "./worker-pick";
import { SatelliteBadge } from "./satellite-badge";
import { satelliteBadgeText } from "./satellites-text";
import {
  RAIL_JOB_MANY, railJobCounts, railJobMany, railJobMeta, railJobParts, railJobState, railStateWord, railWords, railWorkerTime,
  type RailEntry, type RailJob, type RailWorkerItem, type RailWorkerList as List,
} from "./rail-workers";

export interface RailWorkerActions {
  onOpen: (ownerId: string, row: SubagentRowView) => void;
  onSettle: (ownerId: string, row: SubagentRowView) => void;
  /** "N more" / "Show fewer" for a bot, or a job (its key). */
  onAll: (key: string) => void;
  /** A job clicked open or folded (its key). */
  onToggleJob: (key: string) => void;
  /** The worker overview page for a bot (job null: every worker) or one of its jobs. Absent: a big job just unfolds. */
  onOverview?: (ownerId: string, job: string | null) => void;
}

/** A job's workers as one segmented bar (running, done, failed, stopped, in the list's order): its progress at a glance, however many. */
function SegBar({ members }: { members: RailJob["members"] }) {
  const counts = railJobCounts(members);
  return (
    <span className="rail-wk-seg" aria-hidden="true">
      {(["running", "done", "failed", "stopped"] as const).filter((state) => counts[state] > 0)
        .map((state) => <span key={state} className={`rail-wk-segpart ${state}`} style={{ flexGrow: counts[state] }} />)}
    </span>
  );
}

function StateMark({ state, viewed }: { state: RailWorkerItem["state"]; viewed: boolean }) {
  if (state === "running") return <span className="rail-wk-mark running" aria-hidden="true" />;
  if (state === "failed") return <span className="rail-wk-mark failed" aria-hidden="true">!</span>;
  if (state === "stopped") return <span className="rail-wk-mark stopped" aria-hidden="true">■</span>;
  return <span className={`rail-wk-mark done${viewed ? " viewed" : ""}`} aria-hidden="true"><Icon name="check" size={8} /></span>;
}

function WorkerItem({ item, now, lang, actions }: { item: RailWorkerItem; now: number; lang: string | null; actions: RailWorkerActions }) {
  const w = railWords(lang);
  const step = item.row.title || "Worker";
  const workflow = item.subBot?.workflow && item.row.group?.title === item.subBot.name ? item.subBot : null;
  const subBot = workflow ? null : item.subBot;
  const name = workflow ? `${workflow.name} › ${step}` : step;
  const state = railStateWord(item, lang);
  const time = railWorkerTime(item, now, lang);
  const waiting = item.state === "running" && !!item.row.waitingOn;
  const classes = ["rail-wk-row", item.state, waiting ? "waiting" : "", item.viewed ? "viewed" : "", item.selected ? "selected" : ""].filter(Boolean).join(" ");
  return (
    <div className={classes} data-worker={item.row.id}>
      <button type="button" className="rail-wk-open" title={[name, item.row.prompt].filter(Boolean).join("\n")} onClick={() => actions.onOpen(item.ownerId, item.row)}
        aria-current={item.selected ? "page" : undefined}
        aria-label={[name, subBot ? w.ofSubBot(subBot.name) : "", item.row.satellite ? satelliteBadgeText(item.row.satellite, lang) : "", state, time].filter(Boolean).join(", ")}>
        <span className="subagent-arrow" aria-hidden="true"><Icon name="turnDownRight" size={11} /></span>
        <StateMark state={item.state} viewed={item.viewed} />
        <span className="rail-wk-text">
          <span className="rail-wk-name">{name}</span>
          <span className="rail-wk-meta">
            <SubBotTag subBot={subBot} />
            {/* R16: where a satellite worker runs (offline / gone marked), before the state text like the pick icon. */}
            <SatelliteBadge satellite={item.row.satellite} lang={lang} className="rail-wk-machine" />
            {/* Before the state text: an ellipsis on a narrow rail cuts the text, never the icon. */}
            <PickMark pick={item.row.pick} lang={lang} className="rail-wk-pick" />
            <span className="rail-wk-state" title={waiting ? state : undefined}>{state}</span>{time && <>・{time}</>}
          </span>
        </span>
      </button>
      {item.state !== "running" && (
        <button type="button" className="rail-wk-settle" title={w.settleHint} aria-label={`${w.settle} ${name}`} onClick={() => actions.onSettle(item.ownerId, item.row)}>
          <Icon name="clock" size={12} />
        </button>
      )}
    </div>
  );
}

function SubBotTag({ subBot }: { subBot: RailWorkerItem["subBot"] }) {
  if (!subBot) return null;
  return <span className="rail-wk-tag" data-sub-bot={subBot.id}><span className="rail-wk-subface" aria-hidden="true">{subBot.name.trim().charAt(0).toUpperCase() || "?"}</span>{subBot.name}</span>;
}

function More({ more, showingAll, label, onClick, lang }: { more: number; showingAll: boolean; label: string; onClick: () => void; lang: string | null }) {
  const w = railWords(lang);
  if (more <= 0 && !showingAll) return null;
  return (
    <button type="button" className="rail-wk-more" onClick={onClick} aria-label={more > 0 ? label : w.fewer}>
      {more > 0 ? w.more(more) : w.fewer}
      <span className={`rail-wk-chevron${more > 0 ? "" : " open"}`} aria-hidden="true"><Icon name="chevronLeft" size={9} /></span>
    </button>
  );
}

/** One job's workers as one item; opened, its workers under it. */
function JobItem({ botId, job, now, lang, actions }: { botId: string; job: RailJob; now: number; lang: string | null; actions: RailWorkerActions }) {
  const w = railWords(lang);
  const state = railJobState(job);
  const meta = railJobMeta(job, now, lang);
  const parts = railJobParts(job, now, lang);
  const workflowJob = job.subBot?.workflow && job.title === job.subBot.name;
  const subBot = workflowJob ? null : job.subBot;
  // Its state is not a class: the worker rows' state colours (green "Done", red "Failed") are not its second line's.
  const many = railJobMany(job) && !!actions.onOverview;
  const classes = ["rail-wk-row", "rail-wk-job", many ? "many" : "", job.open ? "open" : "", job.selected ? "selected" : ""].filter(Boolean).join(" ");
  if (many) {
    // Many workers: the row opens the overview page (a click anywhere on it); the arrow at its start is the only part that unfolds the list in the column.
    const label = w.overviewOf(job.title, job.members.length);
    return (
      <div className="rail-wk-jobwrap" data-job={job.key}>
        <div className={classes} data-state={state}>
          <button type="button" className="rail-wk-fold" aria-expanded={job.open} title={job.open ? w.closeJob(job.title) : w.expandJob(job.members.length)}
            aria-label={job.open ? w.closeJob(job.title) : w.openJob(job.title, job.members.length)} onClick={() => actions.onToggleJob(job.key)}>
            <span className="subagent-arrow" aria-hidden="true"><Icon name={job.open ? "chevronDown" : "turnDownRight"} size={11} /></span>
          </button>
          <button type="button" className="rail-wk-open" title={label} aria-label={[label, subBot ? w.ofSubBot(subBot.name) : "", meta].filter(Boolean).join(", ")}
            onClick={() => actions.onOverview?.(botId, job.key)}>
            <StateMark state={state} viewed={false} />
            <span className="rail-wk-text">
              <span className="rail-wk-jobline">
                <span className="rail-wk-name">{job.title}</span>
                <SegBar members={job.members} />
              </span>
              <span className="rail-wk-meta">
                <SubBotTag subBot={subBot} />
                <span className="rail-wk-state">{parts.failed && <><span className="rail-wk-failed">{parts.failed}</span>{w.sep}</>}{parts.rest}</span>
              </span>
            </span>
            <span className="rail-wk-go" aria-hidden="true"><Icon name="grid" size={12} /><span className="rail-wk-chevron"><Icon name="chevronLeft" size={9} /></span></span>
          </button>
        </div>
        {job.open && (
          <div className="rail-wk-members">
            {job.shown.map((item) => <WorkerItem key={item.row.id} item={workflowJob ? { ...item, subBot: null } : item} now={now} lang={lang} actions={actions} />)}
            <More more={job.more} showingAll={job.showingAll} label={w.moreLabel(job.title, job.more)} onClick={() => actions.onAll(job.key)} lang={lang} />
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="rail-wk-jobwrap" data-job={job.key}>
      <div className={classes} data-state={state}>
        <button type="button" className="rail-wk-open" aria-expanded={job.open} onClick={() => actions.onToggleJob(job.key)}
          aria-label={[job.open ? w.closeJob(job.title) : w.openJob(job.title, job.members.length), subBot ? w.ofSubBot(subBot.name) : "", meta].filter(Boolean).join(", ")}>
          <span className="subagent-arrow" aria-hidden="true"><Icon name="turnDownRight" size={11} /></span>
          <StateMark state={state} viewed={false} />
          <span className="rail-wk-text">
            {/* The dots beside the name, outside its ellipsis: a long name is cut, never the dots. */}
            <span className="rail-wk-jobline">
              <span className="rail-wk-name">{job.title}</span>
              <span className="rail-wk-pips" aria-hidden="true">{job.members.map((item) => <span key={item.row.id} className={`rail-wk-pip ${item.state}`} />)}</span>
            </span>
            <span className="rail-wk-meta">
              <SubBotTag subBot={subBot} />
              <span className="rail-wk-state">{parts.failed && <><span className="rail-wk-failed">{parts.failed}</span>{w.sep}</>}{parts.rest}</span>
            </span>
          </span>
          <span className={`rail-wk-chevron${job.open ? " open" : ""}`} aria-hidden="true"><Icon name="chevronLeft" size={9} /></span>
        </button>
      </div>
      {job.open && (
        <div className="rail-wk-members">
          {/* The workflow name is already in the job header. */}
          {job.shown.map((item) => <WorkerItem key={item.row.id} item={workflowJob ? { ...item, subBot: null } : item} now={now} lang={lang} actions={actions} />)}
          <More more={job.more} showingAll={job.showingAll} label={w.moreLabel(job.title, job.more)} onClick={() => actions.onAll(job.key)} lang={lang} />
        </div>
      )}
    </div>
  );
}

const entryKey = (entry: RailEntry) => (entry.kind === "job" ? entry.key : entry.groupKey);

/** A bot's list (its sub bots' workers in it, labelled). */
export function RailWorkerList({ botId, list, name, now, lang, actions }: {
  botId: string; list: List; name: string; now: number; lang: string | null; actions: RailWorkerActions;
}) {
  const w = railWords(lang);
  const overview = actions.onOverview && list.total >= RAIL_JOB_MANY ? actions.onOverview : null;
  return (
    <div className="rail-wk" data-bot={botId}>
      {list.items.map((entry) => entry.kind === "job"
        ? <JobItem key={entryKey(entry)} botId={botId} job={entry} now={now} lang={lang} actions={actions} />
        : <WorkerItem key={entryKey(entry)} item={entry} now={now} lang={lang} actions={actions} />)}
      {overview ? (
        <div className="rail-wk-foot">
          <More more={list.more} showingAll={list.showingAll} label={w.moreLabel(name, list.more)} onClick={() => actions.onAll(botId)} lang={lang} />
          <button type="button" className="rail-wk-all" title={w.overviewAll(list.total)} aria-label={w.overviewAll(list.total)} onClick={() => overview(botId, null)}>
            <Icon name="grid" size={12} />{list.total}
          </button>
        </div>
      ) : <More more={list.more} showingAll={list.showingAll} label={w.moreLabel(name, list.more)} onClick={() => actions.onAll(botId)} lang={lang} />}
    </div>
  );
}
