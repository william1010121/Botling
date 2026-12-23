// The Resource dispatch tab (資源調度, design B2): an ordinary tab of every bot's tab bar on the desktop. A project bot's tab
// shows its own project (the project bot and its sub bots); the main bot's shows every project, one row each. Upper half:
// this Mac and the account quotas (DispatchSummary). Lower half: how many workers ran at once today (chart 2) above the
// workers' time lanes on the same time axis (chart 1), and today's results (chart 3). A lane opens its worker. The timeline
// zooms (ZoomTimeline) on both the project's tab and the main bot's.
import { railWaitDetail } from "./rail-workers";
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import type { BotView, SubagentRowView } from "../contract";
import type { Client } from "./client";
import { axisOf, clampRange, concurrency, ENGINES, isZoomed, laneSide, MIN_SPAN, orderLanes, panRange, peakIn, PRESETS, presetOf, presetRange,
  projectsOf, rangeAxis, results, rowsMayBeCut, scopeOf, stepAt, taskText, todayLanes, zoomAround,
  type Engine, type Lane, type Preset, type Range, type Step } from "./dispatch-model";
import { DispatchSummary, FloatTip, tipPlace, useWidth, type TipState } from "./DispatchSummary";
import { EngineMark, engineNames } from "./engine-mark";
import { SatelliteBadge } from "./satellite-badge";
import { PickMark, pickTitle } from "./worker-pick";
import { Icon } from "./icons";
import type { WorkspaceView } from "./store";
import { clock } from "./worker-panel";

type OpenWorker = (botId: string, row: Pick<SubagentRowView, "id" | "subBot">) => void;
type Axis = ReturnType<typeof rangeAxis>;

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

/** Chart 2: workers at once, stacked by engine, as steps; the dashed line is Claude's limit per bot. `peak` is the most within the axis. */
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
  const wait = running ? row.waitingOn?.title || (row.waitingForNetwork ? (zh ? "等待網路" : "Waiting for network") : "")
    : row.wait ? `${row.wait.label} · ${railWaitDetail(row.wait, now, zh ? "zh-Hant" : "en")}` : "";
  const facts = [lane.engine && engineNames[lane.engine], row.workerModel, row.pick?.effort,
    `${clock(lane.from)}–${running ? (zh ? "現在" : "now") : clock(lane.to)}（${minutes((running ? now : lane.to) - lane.from, zh)}）`].filter(Boolean).join(" · ");
  return <span className="dispatch-tip" role="tooltip">
    <b>{row.title || "Worker"}</b> · {STATES[lane.status][zh ? 1 : 0]}{row.host ? ` · ${zh ? "在" : "on"} ${row.host.name}` : ""}
    <span className="dispatch-tip-task">{taskText(row)}</span>
    <span className="m">{lane.engine && <EngineMark engine={lane.engine} size={11} />}
      <SatelliteBadge satellite={row.satellite} lang={zh ? "zh-Hant" : "en"} className="subagent-sat" />{facts}{wait && <><br />{wait}</>}
      {row.pick && <><br />{pickTitle(row.pick, zh ? "zh-Hant" : "en")}</>}</span>
    <span className="open"><Icon name="arrowUpRight" size={11} />{zh ? "點一下開啟這個 worker" : "Click to open this worker"}</span>
  </span>;
}

