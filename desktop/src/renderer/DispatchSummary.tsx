// The Resource dispatch tab's upper half (design B2, layout A): "This Mac" in one row (CPU, memory pressure, swap and free space),
// and the account quotas as one card per engine (chart 6): the main window's use since its start and where the last hour's
// pace takes it by the reset (hover or drag to scrub, ← → after a click), the engine's other windows as thin bars.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { UsageView, type BotView } from "../contract";
import type { DispatchResources, ResourcePoint } from "../dispatch-resources";
import type { Client } from "./client";
import {
  averagePace, burnOf, chartSpan, ENGINES, highUse, nearestReading, paceLine, processCounts, projectedUse, scrubStep, soonestGroup, stepPoints, windowLength,
  type Burn, type BurnPoint, type Engine,
} from "./dispatch-model";
import { EngineMark, engineNames } from "./engine-mark";
import { Icon } from "./icons";
import { clock, startOfDay } from "./worker-panel";

export const resourceBridge = () => (globalThis as { botling?: {
  dispatchResources?: () => Promise<DispatchResources | null>;
} }).botling?.dispatchResources;

// Stop both clocks when hidden or unmounted. The native sampler owns the cache across callers.
function useReadings(client: Client) {
  const [sample, setSample] = useState<DispatchResources | null>(null);
  const [quota, setQuota] = useState<UsageView | null>(null);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastQuota = 0;
    let pending = false;
    let request: AbortController | undefined;
    const visible = () => !stopped && !document.hidden;
    const tick = async () => {
      if (!visible() || pending) return;
      pending = true;
      if (!request && Date.now() - lastQuota >= 60_000) {
        lastQuota = Date.now();
        const controller = new AbortController();
        request = controller;
        const deadline = setTimeout(() => {
          if (request !== controller) return;
          request = undefined;
          controller.abort();
          if (visible()) setQuota(null);
        }, 8000);
        void client.request({ type: "usage.view", localOnly: true }, { signal: controller.signal })
          .then(value => { if (visible() && request === controller) setQuota(UsageView.safeParse(value).data ?? null); })
          .catch(() => { if (visible() && request === controller) setQuota(null); })
          .finally(() => { clearTimeout(deadline); if (request === controller) request = undefined; });
      }
      try {
        const result = await resourceBridge()?.();
        if (visible()) setSample(result ?? null);
      } catch { if (visible()) setSample(null); }
      finally {
        pending = false;
        if (visible()) timer = setTimeout(tick, 5000);
      }
    };
    const change = () => {
      clearTimeout(timer);
      if (visible()) void tick();
      else { request?.abort(); request = undefined; lastQuota = 0; setSample(null); setQuota(null); }
    };
    document.addEventListener("visibilitychange", change);
    void tick();
    return () => {
      stopped = true;
      request?.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", change);
    };
  }, [client]);
  return { sample, quota };
}

const HOUR = 3_600_000;
const bytes = (value: number | null | undefined, missing: string) => value == null ? missing
  : value >= 2 ** 40 ? (value / 2 ** 40).toFixed(1) + " TiB" : (value / 2 ** 30).toFixed(value >= 100 * 2 ** 30 ? 0 : 1) + " GiB";

/** The CPU line of the last hour (x by time); nothing until two readings exist. */
function CpuLine({ points, now }: { points: ResourcePoint[]; now: number }) {
  const known = points.filter((point): point is ResourcePoint & { cpu: number } => point.cpu !== null && now - point.at <= HOUR);
  if (known.length < 2) return <span className="dispatch-spark-gap" />;
  const x = (at: number) => ((at - (now - HOUR)) / HOUR * 200).toFixed(1);
  const y = (cpu: number) => (25 - cpu / 100 * 23).toFixed(1);
  const line = known.map((point, i) => `${i ? "L" : "M"}${x(point.at)},${y(point.cpu)}`).join(" ");
  return <svg className="dispatch-spark" viewBox="0 0 200 26" preserveAspectRatio="none" aria-hidden="true">
    <path className="fill" d={`${line} L${x(known.at(-1)!.at)},26 L${x(known[0]!.at)},26 Z`} />
    <path className="ln" d={line} />
  </svg>;
}

/** Memory pressure of the last hour, one cell a minute; nothing until two readings exist. */
function PressureBand({ points, now, zh }: { points: ResourcePoint[]; now: number; zh: boolean }) {
  const recent = points.filter(point => now - point.at <= HOUR);
  if (recent.length < 2) return <span className="dispatch-spark-gap" />;
  const raised = recent.filter(point => point.pressure === "warning" || point.pressure === "critical");
  const title = raised.length ? `${zh ? "近 1 小時壓力升高" : "Raised in the last hour"}: ${clock(raised[0]!.at)}–${clock(raised.at(-1)!.at)}`
    : zh ? "近 1 小時記憶體壓力正常" : "Normal for the last hour";
  return <span className="dispatch-band" title={title}>
    {Array.from({ length: 60 }, (_, i) => {
      const at = now - HOUR + (i + 1) * 60_000;
      const point = recent.find(candidate => Math.abs(candidate.at - at) < 30_000);
      return <i key={i} data-pressure={point?.pressure ?? "none"} />;
    })}
  </span>;
}

