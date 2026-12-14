// The 4A worker wall occupies the main page. Each visible card reads its own live transcript.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BotView, StepView, SubagentRowView, SubagentView } from "../contract";
import { formatDuration } from "../contract/duration";
import { ENGINE_ICONS, ENGINE_NAMES } from "../../../Web/src/engine-icons";
import { Icon, type IconName } from "./icons";
import { type RailWorkerState } from "./rail-workers";
import { overviewJobs, overviewSections, overviewWords, type OverviewWords, type OverviewWorker } from "./worker-overview";


/** Reads one worker's whole view (its steps); the page asks again every few seconds while it runs. */
type LoadWorker = (ownerId: string, id: string) => Promise<SubagentView | null>;

const REFRESH_MS = 4_000;
/** A pane draws its newest this many steps; "N earlier" draws this many more (a worker has up to 500). */
const PANE_STEPS = 60;
const COLS_KEY = "botling.workerOverview.cols";
const readCols = (): number => { try { const n = Number(localStorage.getItem(COLS_KEY)); return n === 2 || n === 3 || n === 4 ? n : 3; } catch { return 3; } };

function Mark({ state }: { state: RailWorkerState }) {
  if (state === "running") return <span className="rail-wk-mark running" aria-hidden="true" />;
  if (state === "failed") return <span className="rail-wk-mark failed" aria-hidden="true">!</span>;
  if (state === "stopped") return <span className="rail-wk-mark stopped" aria-hidden="true">■</span>;
  return <span className="rail-wk-mark done" aria-hidden="true"><Icon name="check" size={8} /></span>;
}

const keyOf = (worker: OverviewWorker) => `${worker.ownerId}/${worker.row.id}`;
const timeOf = (worker: OverviewWorker, now: number, lang: string | null) => {
  const end = worker.state === "running" ? now : worker.row.endedAt ?? worker.row.startedAt;
  return formatDuration(end - worker.row.startedAt, { style: "rounded", lang });
};

function Engine({ head }: { head: SubagentRowView["head"] }) {
  if (!head || !Object.hasOwn(ENGINE_ICONS, head)) return null;
  return <span className="wkov-engine" title={ENGINE_NAMES[head]} role="img" aria-label={ENGINE_NAMES[head]} dangerouslySetInnerHTML={{ __html: ENGINE_ICONS[head] }} />;
}

/** The finished workers behind one line: "Finished 9 ▸"; opened, they are the same rows, quieter. */
function Finished({ workers, now, lang, w, onPick, open, onToggle }: {
  workers: OverviewWorker[]; now: number; lang: string | null; w: OverviewWords; onPick: (worker: OverviewWorker) => void; open: boolean; onToggle: () => void;
}) {
  if (!workers.length) return null;
  return (
    <div className="wkov-finished">
      <button type="button" className="wkov-fold" aria-expanded={open} onClick={onToggle}>
        <span className={`rail-wk-chevron${open ? " open" : ""}`} aria-hidden="true"><Icon name="chevronLeft" size={10} /></span>
        {w.finished}<span className="storage-count">{workers.length}</span>
      </button>
      {open && workers.map((worker) => (
        <button key={keyOf(worker)} type="button" className={`wkov-row quiet ${worker.state}`} data-worker={worker.row.id} title={worker.row.prompt} onClick={() => onPick(worker)}>
          <Mark state={worker.state} /><span className="wkov-row-text"><span className="wkov-row-name">{worker.row.title || "Worker"}</span></span>
          <Engine head={worker.row.head} /><span className="wkov-row-time">{timeOf(worker, now, lang)}</span>
        </button>
      ))}
    </div>
  );
}

const TOOL_ICON: Record<string, IconName> = { Bash: "terminal", Read: "doc", Write: "doc", Edit: "doc", Grep: "search", Glob: "search", WebFetch: "globe", WebSearch: "globe" };

function Step({ step, last, running, w }: { step: StepView; last: boolean; running: boolean; w: OverviewWords }) {
  if (step.kind === "text") return <p className="wkov-say">{step.title}</p>;
  if (step.kind === "message") return <p className="wkov-say from">{step.from ? <b>{step.from}</b> : null}{step.title}</p>;
  const tool = step.tool ?? "";
  const icon = Object.hasOwn(TOOL_ICON, tool) ? TOOL_ICON[tool]! : "sparkles";
  const live = running && last && !step.done;
  const body = (
    <>
      <span className={`wkov-step-mark${step.failed ? " failed" : live ? " live" : ""}`} aria-hidden="true">{live ? null : step.failed ? "!" : <Icon name="check" size={9} />}</span>
      <Icon name={icon} size={13} className="wkov-step-icon" />
      <span className="wkov-step-title">{step.title}</span>
      {step.tool && <span className="wkov-step-tool">{step.tool}</span>}
    </>
  );
  const more = [step.detail, step.output].filter(Boolean).join("\n");
  return more ? (
    <details className={`wkov-step${step.failed ? " failed" : ""}`}>
      <summary>{body}</summary>
      <pre className="wkov-step-out" aria-label={w.steps}>{more.slice(0, 1200)}</pre>
    </details>
  ) : <div className={`wkov-step${step.failed ? " failed" : ""}`}><div className="wkov-step-line">{body}</div></div>;
}