function LaneRow({ lane, axis, now, zh, tag, open, zoomed }: { lane: Lane; axis: Axis; now: number; zh: boolean; tag: string | null; open: OpenWorker; zoomed: boolean }) {
  const { row, status } = lane;
  const live = row.status === "running";
  const left = axis.x(lane.from), right = axis.x(live ? now : lane.to);
  const waitWidth = lane.waitSince !== null && right > left ? (right - axis.x(lane.waitSince)) / (right - left) * 100 : 0;
  const name = row.title || "Worker";
  // Zoomed in, a lane wholly outside the range dims and points to its side.
  const side = zoomed ? laneSide(lane, axis) : null;
  return <button type="button" className={"dispatch-lane" + (side ? ` off off-${side === "before" ? "l" : "r"}` : "")} data-status={status} data-worker={row.id}
    onClick={() => open(lane.owner.id, row)} aria-label={`${name}, ${STATES[status][zh ? 1 : 0]}${tag ? `, ${tag}` : ""}`}>
    <span className="who">
      <span className={`wk-s ${status}`} aria-hidden="true">{glyph(status)}</span>
      {lane.engine && <span className="dispatch-engine" title={engineNames[lane.engine]}><EngineMark engine={lane.engine} size={12} /></span>}
      <span className="wk-nm">{name}</span>
      <PickMark pick={row.pick} lang={zh ? "zh-Hant" : "en"} className="wk-pick" />
      {tag && <span className="dispatch-botag">{tag}</span>}
    </span>
    <span className="track hit" style={{ "--tip-x": `${right}%` } as CSSProperties}>
      <span className={`dispatch-bar ${status}${live ? " live" : ""}`} style={{ left: `${left}%`, width: `${Math.max(right - left, 0)}%` }}>
        {waitWidth > 0 && <i className="dispatch-wait" style={{ width: `${Math.min(100, waitWidth)}%` }} />}
        {lane.network && <i className="dispatch-wait-cap" />}
      </span>
      {side && <i className={"edge " + (side === "before" ? "l" : "r")} aria-hidden="true">{side === "before" ? "‹" : "›"}</i>}
      <Tip lane={lane} now={now} zh={zh} />
    </span>
  </button>;
}

/** The grid lines and the "now" line over every row, in the track column. */
function NowLayer({ axis, now }: { axis: Axis; now: number }) {
  return <div className="dispatch-nowwrap" aria-hidden="true"><span /><span className="track">
    {axis.ticks.map(at => <i key={at} className="dispatch-gl" style={{ left: `${axis.x(at)}%` }} />)}
    {axis.inside(now) && <i className="dispatch-now" style={{ left: `${axis.x(now)}%` }} />}
  </span></div>;
}

function AxisRow({ axis, now, cut, zh, trackRef }: { axis: Axis; now: number; cut: boolean; zh: boolean; trackRef: RefObject<HTMLSpanElement | null> }) {
  const nowIn = axis.inside(now);
  // A tick under the "now" label would collide with it.
  const ticks = axis.ticks.filter(at => !nowIn || Math.abs(axis.x(at) - axis.x(now)) / 100 * axis.px > 44);
  return <div className="dispatch-axis">
    <span className="who">{cut && <span className="dispatch-cut" title={zh ? "每個 bot 只保留最近 100 列，今天較早的 worker 可能不在圖上" : "Each bot keeps its last 100 rows; earlier workers of today may be missing"}>
      {zh ? "較早的紀錄已截斷" : "Earlier rows cut"}</span>}</span>
    <span className="track" ref={trackRef}>
      {ticks.map(at => <span key={at} className={"dispatch-tick" + (axis.x(at) < 2 ? " first" : axis.x(at) > 97 ? " last" : "")}
        style={{ left: `${axis.x(at)}%` }}>{clock(at).replace(/^0/, "")}</span>)}
      {nowIn && <b className="dispatch-now-label" style={{ left: `${axis.x(now)}%` }}>{zh ? "現在" : "Now"} {clock(now)}</b>}
    </span>
  </div>;
}