/** "1:30" (a countdown) or "1 小時 30 分" (`words`), "2 天 18 小時", "8 分". */
function span(ms: number, zh: boolean, words = false) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), rest = minutes % 60;
  if (days) return zh ? `${days} 天 ${hours} 小時` : `${days}d ${hours}h`;
  if (hours) return zh ? (words ? `${hours} 小時 ${rest} 分` : `${hours}:${String(rest).padStart(2, "0")}`) : `${hours}h ${rest}m`;
  return zh ? `${rest} 分` : `${rest}m`;
}
const weekday = (at: number, zh: boolean) => zh ? "週" + "日一二三四五六"[new Date(at).getDay()] : new Date(at).toLocaleDateString("en", { weekday: "short" });
/** "今天 18:40" on the day of `now`, else "週三 18:40". */
const when = (at: number, now: number, zh: boolean) =>
  (startOfDay(at) === startOfDay(now) ? (zh ? "今天" : "Today") : weekday(at, zh)) + " " + clock(at);
const pct = (used: number) => Math.round(used * 100);

/** A hover note placed in a positioned host (`x`, `y` relative to it), turned to the left near the host's right edge. */
export type TipState = { x: number; y: number; width: number; body: ReactNode; wide?: boolean } | null;
export function FloatTip({ tip }: { tip: TipState }) {
  if (!tip) return null;
  const room = tip.wide ? 330 : 290;
  const style: CSSProperties = tip.x + 14 + room > tip.width ? { left: "auto", right: Math.max(0, tip.width - tip.x + 14), top: tip.y + 16 } : { left: tip.x + 14, top: tip.y + 16 };
  return <div className={"dispatch-tip float" + (tip.wide ? "" : " narrow")} role="tooltip" style={style}>{tip.body}</div>;
}
/** Where a pointer (or a point on screen) falls in `host`. */
export const tipPlace = (host: HTMLElement | null, clientX: number, clientY: number) => {
  const box = host?.getBoundingClientRect();
  return box ? { x: clientX - box.left, y: clientY - box.top, width: box.width } : null;
};

export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, []);
  return [ref, width] as const;
}

/** One quota window with its readings of the current window and where they are headed. */
interface QuotaWindow {
  key: string; label: string; group: string | null; used: number | null; resetsAt: number | null; weekly: boolean;
  /** How long the window lasts (the chart's x range ends at the reset), when known. */
  length: number | null;
  missing?: string;
  points: BurnPoint[]; burn: Burn;
}

const agyLabel = (label: string, zh: boolean) => /week/i.test(label) ? (zh ? "每週" : "Weekly") : /^5\s*-?\s*h(ou)?r/i.test(label) ? (zh ? "5 小時" : "5 hours") : label;

function quotaWindows(engine: Engine, quota: UsageView | null, now: number, zh: boolean): QuotaWindow[] {
  const missing = zh ? "未回報" : "Unreported";
  const history = quota?.quotaHistory;
  const withBurn = (window: Omit<QuotaWindow, "points" | "burn">): QuotaWindow => {
    const series = history?.find(entry => entry.key === window.key && (entry.resetsAt === null || entry.resetsAt > now));
    const points = (series?.points ?? []).filter(point => point.at <= now);
    return { ...window, points, burn: window.used === null ? { kind: "few" } : burnOf(points, now, window.resetsAt) };
  };
  if (engine === "agy") {
    const agy = quota?.antigravity;
    const known = agy?.status === "available" ? agy.buckets : agy?.lastKnown?.buckets ?? [];
    const windows = known.filter(bucket => !bucket.disabled && bucket.remainingFraction !== undefined).map(bucket => withBurn({
      key: `agy.${bucket.group}.${bucket.label}`.slice(0, 120), label: agyLabel(bucket.label, zh) || bucket.group, group: bucket.group || bucket.label,
      used: bucket.resetsAt !== undefined && bucket.resetsAt <= now ? null : 1 - bucket.remainingFraction!, resetsAt: bucket.resetsAt ?? null,
      weekly: /week/i.test(bucket.label), length: windowLength(bucket.label) }));
    return windows.length ? windows : [withBurn({ key: "agy", label: "Antigravity", group: null, used: null, resetsAt: null, weekly: false, length: null, missing })];
  }
  const status = quota?.quotaStatus?.[engine];
  const limits = quota?.[engine];
  const windows = ([["fiveHour", zh ? "5 小時" : "5 hours", 5 * HOUR], ["week", zh ? "本週" : "Week", 7 * 24 * HOUR]] as const).flatMap(([name, label, length]): QuotaWindow[] => {
    const value = limits?.[name];
    if (!value) return [];
    const reset = value.resetsAt !== null && value.resetsAt <= now;
    return [withBurn({ key: `${engine}.${name}`, label, group: null, used: reset ? null : value.used, resetsAt: value.resetsAt, weekly: name === "week", length,
      ...(reset ? { missing: zh ? "已重置，等下一次讀數" : "Reset; waiting for a reading" } : {}) })];
  });
  if (windows.length && (!status || status === "available")) return windows;
  return [withBurn({ key: engine, label: zh ? "5 小時" : "5 hours", group: null, used: null, resetsAt: null, weekly: false, length: null,
    missing: status && status !== "missing" ? `${missing} (${status})` : missing })];
}