/**
 * One worker's view (its steps): read when it is shown, and again every few seconds while it runs, unless `paused` (a pane scrolled out of sight
 * stops asking and reads once when it is back), and once more when its state changes (its result).
 */
function useWorkerView(worker: OverviewWorker, load: LoadWorker, paused = false): { view: SubagentView | null; failed: boolean } {
  const [view, setView] = useState<SubagentView | null>(null);
  const [failed, setFailed] = useState(false);
  const id = worker.row.id;
  const owner = worker.ownerId;
  const running = worker.state === "running";
  useEffect(() => {
    if (paused && running) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const next = await load(owner, id);
        if (alive) { setView(next); setFailed(!next); }
      } catch {
        if (alive) setFailed(true);
      }
      if (alive && running) timer = setTimeout(refresh, REFRESH_MS);
    }
    void refresh();
    return () => { alive = false; clearTimeout(timer); };
  }, [owner, id, worker.state, running, paused, load]);
  return { view, failed };
}

/**
 * One card of the wall: the worker's whole run, scrolled inside the card (wheel, trackpad, keys). It follows the newest step while you are at the bottom;
 * scroll up and it stops following (what you read stays put, new steps add below) and a button jumps back to the newest. The task is the first thing
 * in the scroll, then the steps; the newest 60 are drawn and "N earlier" draws 60 more above without moving what you were reading. Out of sight, it
 * stops asking for updates. A finished card keeps its place (`onDismiss` moves it behind "Finished").
 */
function Pane({ worker, load, now, lang, w, onChat, onDismiss }: {
  worker: OverviewWorker; load: LoadWorker; now: number; lang: string | null; w: OverviewWords; onChat: () => void; onDismiss: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const el = root.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const watch = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting), { rootMargin: "160px" });
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const { view, failed } = useWorkerView(worker, load, !visible);
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const heightBefore = useRef<number | null>(null);
  const [away, setAway] = useState(false);
  const [shown, setShown] = useState(PANE_STEPS);
  const all = view?.steps ?? [];
  const [anchor, setAnchor] = useState<string | null>(null);
  const hidden = away && anchor ? Math.max(0, all.findIndex((step) => step.id === anchor)) : Math.max(0, all.length - shown);
  const steps = all.slice(hidden);
  const running = worker.state === "running";
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (heightBefore.current !== null) { el.scrollTop += el.scrollHeight - heightBefore.current; heightBefore.current = null; }
    else if (follow.current) el.scrollTop = el.scrollHeight;
  }, [view, shown, away]);
  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    follow.current = bottom;
    setAway(!bottom);
    if (!bottom && !away) setAnchor(steps[0]?.id ?? null);
  };
  const jump = () => { follow.current = true; setAway(false); if (box.current) box.current.scrollTop = box.current.scrollHeight; };
  return (
    <div ref={root} className={`wkov-detail pane ${worker.state}`} data-worker={worker.row.id}>
      <header className="wkov-d-head" title={worker.row.prompt}>
        <Mark state={worker.state} />
        <h3 className="wkov-d-title">{worker.row.title || "Worker"}</h3>
        <Engine head={worker.row.head} />
        <span className={`wkov-d-state ${worker.state}`}>{w.states[worker.state]}</span>
        <span className="wkov-d-time">{timeOf(worker, now, lang)}</span>
        {!running && <button type="button" className="rail-wk-settle wkov-d-open" title={w.dismiss} aria-label={w.dismiss} onClick={onDismiss}><Icon name="xmark" size={13} /></button>}
        <button type="button" className="rail-wk-settle wkov-d-open" title={w.openChat} aria-label={w.openChat} onClick={onChat}><Icon name="arrowUpRight" size={13} /></button>
      </header>
      <div className="wkov-d-body" ref={box} tabIndex={0} role="log" aria-live="off" aria-label={worker.row.title || "Worker"} onScroll={onScroll}>
        {hidden > 0 && (
          <button type="button" className="wkov-earlier" onClick={() => {
            heightBefore.current = box.current?.scrollHeight ?? null;
            setAnchor(all[Math.max(0, hidden - PANE_STEPS)]?.id ?? null);
            setShown(steps.length + PANE_STEPS);
          }}>{w.earlier(hidden)}</button>
        )}
        {hidden === 0 && (
          <section className="wkov-task" aria-label={w.task}>
            <Icon name="bubble" size={12} className="wkov-task-icon" />
            <p>{view?.prompt ?? worker.row.prompt}</p>
          </section>
        )}
        {failed && !view ? <p className="storage-empty">{w.unavailable}</p> : !view ? <p className="wkov-hint">{w.loading}</p>
          : steps.length === 0 ? <p className="wkov-hint">{w.noSteps}</p>
          : <div className="wkov-steps" role="list" aria-label={w.steps}>
            {steps.map((step, index) => <Step key={step.id} step={step} last={index === steps.length - 1} running={running} w={w} />)}
          </div>}
        {view?.result && <section className="wkov-result" aria-label={w.result}><span className="wkov-result-lab">{w.result}</span><p>{view.result}</p></section>}
      </div>
      {away && <button type="button" className="wkov-jump" title={w.jump} aria-label={w.jump} onClick={jump}><Icon name="chevronDown" size={13} /></button>}
    </div>
  );
}