/** What follows the pointer over the timeline: the cursor line with its time, the drag selection, the chart's note. */
type Hover = { cursor: { x: number; y: number; label: string } | null; sel: { left: number; width: number; label: string } | null; tip: TipState };
type SetHover = (patch: Partial<Hover>) => void;
function HoverLayer({ bind }: { bind: RefObject<SetHover> }) {
  const [hover, setHover] = useState<Hover>({ cursor: null, sel: null, tip: null });
  useEffect(() => {
    bind.current = patch => setHover(before => ({ ...before, ...patch }));
    return () => { bind.current = () => {}; };
  }, [bind]);
  return <>
    <div className="dispatch-nowwrap dispatch-hover" aria-hidden="true"><span /><span className="track">
      {hover.sel && <i className="dispatch-sel" style={{ left: hover.sel.left, width: hover.sel.width }}><b>{hover.sel.label}</b></i>}
      {hover.cursor && <i className="dispatch-cursor" style={{ left: hover.cursor.x }} />}
      {hover.cursor && <b className="dispatch-cursor-label" style={{ left: hover.cursor.x, top: hover.cursor.y }}>{hover.cursor.label}</b>}
    </span></div>
    <FloatTip tip={hover.tip} />
  </>;
}

const PRESET_NAMES: Record<Preset, readonly [string, string]> = { hour: ["Last hour", "近 1 小時"], threeHours: ["Last 3 hours", "近 3 小時"], today: ["Today", "今天"] };

/** The range menu: the presets with their spans, and how else to zoom and pan. */
function RangeMenu({ current, now, domain, zh, pick, close }: { current: Preset | null; now: number; domain: Range; zh: boolean; pick: (range: Range) => void; close: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const outside = (event: Event) => { if (event.target instanceof Node && !box.current?.parentElement?.contains(event.target)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); close(); } };
    document.addEventListener("click", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("click", outside); document.removeEventListener("keydown", escape); };
  }, [close]);
  return <div ref={box} className="wk-menu tl-menu" role="menu" aria-label={zh ? "顯示範圍" : "Range"}>
    {PRESETS.map(preset => {
      const range = presetRange(preset, now, domain);
      return <button key={preset} type="button" role="menuitemradio" aria-checked={current === preset} className="wk-row" onClick={() => { close(); pick(range); }}>
        <span className="ck">{current === preset && <Icon name="check" size={12} />}</span>{PRESET_NAMES[preset][zh ? 1 : 0]}
        <span className="wk-tm">{clock(range.from)}–{clock(Math.min(range.to, now))}</span></button>;
    })}
    <hr />
    <div className="hint">{zh
      ? <>在圖上拖曳：選範圍放大<br /><kbd>⌘</kbd>/<kbd>Ctrl</kbd>＋滾輪、捏合：縮放<br />左右滑、<kbd>Shift</kbd>＋滾輪：平移<br />
        <kbd>+</kbd> <kbd>−</kbd> <kbd>0</kbd>：放大、縮小、重設</>
      : <>Drag on the chart: zoom to a range<br /><kbd>⌘</kbd>/<kbd>Ctrl</kbd>+wheel, pinch: zoom<br />Swipe sideways, <kbd>Shift</kbd>+wheel: pan<br />
        <kbd>+</kbd> <kbd>−</kbd> <kbd>0</kbd>: zoom in, out, reset</>}</div>
  </div>;
}

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Today's timeline with its zoom: the range menu and the zoom buttons, ⌘/Ctrl+wheel or pinch around the pointer, a drag
 * across a chart or the lanes for a range, + − 0, and (zoomed) the whole day's overview whose box pans and resizes.
 * The range lives only while the tab is open. `rows` draws the rows under the axis for the range shown.
 */