type Tone = "ok" | "warn" | "idle" | "faint";
/** The window's outlook in one line: runs out (when), lasts to the reset (with what is left), not in use, or too few readings. */
function verdictOf(window: QuotaWindow, now: number, zh: boolean): { tone: Tone; text: string } {
  if (window.missing) return { tone: "faint", text: window.missing };
  const { burn } = window;
  if (burn.kind === "few") return { tone: "faint", text: zh ? "讀數太少，還不能推算" : "Too few readings to project" };
  const last = window.points.at(-1);
  if (burn.beforeReset && burn.outAt) return { tone: "warn", text: zh ? `約 ${span(burn.outAt - now, zh, true)}後用完 · ${when(burn.outAt, now, zh)}`
    : `Runs out in ~${span(burn.outAt - now, zh)} · ${when(burn.outAt, now, zh)}` };
  const used = last?.used ?? window.used ?? 0;
  if (burn.perMs <= 0) return { tone: "idle", text: zh ? `目前沒在用 · 剩 ${100 - pct(used)}%` : `Not in use · ${100 - pct(used)}% left` };
  if (window.resetsAt === null || !last) return { tone: "ok", text: zh ? "沒有重置時間" : "No reset time" };
  const left = 100 - pct(projectedUse(last, burn.perMs, window.resetsAt));
  return { tone: "ok", text: zh ? `撐到重置 · 約剩 ${left}%` : `Lasts to the reset · ~${left}% left` };
}
const verdictIcon = (tone: Tone) => tone === "warn" ? "circleAlert" : tone === "ok" ? "circleCheck" : "circleMinus";

function resetText(window: QuotaWindow, now: number, zh: boolean) {
  if (window.resetsAt === null) return zh ? "沒有重置時間" : "No reset time";
  const at = when(window.resetsAt, now, zh), left = span(window.resetsAt - now, zh);
  return window.weekly ? (zh ? `${at} 重置（${left}後）` : `resets ${at} (in ${left})`)
    : zh ? `${span(window.resetsAt - now, zh)} 後重置` : `resets in ${span(window.resetsAt - now, zh)}`;
}
const basisTitle = (window: QuotaWindow, zh: boolean) => window.burn.kind === "rate"
  ? (zh ? "用近 1 小時的讀數算速度（15 分鐘內有 2 筆讀數以上）" : "Pace of the last hour's readings (two or more in the last 15 minutes)")
  : (zh ? `${window.points.length} 筆讀數；15 分鐘內有 2 筆讀數後才開始推算` : `${window.points.length} readings; projects once two fall in the last 15 minutes`);
const basisText = (window: QuotaWindow, zh: boolean) => window.burn.kind === "rate" ? (zh ? "近 1 小時速度" : "Last hour's pace")
  : (zh ? `${window.points.length} 筆讀數` : `${window.points.length} readings`);

/** The tooltip of a window (its bar, or the card's picker): use, latest reading, reset, outlook, basis. */
function windowTip(window: QuotaWindow, label: string, now: number, zh: boolean, pickHint: boolean): ReactNode {
  const verdict = verdictOf(window, now, zh);
  if (window.used === null) return <><div className="tt"><b>{label}</b></div><div className="tk">{window.missing ?? verdict.text}</div></>;
  const last = window.points.at(-1);
  return <>
    <div className="tt"><b>{label}</b><span className="tk">{zh ? `${pct(window.used)}% 已用 · 剩 ${100 - pct(window.used)}%`
      : `${pct(window.used)}% used · ${100 - pct(window.used)}% left`}</span></div>
    <div className="tk">{last ? `${zh ? "最新讀數" : "Latest reading"} ${when(last.at, now, zh)} · ` : ""}{resetText(window, now, zh)}</div>
    <div className={verdict.tone === "warn" ? "tw" : verdict.tone === "ok" ? "tg" : "tk"}>{verdict.text}</div>
    <div className="tk">{zh ? "依據：" : "Basis: "}{basisText(window, zh)}{pickHint ? (zh ? " · 點一下在大圖看" : " · click to chart it") : ""}</div>
  </>;
}