/** The page. `job` is the job the column's click came from (null: every worker); the "Show" menu changes it. */
export function WorkerOverview({ bot, bots, job: initialJob, now, lang, load, onOpen, onClose }: {
  bot: BotView; bots: BotView[]; job: string | null; now: number; lang: string | null; load: LoadWorker;
  onOpen: (ownerId: string, row: SubagentRowView) => void; onClose: () => void;
}) {
  const w = overviewWords(lang);
  const [scope, setScope] = useState<string>(initialJob ?? "*");
  const [finishedOpen, setFinishedOpen] = useState(false);
  const [cols, setCols] = useState(readCols);
  // The wall keeps each card where it first appeared (in the order the workers were first seen at work), so nothing jumps when one finishes: it stays,
  // marked, until its X puts it behind "Finished". Cards of failed workers stay the same way.
  const [order, setOrder] = useState<string[]>([]);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const jobs = useMemo(() => overviewJobs(bot, bots, now, w.noJob), [bot, bots, now, w.noJob]);
  const everyone = (scope === "*" ? jobs : jobs.filter((entry) => entry.key === scope)).flatMap((entry) => entry.workers);
  const { active, failed, finished } = overviewSections(everyone);
  const total = jobs.reduce((n, entry) => n + entry.workers.length, 0);
  const rows = [...active, ...failed];
  const fresh = rows.map(keyOf).filter((key) => !order.includes(key));
  useEffect(() => { if (fresh.length) setOrder((current) => [...current, ...fresh.filter((key) => !current.includes(key))]); }, [fresh.join("|")]);
  const byKey = new Map(everyone.map((worker) => [keyOf(worker), worker]));
  const wallWorkers = [...order, ...fresh].flatMap((key) => {
    const worker = byKey.get(key);
    return worker && (worker.state === "running" || !dismissed.has(key)) ? [worker] : [];
  });
  const onWall = new Set(wallWorkers.map(keyOf));
  const behind = everyone.filter((worker) => !onWall.has(keyOf(worker)));
  return (
    <div className="main-tab storage-main wkov-main" role="region" aria-label={w.title}>
      <div className="storage-tab wkov">
        <div className="storage-bar wkov-bar-top">
          <button type="button" className="storage-button wkov-back" title={w.back} aria-label={w.back} onClick={onClose}><Icon name="bubble" size={13} /></button>
          <h2 className="wkov-title"><Icon name="grid" size={14} />{w.title}
            <span className="wkov-counts">
              {active.length > 0 && <span className="wkov-count running"><Mark state="running" />{active.length}</span>}
              {failed.length > 0 && <span className="wkov-count failed"><Mark state="failed" />{failed.length}</span>}
              {finished.length > 0 && <span className="wkov-count done"><Mark state="done" />{finished.length}</span>}
            </span>
          </h2>
          <label className="storage-sort" title={w.columns}>
              <Icon name="grid" size={12} />
              <select aria-label={w.columns} value={cols} onChange={(event) => {
                const n = Number(event.target.value);
                setCols(n);
                try { localStorage.setItem(COLS_KEY, String(n)); } catch { /* kept until reload */ }
              }}>
                {[2, 3, 4].map((n) => <option key={n} value={n}>{w.perRow(n)}</option>)}
              </select>
            </label>
          <label className="storage-sort" title={w.scope}>
            <select aria-label={w.scope} value={scope} onChange={(event) => setScope(event.target.value)}>
              <option value="*">{w.all} · {total}</option>
              {jobs.map((entry) => <option key={entry.key || "none"} value={entry.key}>{entry.title} · {entry.workers.length}</option>)}
            </select>
          </label>
        </div>
          <div className="wkov-scroll">
            {everyone.length === 0 && <p className="storage-empty">{w.emptyHint(bot.name)}</p>}
            <div className="wkov-wall" data-cols={cols}>
              {wallWorkers.map((worker) => (
                <Pane key={keyOf(worker)} worker={worker} load={load} now={now} lang={lang} w={w}
                  onDismiss={() => setDismissed((current) => new Set(current).add(keyOf(worker)))} onChat={() => onOpen(worker.ownerId, worker.row)} />
              ))}
            </div>
            <Finished workers={behind} now={now} lang={lang} w={w} open={finishedOpen} onToggle={() => setFinishedOpen(!finishedOpen)} onPick={(worker) => onOpen(worker.ownerId, worker.row)} />
          </div>
      </div>
    </div>
  );
}