function ZoomTimeline({ lanes, now, zh, cut, limit, note, rows }: {
  lanes: Lane[]; now: number; zh: boolean; cut: boolean; limit?: number; note: string;
  rows: (axis: Axis, zoomed: boolean, dayFrom: number) => ReactNode;
}) {
  const whole = axisOf(lanes, now);
  const domain: Range = { from: whole.from, to: whole.to };
  const [range, setRange] = useState<Range | null>(null);
  const [menu, setMenu] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const [axisTrack, px] = useWidth<HTMLSpanElement>();
  const view = range ? clampRange(range, domain) : domain;
  const zoomed = range !== null && isZoomed(view, domain);
  const axis = rangeAxis(view, now, px || 800);
  const { steps } = concurrency(lanes, domain.from, now);
  const hover = useRef<SetHover>(() => {});
  const live = useRef({ view, domain, now, steps, zoomed });
  live.current = { view, domain, now, steps, zoomed };
  const animation = useRef(0);
  const drag = useRef<{ x: number; moved: boolean } | null>(null);
  const swallowClick = useRef(false);
  /** Ends the drag in progress; a release outside the window sends no pointerup, so the next move with no button down ends it too. */
  const endDrag = useRef<((done: { type: string; clientX: number }) => void) | null>(null);
  const unlisten = useRef<(() => void) | null>(null);

  useEffect(() => () => { cancelAnimationFrame(animation.current); unlisten.current?.(); }, []);

  const show = (next: Range, animate = true) => {
    const { view: from, domain: within } = live.current;
    const target = clampRange(next, within);
    const settle = (value: Range) => setRange(isZoomed(value, within) ? value : null);
    cancelAnimationFrame(animation.current);
    if (!animate || reducedMotion() || typeof requestAnimationFrame !== "function") { settle(target); return; }
    const started = performance.now();
    const frame = (time: number) => {
      const k = Math.min(1, (time - started) / 200), ease = 1 - (1 - k) ** 3;
      const value = { from: from.from + (target.from - from.from) * ease, to: from.to + (target.to - from.to) * ease };
      if (k < 1) { setRange(value); animation.current = requestAnimationFrame(frame); } else settle(target);
    };
    animation.current = requestAnimationFrame(frame);
  };
  const zoomBy = (factor: number, center?: number, animate = true) => {
    const { view: current, domain: within, now: at } = live.current;
    const middle = center ?? (at >= current.from && at <= current.to ? at : (current.from + current.to) / 2);
    show(zoomAround(current, factor, middle, within), animate);
  };
  const reset = () => show(live.current.domain);

  const trackBox = () => axisTrack.current?.getBoundingClientRect() ?? null;
  const timeAt = (clientX: number) => {
    const track = trackBox(), { view: current } = live.current;
    return track && track.width ? current.from + (clientX - track.left) / track.width * (current.to - current.from) : current.from;
  };
  const onTrack = (target: EventTarget | null) => target instanceof Element && !!target.closest(".track.hit") && !target.closest(".dispatch-ov");

  // ⌘/Ctrl+wheel and pinch (a wheel with ctrlKey) zoom around the pointer; Shift+wheel or a sideways swipe pans when zoomed.
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (!onTrack(event.target)) return;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        zoomBy(Math.exp(event.deltaY * (event.deltaMode ? 0.05 : 0.0035)), timeAt(event.clientX), false);
      } else if (live.current.zoomed && (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY))) {
        event.preventDefault();
        const track = trackBox();
        if (!track?.width) return;
        const { view: current, domain: within } = live.current;
        const delta = (event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX) / track.width * (current.to - current.from);
        show(panRange(current, delta, within), false);
      }
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  });

  const headTip = (at: number): ReactNode => {
    if (at > live.current.now) return <><div className="tt"><b>{clock(at)}</b></div><div className="tk">{zh ? "還沒到" : "Not yet"}</div></>;
    const step = stepAt(live.current.steps, at);
    const counts = ENGINES.filter(engine => step && step.counts[engine] > 0);
    return <>
      <div className="tt"><b>{clock(at)}</b><span className="tk">{zh ? `同時 ${step?.total ?? 0} 個` : `${step?.total ?? 0} at once`}</span></div>
      <div className="row">{counts.length ? counts.map(engine => <span key={engine} className="cnt" title={engineNames[engine]}><EngineMark engine={engine} size={11} />{step!.counts[engine]}</span>)
        : zh ? "沒有 worker 在跑" : "No workers running"}</div>
      <div className="tk">{zh ? "拖曳選一段放大 · ⌘/Ctrl＋滾輪縮放" : "Drag to zoom to a range · ⌘/Ctrl+wheel to zoom"}</div>
    </>;
  };
  const pointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const track = trackBox(), element = box.current;
    if (!track || !element) return;
    const held = drag.current;
    if (held && event.buttons === 0) endDrag.current?.({ type: "pointercancel", clientX: event.clientX });
    else if (held) {
      if (!held.moved && Math.abs(event.clientX - held.x) > 4) { held.moved = true; element.classList.add("selecting"); }
      if (held.moved) {
        const x1 = Math.max(track.left, Math.min(held.x, event.clientX)), x2 = Math.min(track.right, Math.max(held.x, event.clientX));
        const a = timeAt(x1), b = timeAt(x2);
        hover.current({ sel: { left: x1 - track.left, width: x2 - x1, label: `${clock(a)}–${clock(b)} · ${minutes(b - a, zh)}` }, tip: null, cursor: null });
        return;
      }
    }
    if (!onTrack(event.target) || event.clientX < track.left || event.clientX > track.right) { hover.current({ cursor: null, tip: null }); return; }
    const at = timeAt(event.clientX);
    const axisRow = axisTrack.current?.parentElement;
    const cursor = { x: event.clientX - track.left, y: (axisRow?.offsetTop ?? 0) - 8, label: clock(at) };
    const onHead = event.target instanceof Element && !!event.target.closest(".dispatch-tl-head");
    const place = onHead ? tipPlace(element, event.clientX, event.clientY) : null;
    hover.current({ cursor, tip: place ? { ...place, body: headTip(at) } : null });
  };
  const pointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !onTrack(event.target)) return;
    unlisten.current?.();
    drag.current = { x: event.clientX, moved: false };
    const detach = () => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      endDrag.current = unlisten.current = null;
    };
    const up = (done: { type: string; clientX: number }) => {
      detach();
      const held = drag.current;
      drag.current = null;
      box.current?.classList.remove("selecting");
      hover.current({ sel: null });
      if (!held?.moved || done.type === "pointercancel") return;
      // The drag ends over a lane: its click must not open the worker.
      swallowClick.current = true;
      setTimeout(() => { swallowClick.current = false; }, 0);
      const track = trackBox();
      if (!track) return;
      const a = timeAt(Math.max(track.left, Math.min(held.x, done.clientX))), b = timeAt(Math.min(track.right, Math.max(held.x, done.clientX)));
      if (b - a >= 2 * 60_000) show({ from: a, to: b });
    };
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    endDrag.current = up;
    unlisten.current = detach;
  };
  const keyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey || (event.target instanceof Element && event.target.closest(".tl-menu, input, textarea"))) return;
    if (event.key === "+" || event.key === "=") { event.preventDefault(); zoomBy(0.5); }
    else if (event.key === "-") { event.preventDefault(); zoomBy(2); }
    else if (event.key === "0") { event.preventDefault(); reset(); }
  };

  const peak = peakIn(steps, view, now);
  const preset = presetOf(view, now, domain);
  const rangeName = preset ? PRESET_NAMES[preset][zh ? 1 : 0] : `${clock(view.from)}–${clock(view.to)}`;
  const zoomInTitle = zh ? "放大（＋）· 也可 ⌘/Ctrl＋滾輪、觸控板捏合，或在圖上拖曳選範圍" : "Zoom in (+) · also ⌘/Ctrl+wheel, pinch, or drag a range on the chart";
  return <div ref={box} className={"dispatch-tl" + (zoomed ? " zoomed" : "")} tabIndex={-1} onPointerMove={pointerMove} onPointerDown={pointerDown}
    onPointerLeave={() => { if (!drag.current) hover.current({ cursor: null, tip: null }); }} onKeyDown={keyDown}
    onClickCapture={event => { if (swallowClick.current) { swallowClick.current = false; event.preventDefault(); event.stopPropagation(); } }}>
    <NowLayer axis={axis} now={now} />
    <div className="dispatch-tl-head">
      <span className="who">
        <span className="tl-tools">
          <button type="button" className="tl-range" aria-haspopup="menu" aria-expanded={menu} title={zh ? "顯示範圍" : "Range"} onClick={() => setMenu(!menu)}>
            <span>{rangeName}</span><Icon name="chevronDown" size={10} /></button>
          <button type="button" className="tl-btn" title={zh ? "縮小（−）" : "Zoom out (−)"} aria-label={zh ? "縮小" : "Zoom out"} disabled={!zoomed} onClick={() => zoomBy(2)}>
            <Icon name="zoomOut" size={14} /></button>
          <button type="button" className="tl-btn" title={zoomInTitle} aria-label={zh ? "放大" : "Zoom in"} disabled={view.to - view.from <= MIN_SPAN + 1} onClick={() => zoomBy(0.5)}>
            <Icon name="zoomIn" size={14} /></button>
          <button type="button" className="tl-btn" title={zh ? "回到今天整天（0）" : "Back to the whole day (0)"} aria-label={zh ? "重設縮放" : "Reset zoom"}
            disabled={!zoomed} onClick={reset}>
            <Icon name="uturn" size={14} /></button>
          {menu && <RangeMenu current={preset} now={now} domain={domain} zh={zh} pick={next => show(next)} close={() => setMenu(false)} />}
        </span>
        <span className="dispatch-axis-note">{note}</span>
      </span>
      <span className="track hit"><Concurrency steps={steps} peak={peak} axis={axis} now={now} height={56} limit={limit} zh={zh} /></span></div>
    <AxisRow axis={axis} now={now} cut={cut} zh={zh} trackRef={axisTrack} />
    {rows(axis, zoomed, domain.from)}
    {zoomed && <Overview steps={steps} domain={domain} view={view} now={now} zh={zh} show={show} />}
    <HoverLayer bind={hover} />
  </div>;
}