const CHART_H = 104, PAD = { top: 12, bottom: 16, left: 2, right: 4 };

/**
 * The main window's use since its start (solid steps, held to now), where the last hour's pace takes it by the reset (dashed;
 * with the window's average pace faint beside it), scrubbed by hover or ← →. With no reset time, the readings alone.
 */
type ShowTip = (at: { clientX: number; clientY: number } | null, body?: ReactNode) => void;

function QuotaChart({ window, now, zh, name, showTip }: { window: QuotaWindow; now: number; zh: boolean; name: string; showTip: ShowTip }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [cursor, setCursor] = useState<number | null>(null);
  const picked = useRef<number | null>(null);
  const points = window.points;
  const last = points.at(-1);
  const label = zh ? `${name} ${window.label}用量圖，滑過或按 ← → 看每個時間點` : `${name} ${window.label} use; hover or press ← → for each moment`;
  if (window.used === null) {
    return <div ref={ref} className="qc-chart empty" role="img" aria-label={label}><span>{window.missing ?? verdictOf(window, now, zh).text}</span></div>;
  }
  const { from: t0, to: t1, reset: hasReset } = chartSpan(window.resetsAt, window.length, points, now);
  /** Ahead of now is drawn only against a reset; without one the cursor stays on the readings. */
  const limit = hasReset ? t1 : now;
  const inner = Math.max(1, width - PAD.left - PAD.right);
  const x = (at: number) => PAD.left + (Math.min(Math.max(at, t0), t1) - t0) / (t1 - t0) * inner;
  const y = (used: number) => PAD.top + (1 - Math.min(Math.max(used, 0), 1)) * (CHART_H - PAD.top - PAD.bottom);
  const f = (value: number) => value.toFixed(1);
  const shown = points.filter(point => point.at >= t0);
  const burn = window.burn;
  const projection = hasReset && last && burn.kind === "rate" ? (() => {
    const warn = burn.beforeReset && burn.outAt !== null;
    const end = warn ? burn.outAt! : t1;
    return { warn, end, used: warn ? 1 : projectedUse(last, burn.perMs, t1) };
  })() : null;
  // The week's average pace, faint beside the last hour's (only when the main line is that recent pace and the start is known).
  const average = projection && last ? averagePace(last, window.length ? t0 : null) : null;
  const second = average !== null && last ? paceLine(last, average, t1) : null;
  const before = points.filter(point => point.at < t0).at(-1);
  const stepped = stepPoints(before ? [{ at: t0, used: before.used }, ...shown] : shown, now);
  const tAt = (clientX: number) => {
    const box = ref.current?.getBoundingClientRect();
    return box ? t0 + (clientX - box.left - PAD.left) / inner * (t1 - t0) : now;
  };
  /** The value the cursor sits on at `at` and its note: the nearest reading in the past, the projection ahead. */
  const valueAt = (at: number): { at: number; used: number; body: ReactNode } => {
    if (at <= now || !last) {
      const near = nearestReading(shown.length ? shown : points, at);
      if (!near) return { at, used: window.used!, body: <div className="tk">{zh ? "還沒有讀數" : "No readings yet"}</div> };
      const { point, previous } = near;
      const delta = previous ? point.used - previous.used : 0;
      return { at: point.at, used: point.used, body: <>
        <div className="tt"><b>{when(point.at, now, zh)}</b><span className="tk">{zh ? "讀數" : "Reading"}</span></div>
        <div className="row">{zh ? "已用" : "Used"} <b>{pct(point.used)}%</b> · {zh ? `剩 ${100 - pct(point.used)}%` : `${100 - pct(point.used)}% left`}</div>
        <div className="tk">{previous ? (zh ? `比前一筆（${clock(previous.at)}）${delta >= 0.005 ? "+" + pct(delta) + "%" : "沒有變化"}`
          : `Since the one before (${clock(previous.at)}): ${delta >= 0.005 ? "+" + pct(delta) + "%" : "no change"}`) : zh ? "第 1 筆讀數" : "First reading"}</div>
      </> };
    }
    if (burn.kind !== "rate" || !projection) return { at, used: last.used, body: <>
      <div className="tt"><b>{when(at, now, zh)}</b></div>
      <div className="tk">{zh ? "讀數太少，還不能推算" : "Too few readings to project"}</div>
      <div className="tk">{basisTitle(window, zh)}</div>
    </> };
    const used = projectedUse(last, burn.perMs, at);
    const outcome = projection.warn ? (zh ? `照這個速度 ${when(burn.outAt!, now, zh)} 用完，比重置早 ${span(t1 - burn.outAt!, zh)}`
      : `At this pace it runs out ${when(burn.outAt!, now, zh)}, ${span(t1 - burn.outAt!, zh)} before the reset`)
      : burn.perMs <= 0 ? (zh ? `目前沒在用，維持 ${pct(last.used)}%` : `Not in use; stays at ${pct(last.used)}%`)
      : zh ? `照這個速度撐到 ${when(t1, now, zh)} 重置，約剩 ${100 - pct(projection.used)}%`
      : `At this pace it lasts to the reset ${when(t1, now, zh)}, ~${100 - pct(projection.used)}% left`;
    return { at, used, body: <>
      <div className="tt"><b>{when(at, now, zh)}</b><span className="tk">{zh ? "推算" : "Projected"}</span></div>
      <div className="row">{zh ? "約" : "About"} <b>{pct(used)}%</b>{used >= 1 ? (zh ? "（已用完）" : " (used up)") : ""} · {basisText(window, zh)}</div>
      {average !== null && <div className="tk">{zh ? `照${window.weekly ? "本週" : "這段"}平均速度：約 ${pct(projectedUse(last, average, at))}%`
        : `At the ${window.weekly ? "week" : "window"}'s average pace: ~${pct(projectedUse(last, average, at))}%`}</div>}
      <div className={projection.warn ? "tw" : "tg"}>{outcome}</div>
    </> };
  };
  const place = (at: number, pointer?: { clientX: number; clientY: number }) => {
    const value = valueAt(Math.min(Math.max(at, t0), limit));
    picked.current = value.at;
    setCursor(value.at);
    const box = ref.current?.getBoundingClientRect();
    showTip(pointer ?? (box ? { clientX: box.left + x(value.at), clientY: box.top + y(value.used) } : null), value.body);
  };
  const leave = () => { setCursor(null); showTip(null); };
  const current = cursor === null ? null : valueAt(cursor);
  const end = projection ? { x: x(projection.end), y: y(projection.used) } : null;
  const endLabel = projection ? (projection.warn ? (zh ? `${when(projection.end, now, zh)} 用完` : `Runs out ${when(projection.end, now, zh)}`)
    : zh ? `撐到重置 · 剩 ${100 - pct(projection.used)}%` : `Lasts · ${100 - pct(projection.used)}% left`) : "";
  const labelWidth = endLabel.length * (zh ? 10.5 : 6.2) + 8;
  const labelX = end ? Math.max(PAD.left + 2, Math.min(end.x - 8 - labelWidth, width - PAD.right - labelWidth)) : 0;
  const labelY = projection && end ? (projection.warn ? end.y + 15 : Math.max(PAD.top + 10, end.y - 8)) : 0;
  const line = stepped.map((point, i) => `${i ? "L" : "M"}${f(x(point.at))},${f(y(point.used))}`).join(" ");
  return <div ref={ref} className={"qc-chart" + (current ? " hover" : "")} tabIndex={0} role="img" aria-label={label}
    onPointerMove={event => place(tAt(event.clientX), event)} onPointerLeave={leave} onBlur={leave}
    onPointerDown={event => { event.currentTarget.setPointerCapture?.(event.pointerId); place(tAt(event.clientX), event); }}
    onFocus={() => place(picked.current ?? now)}
    onKeyDown={event => {
      if (event.key === "Escape") { event.currentTarget.blur(); return; }
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      place(scrubStep(shown.length ? shown : points, picked.current ?? now, (event.key === "ArrowLeft" ? -1 : 1) * (t1 - t0) / (event.shiftKey ? 7 : 56), now));
    }}>
    {width > 0 && <svg viewBox={`0 0 ${width} ${CHART_H}`} aria-hidden="true">
      <rect className="future" x={f(x(now))} y={PAD.top} width={f(Math.max(0, x(t1) - x(now)))} height={CHART_H - PAD.top - PAD.bottom} />
      <line className="grid" x1={PAD.left} x2={width - PAD.right} y1={f(y(0.5))} y2={f(y(0.5))} />
      <line className="full" x1={PAD.left} x2={width - PAD.right} y1={f(y(1))} y2={f(y(1))} />
      <line className="full" x1={PAD.left} x2={width - PAD.right} y1={f(y(0))} y2={f(y(0))} />
      <text x={PAD.left + 2} y={f(y(1) - 3)}>100%</text>
      {hasReset && <line className="reset" x1={f(x(t1))} x2={f(x(t1))} y1={PAD.top - 4} y2={f(y(0))} />}
      <line className="nowl" x1={f(x(now))} x2={f(x(now))} y1={PAD.top} y2={f(y(0))} />
      <text x={PAD.left} y={CHART_H - 3}>{weekday(t0, zh)}</text>
      <text className="nowt" x={f(x(now))} y={CHART_H - 3} textAnchor="middle">{zh ? "現在" : "Now"}</text>
      {hasReset ? <text x={width - PAD.right} y={CHART_H - 3} textAnchor="end">{zh ? `${weekday(t1, zh)} ${clock(t1)} 重置` : `Resets ${weekday(t1, zh)} ${clock(t1)}`}</text>
        : <text x={width - PAD.right} y={CHART_H - 3} textAnchor="end">{zh ? "沒有重置時間" : "No reset time"}</text>}
      {stepped.length >= 2 && <><path className="area" d={`${line} L${f(x(stepped.at(-1)!.at))},${f(y(0))} L${f(x(stepped[0]!.at))},${f(y(0))} Z`} />
        <path className="ln" d={line} /></>}
      {second && <path className="proj2" d={`M${f(x(second.from.at))},${f(y(second.from.used))} L${f(x(second.to.at))},${f(y(second.to.used))}`} />}
      {projection && last && end && <path className={"proj" + (projection.warn ? " warn" : "")} d={`M${f(x(last.at))},${f(y(last.used))} L${f(end.x)},${f(end.y)}`} />}
      {(shown.length <= 6 ? shown : shown.slice(-1)).map(point => <circle key={point.at} className="dot" cx={f(x(point.at))} cy={f(y(point.used))} r={shown.length <= 6 ? 2.6 : 2.8} />)}
      {projection && end && <>
        <rect className="lblbg" x={f(labelX - 2)} y={f(labelY - 10)} width={f(labelWidth)} height="13" rx="3" />
        <text className={"lbl" + (projection.warn ? " warn" : "")} x={f(labelX + 2)} y={f(labelY)}>{endLabel}</text>
        <circle className={"end-halo" + (projection.warn ? " warn" : "")} cx={f(end.x)} cy={f(end.y)} r="6.5" />
        <circle className={"end" + (projection.warn ? " warn" : "")} cx={f(end.x)} cy={f(end.y)} r="3.4" />
      </>}
      {current && <g className="cursor-g">
        <line className="cur" x1={f(x(current.at))} x2={f(x(current.at))} y1={PAD.top - 2} y2={f(y(0))} />
        <circle className="curdot" cx={f(x(current.at))} cy={f(y(current.used))} r="3.6" />
      </g>}
    </svg>}
  </div>;
}

/** Another window of the engine as a thin bar: used (solid) and where its pace takes it by the reset (hatched). */
function QuotaBar({ window, label, now, zh, onPick, showTip }: {
  window: QuotaWindow; label: string; now: number; zh: boolean; onPick?: () => void; showTip: ShowTip;
}) {
  const verdict = verdictOf(window, now, zh);
  const last = window.points.at(-1);
  const used = window.used ?? 0;
  const warn = window.burn.kind === "rate" && window.burn.beforeReset && window.burn.outAt !== null;
  const to = window.burn.kind !== "rate" || !last ? used : warn ? 1 : window.resetsAt === null ? used : projectedUse(last, window.burn.perMs, window.resetsAt);
  const reset = window.resetsAt === null ? (zh ? "無重置時間" : "no reset") : window.weekly ? (zh ? `${weekday(window.resetsAt, zh)} 重置` : `resets ${weekday(window.resetsAt, zh)}`)
    : zh ? `${span(window.resetsAt - now, zh)} 後重置` : `resets in ${span(window.resetsAt - now, zh)}`;
  const outAt = window.burn.kind === "rate" ? window.burn.outAt : null;
  const out = outAt === null ? "" : startOfDay(outAt) === startOfDay(now) ? clock(outAt) : when(outAt, now, zh);
  const value = window.used === null ? <span className="v faint">{window.missing ?? verdict.text}</span>
    : warn ? <span className="v warn"><b>{pct(used)}%</b> · {zh ? `約 ${out} 用完` : `out ~${out}`}</span>
    : <span className="v"><b>{pct(used)}%</b> · {reset}</span>;
  const body = <>
    <span className="k" title={label}>{label}</span>
    <span className="bt"><i className="u" style={{ width: `${used * 100}%` }} />
      <i className={"p" + (warn ? " warn" : "")} style={{ left: `${used * 100}%`, width: `${Math.max(0, to - used) * 100}%` }} /></span>
    {value}
  </>;
  const tip = (event: { clientX: number; clientY: number }) => showTip(event, windowTip(window, label, now, zh, !!onPick));
  const common = { "data-window": window.key, onPointerMove: tip, onPointerLeave: () => showTip(null) };
  return onPick
    ? <button type="button" className="qc-bar pickable" {...common} onClick={() => { showTip(null); onPick(); }}
      onFocus={event => { const box = event.currentTarget.getBoundingClientRect(); tip({ clientX: box.left + 40, clientY: box.top + 10 }); }}
      onBlur={() => showTip(null)}>{body}</button>
    : <div className="qc-bar" {...common}>{body}</div>;
}