/** Zoomed in: the whole day's workers at once, the range shown as a box that pans when dragged and resizes from its edges. */
function Overview({ steps, domain, view, now, zh, show }: { steps: Step[]; domain: Range; view: Range; now: number; zh: boolean; show: (range: Range, animate?: boolean) => void }) {
  const track = useRef<HTMLSpanElement>(null);
  const held = useRef<{ edge: "l" | "r" | null; start: number; view: Range } | null>(null);
  const whole = rangeAxis(domain, now, 800);
  const timeAt = (clientX: number) => {
    const box = track.current?.getBoundingClientRect();
    return box?.width ? domain.from + (clientX - box.left) / box.width * (domain.to - domain.from) : domain.from;
  };
  const a = whole.x(view.from), b = whole.x(view.to);
  return <div className="dispatch-ov">
    <span className="who"><Icon name="search" size={12} />{zh ? "全天 · 拖曳框框平移" : "Whole day · drag the box to pan"}</span>
    <span ref={track} className="track"
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.stopPropagation();
        const target = event.target instanceof Element ? event.target : null;
        if (!target?.closest(".win")) { const center = timeAt(event.clientX), half = (view.to - view.from) / 2; show({ from: center - half, to: center + half }); return; }
        held.current = { edge: target.classList.contains("l") ? "l" : target.classList.contains("r") ? "r" : null, start: timeAt(event.clientX), view };
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }}
      onPointerMove={event => {
        const drag = held.current;
        if (!drag) return;
        const delta = timeAt(event.clientX) - drag.start;
        if (drag.edge === "l") show({ from: Math.min(drag.view.from + delta, drag.view.to - MIN_SPAN), to: drag.view.to }, false);
        else if (drag.edge === "r") show({ from: drag.view.from, to: Math.max(drag.view.to + delta, drag.view.from + MIN_SPAN) }, false);
        else show({ from: drag.view.from + delta, to: drag.view.to + delta }, false);
      }}
      onPointerUp={() => { held.current = null; }} onPointerCancel={() => { held.current = null; }}>
      <Concurrency steps={steps} peak={peakIn(steps, domain, now)} axis={whole} now={now} height={22} zh={zh} mini />
      <i className="shade" style={{ left: 0, width: `${a}%` }} /><i className="shade" style={{ left: `${b}%`, right: 0 }} />
      <i className="win" style={{ left: `${a}%`, width: `${b - a}%` }} title={`${clock(view.from)}–${clock(view.to)}`}><i className="l" /><i className="r" /></i>
    </span>
  </div>;
}