/** Antigravity's group picker: the current group and ▾, every group with its main window's use in the menu. */
function GroupPicker({ groups, picked, pick, zh }: { groups: { group: string; used: number | null }[]; picked: string; pick: (group: string) => void; zh: boolean }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => { if (event.target instanceof Node && !box.current?.contains(event.target)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); } };
    document.addEventListener("click", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("click", outside); document.removeEventListener("keydown", escape); };
  }, [open]);
  const title = zh ? "切換大圖顯示的額度組" : "Pick the group the chart shows";
  return <span ref={box} className="qc-pickwrap">
    <button type="button" className="qc-pick" aria-haspopup="menu" aria-expanded={open} title={title} aria-label={`${title}: ${picked}`} onClick={() => setOpen(!open)}>
      <span className="qc-pickname">{picked}</span><Icon name="chevronDown" size={10} /></button>
    {open && <div className="wk-menu qc-menu" role="menu" aria-label={title}>
      {groups.map(({ group, used }) => <button key={group} type="button" role="menuitemradio" aria-checked={group === picked} className="wk-row"
        onClick={() => { setOpen(false); pick(group); }}>
        <span className="ck">{group === picked && <Icon name="check" size={12} />}</span><span className="gn">{group}</span>
        <span className="wk-tm">{used === null ? "–" : pct(used) + "%"}</span></button>)}
    </div>}
  </span>;
}

const groupMain = (windows: QuotaWindow[], group: string | null) =>
  windows.find(window => window.group === group && window.weekly) ?? windows.find(window => window.group === group) ?? windows[0]!;

function QuotaCard({ engine, windows, now, zh, running, previous, retries, retryText, showTip }: {
  engine: Engine; windows: QuotaWindow[]; now: number; zh: boolean; running: number; previous: string; retries: number; retryText: string; showTip: ShowTip;
}) {
  const [pickedGroup, setPickedGroup] = useState<string | null>(null);
  const groups = [...new Set(windows.flatMap(window => window.group === null ? [] : [window.group]))];
  const group = engine !== "agy" ? null : pickedGroup !== null && groups.includes(pickedGroup) ? pickedGroup
    : soonestGroup(windows.flatMap(window => window.group === null ? [] : [{ group: window.group, used: window.used, burn: window.burn }]));
  const main = engine === "agy" ? groupMain(windows, group) : windows.find(window => window.weekly) ?? windows[0]!;
  const verdict = verdictOf(main, now, zh);
  const used = main.used;
  const shortGroup = (name: string) => name.replace(/\s*[(（].*[)）]\s*$/, "") || name;
  const barLabel = (window: QuotaWindow) => engine === "agy" && window.group ? `${shortGroup(window.group)} ${window.label}` : window.label;
  const others = windows.filter(window => window !== main);
  const windowName = engine === "agy" ? main.label : main.missing && main.used === null && main.resetsAt === null ? ""
    : main.weekly ? (zh ? "每週額度" : "Weekly") : zh ? "5 小時額度" : "5-hour";
  return <article className="qcard" data-engine={engine}>
    <div className="qc-h"><EngineMark engine={engine} size={14} /><span className="qc-name">{engineNames[engine]}</span>
      {engine === "agy" && group !== null && groups.length > 0 && <GroupPicker groups={groups.map(name => ({ group: name, used: groupMain(windows, name).used }))}
        picked={group} pick={setPickedGroup} zh={zh} />}
      {engine === "codex" && retries > 0 && <span className="dispatch-429" title={`Codex 429 · ${retryText}`} aria-label={`Codex 429 · ${retryText}`}><Icon name="clock" size={10} />429</span>}
      <span className="qrun" title={zh ? `執行中的 ${engineNames[engine]} worker` : `Running ${engineNames[engine]} workers`}>
        <span className="wk-s running" aria-hidden="true" />{previous}{running}</span></div>
    <div className="qc-big" data-tone={highUse(used) ? "warn" : verdict.tone}><b>{used === null ? "–" : pct(used)}<small>%</small></b><span className="k">{zh ? "已用" : "used"}</span>
      <span className="wname">{windowName}</span></div>
    <div className="qc-sub">{used === null ? "" : <>{zh ? "剩 " : ""}<strong>{100 - pct(used)}%</strong>{zh ? "" : " left"} · </>}
      {main.missing && used === null ? "" : resetText(main, now, zh)}</div>
    <div className="qc-verdict" data-tone={verdict.tone}><Icon name={verdictIcon(verdict.tone)} size={13} className="vi" /><span className="vt" title={verdict.text}>{verdict.text}</span>
      {used !== null && !main.missing && <span className="qc-basis" title={basisTitle(main, zh)}>{basisText(main, zh)}</span>}</div>
    <QuotaChart window={main} now={now} zh={zh} name={engineNames[engine]} showTip={showTip} />
    {others.length > 0 && <div className="qc-bars">{others.map(window => {
      const pickable = engine === "agy" && window.group !== null && window.group !== group && groupMain(windows, window.group) === window;
      return <QuotaBar key={window.key} window={window} label={barLabel(window)} now={now} zh={zh} showTip={showTip}
        onPick={pickable ? () => setPickedGroup(window.group) : undefined} />;
    })}</div>}
  </article>;
}