function TimelineRows({ lanes, axis, now, zh, rootId, open, zoomed }: {
  lanes: Lane[]; axis: Axis; now: number; zh: boolean; rootId: string; open: OpenWorker; zoomed: boolean;
}) {
  const [more, setMore] = useState(false);
  const { running, ended, visible, folded, span } = orderLanes(lanes);
  const tag = (lane: Lane) => lane.owner.id === rootId ? null : lane.owner.name;
  const row = (lane: Lane) => <LaneRow key={lane.key} lane={lane} axis={axis} now={now} zh={zh} tag={tag(lane)} open={open} zoomed={zoomed} />;
  return <>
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
  </>;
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
function Projects({ bots, axis, now, zh, open, openProject, zoomed, dayFrom }: {
  bots: BotView[]; axis: Axis; now: number; zh: boolean; open: OpenWorker; openProject: (botId: string) => void; zoomed: boolean; dayFrom: number;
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
    const { steps } = concurrency(lanes, dayFrom, now);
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
        <span className="track hit"><Concurrency steps={steps} peak={peakIn(steps, axis, now)} axis={axis} now={now} height={30} zh={zh} mini /></span>
      </div>
      {live.map(lane => <LaneRow key={lane.key} lane={lane} axis={axis} now={now} zh={zh} tag={lane.owner.id === project.id ? null : lane.owner.name} open={open} zoomed={zoomed} />)}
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
          : subs.length ? `${zh ? "含子聊天室 " : "with chats "}${subs.map(sub => sub.name).join(zh ? "、" : ", ")}` : ""}</span>
        {stale && <small role="status" className="dispatch-warn">{zh ? "核心更新中 · 先前快照" : "Core updating · previous snapshot"}</small>}</h3>
      <div className="dispatch-results" title={zh ? "今天結束的 worker" : "Workers ended today"}>
        <span className="dispatch-rlabel">{zh ? "今天結果" : "Today's results"}</span>
        <ResultBar lanes={lanes} zh={zh} failedOpen={failedOpen} onFailed={res.failed.length ? () => setFailedOpen(!failedOpen) : undefined} />
        {failedOpen && res.failed.length > 0 && <FailedList client={client} lanes={res.failed} zh={zh} open={openSubagent} close={() => setFailedOpen(false)} />}
      </div>
    </div>
    <ZoomTimeline lanes={lanes} now={now} zh={zh} cut={cut} limit={limit} note={main ? (zh ? "全部同時執行" : "All at once") : zh ? "同時執行" : "At once"}
      rows={(axis, zoomed, dayFrom) => main
        ? <Projects bots={view.bots} axis={axis} now={now} zh={zh} open={openSubagent} openProject={openProject} zoomed={zoomed} dayFrom={dayFrom} />
        : <TimelineRows lanes={lanes} axis={axis} now={now} zh={zh} rootId={rootId} open={openSubagent} zoomed={zoomed} />} />
    {main ? <p className="dispatch-foot">{zh ? "每個專案一列：同時執行小圖、今天結果比例、進行中的 worker；點 ↗ 開該專案的資源調度分頁看完整時間軸"
      : "One row per project: workers at once, today's results and running workers; ↗ opens the project's own tab with the full timeline"}</p>
      : <Legend zh={zh} />}
  </section>;
}