type Props = {
  client: Client;
  /** The bots this tab speaks for (the project, or every bot on the main bot's tab). */
  scope: BotView[];
  main: boolean;
  stale: boolean;
  /** Running workers by engine, in scope. */
  running: Record<Engine, number>;
  limit?: number;
  zh: boolean;
};

export function DispatchSummary({ client, scope, main, stale, running, limit, zh }: Props) {
  const { sample, quota } = useReadings(client);
  const [tip, setTip] = useState<TipState>(null);
  const cards = useRef<HTMLDivElement>(null);
  const now = sample?.sampledAt ?? Date.now();
  const missing = zh ? "未回報" : "Unreported";
  const pressure = sample?.pressure;
  const pressureText = pressure ? (zh ? { normal: "正常", warning: "警告", critical: "嚴重" }[pressure] : pressure) : missing;
  const previous = stale ? (zh ? "上次：" : "Last: ") : "";
  const counts = processCounts(scope);
  const history = sample?.history ?? [];
  const retries = scope.filter(bot => bot.codexRetry?.reason === "rateLimited");
  const retryText = retries.map(bot => `${bot.name}${bot.codexRetry?.retryAt ? (zh ? " 重試 " : " retries ") + clock(bot.codexRetry.retryAt) : ""}`).join(" · ");
  const showTip = (at: { clientX: number; clientY: number } | null, body?: ReactNode) => {
    const place = at && tipPlace(cards.current, at.clientX, at.clientY);
    setTip(place ? { ...place, body } : null);
  };
  return <div className="dispatch-top">
    <section className="dispatch-mac" aria-label={zh ? "這台 Mac" : "This Mac"}>
      <h3>{zh ? "這台 Mac" : "This Mac"} <span className="dispatch-n">{zh ? "近 1 小時" : "last hour"}</span>
        <span className="dispatch-aside" title={zh ? "Bot 執行中 / 閒置" : "Active / idle bots"}><Icon name="people" size={12} />
          {previous}{main ? "" : zh ? "本專案 " : "Project "}{zh ? `Bot 執行中 ${counts.active} · 閒置 ${counts.idle}` : `bots active ${counts.active} · idle ${counts.idle}`}</span></h3>
      <div className="dispatch-panel">
        <div className="dispatch-stat"><span className="k">CPU</span><CpuLine points={history} now={now} />
          <span className="v num">{sample?.cpu == null ? missing : sample.cpu + "%"}</span></div>
        <div className="dispatch-stat"><span className="k">{zh ? "記憶體壓力" : "Memory"}</span><PressureBand points={history} now={now} zh={zh} />
          <span className="v num" data-pressure={pressure ?? undefined}><i className="dispatch-dot" />{pressureText}</span></div>
        <div className="dispatch-stat sub"><span className="k">Swap</span>
          <span className="v">{sample?.swapUsed == null ? missing : `${(sample.swapUsed / 2 ** 30).toFixed(1)} / ${bytes(sample.swapTotal, missing)}`}</span>
          <span className="sp" /><span className="k2">{zh ? "可用" : "Free"}</span>
          <span className="v"><small>{zh ? "內建" : "Internal"}</small> {bytes(sample?.internal, missing)} · <small>My-SSD</small> {bytes(sample?.external, missing)}</span></div>
      </div>
    </section>
    <section className="dispatch-quota" aria-label={zh ? "帳戶額度" : "Account quota"}>
      <h3>{zh ? "帳戶額度" : "Account quota"} <span className="dispatch-n">{zh ? "虛線：照近 1 小時速度推算到重置" : "Dashed: the last hour's pace up to the reset"}</span>
        <span className="dispatch-aside" title={zh ? "Claude worker 每個 bot 同時執行的上限" : "Claude workers at once, per bot"}>
          <EngineMark engine="claude" size={11} />{zh ? "每 bot 上限" : "Limit per bot"} {limit ?? missing}</span></h3>
      <div ref={cards} className="qcards">
        {ENGINES.map(engine => <QuotaCard key={engine} engine={engine} windows={quotaWindows(engine, quota, now, zh)} now={now} zh={zh}
          running={running[engine]} previous={previous} retries={engine === "codex" ? retries.length : 0} retryText={retryText} showTip={showTip} />)}
        <FloatTip tip={tip} />
      </div>
    </section>
  </div>;
}
