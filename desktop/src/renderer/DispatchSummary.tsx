// The Resource dispatch tab's upper half (design B2): "This Mac" with the last hour of CPU and memory pressure (chart 5),
// and the account quotas, each window's ring with its burn line and where it is headed (chart 6).
import { useEffect, useState } from "react";
import { UsageView, type BotView } from "../contract";
import type { DispatchResources, ResourcePoint } from "../dispatch-resources";
import type { Client } from "./client";
import { burnOf, ENGINES, processCounts, type BurnPoint, type Engine } from "./dispatch-model";
import { EngineMark, engineNames } from "./engine-mark";
import { Icon } from "./icons";
import { clock } from "./worker-panel";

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

function Ring({ used }: { used: number | null }) {
  return <span className="quick-usage-ring dispatch-ring" aria-hidden="true">
    <svg viewBox="0 0 41 41" fill="none">
      <circle cx="20.5" cy="20.5" r="17" stroke="var(--chip)" style={{ strokeWidth: "6" }} />
      {used !== null && <circle cx="20.5" cy="20.5" r="17" pathLength="1" stroke={used >= 0.8 ? "var(--orange)" : "var(--blue)"}
        style={{ strokeWidth: "6", strokeLinecap: "round", strokeDasharray: `${Math.max(used, 0.001)} 1` }} />}
    </svg>
    <span>{used === null ? "–" : Math.round(used * 100)}</span>
  </span>;
}

const HISTORY_W = 84;
/** The window's used share over the last hour (solid), and where the last hour's rate takes it by the reset (dashed). */
function BurnLine({ points, now, resetsAt, burn }: { points: BurnPoint[]; now: number; resetsAt: number | null; burn: ReturnType<typeof burnOf> }) {
  const recent = points.filter(point => point.at <= now && now - point.at <= HOUR);
  const x = (at: number) => (at - (now - HOUR)) / HOUR * HISTORY_W;
  const y = (used: number) => 22 - Math.min(Math.max(used, 0), 1) * 20;
  const last = recent.at(-1);
  let projection: { d: string; warn: boolean; hit: [number, number] | null } | null = null;
  if (last && burn.kind === "rate") {
    const until = resetsAt ?? burn.outAt;
    if (until && until > now) {
      const end = burn.outAt && burn.beforeReset ? burn.outAt : until;
      const ex = HISTORY_W + (end - now) / (until - now) * (120 - HISTORY_W);
      const ey = y(last.used + burn.perMs * (end - last.at));
      projection = { d: `M${x(last.at).toFixed(1)},${y(last.used).toFixed(1)} L${ex.toFixed(1)},${ey.toFixed(1)}`, warn: burn.beforeReset,
        hit: burn.beforeReset ? [ex, ey] : null };
    }
  }
  return <svg className="dispatch-burn" viewBox="0 0 120 24" preserveAspectRatio="none" aria-hidden="true">
    <line className="full" x1="0" x2="120" y1="2" y2="2" />
    {resetsAt !== null && <line className="reset" x1="120" x2="120" y1="0" y2="24" />}
    {recent.length >= 2 && <path className="ln" d={recent.map((point, i) => `${i ? "L" : "M"}${x(point.at).toFixed(1)},${y(point.used).toFixed(1)}`).join(" ")} />}
    {projection && <path className={"proj" + (projection.warn ? " warn" : "")} d={projection.d} />}
    {last && <circle className="cur" cx={x(last.at)} cy={y(last.used)} r="2" />}
    {projection?.hit && <circle className="hit" cx={projection.hit[0]} cy={projection.hit[1]} r="2.2" />}
  </svg>;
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

interface QuotaLine { key: string; label: string; used: number | null; resetsAt: number | null; weekly: boolean; remaining?: boolean; missing?: string }

function QuotaLineRow({ line, history, now, zh }: { line: QuotaLine; history: UsageView["quotaHistory"]; now: number; zh: boolean }) {
  const series = history?.find(entry => entry.key === line.key && (entry.resetsAt === null || entry.resetsAt > now));
  const points = series?.points ?? [];
  const burn = line.used === null ? { kind: "few" as const } : burnOf(points, now, line.resetsAt);
  const reset = line.resetsAt === null ? "" : line.weekly ? (zh ? `${weekday(line.resetsAt, zh)}重置` : `resets ${weekday(line.resetsAt, zh)}`)
    : zh ? `${span(line.resetsAt - now, zh)} 後重置` : `resets in ${span(line.resetsAt - now, zh)}`;
  const left = line.remaining && line.used !== null ? (zh ? `剩 ${Math.round((1 - line.used) * 100)}% · ` : `${Math.round((1 - line.used) * 100)}% left · `) : "";
  let text: string, tone: "" | "warn" | "faint" = "";
  if (line.missing) { text = line.missing; tone = "faint"; }
  else if (burn.kind === "few") { text = left + (zh ? "讀數太少，還不能推算" : "Too few readings to project"); tone = "faint"; }
  else if (burn.beforeReset && burn.outAt) {
    text = zh ? `約 ${span(burn.outAt - now, zh, true)}後用完${line.resetsAt === null ? "" : `，早於${line.weekly ? weekday(line.resetsAt, zh) : ""}重置`}`
      : `Runs out in ~${span(burn.outAt - now, zh)}${line.resetsAt === null ? "" : ", before the reset"}`;
    tone = "warn";
  } else text = left + [zh ? "重置前用不完" : "Lasts until the reset", reset].filter(Boolean).join(" · ");
  return <div className="dispatch-qline" data-window={line.key}>
    <Ring used={line.used} />
    <span className="ql" title={line.label}>{line.label}</span>
    {line.used === null ? <span className="dispatch-burn" /> : <BurnLine points={points} now={now} resetsAt={line.resetsAt} burn={burn} />}
    <span className={"qt" + (tone ? " " + tone : "")} title={text}>{text}</span>
  </div>;
}

function quotaLines(engine: Engine, quota: UsageView | null, now: number, zh: boolean): QuotaLine[] {
  const missing = zh ? "未回報" : "Unreported";
  if (engine === "agy") {
    const agy = quota?.antigravity;
    const known = agy?.status === "available" ? agy.buckets : agy?.lastKnown?.buckets ?? [];
    const lines = known.filter(bucket => !bucket.disabled && bucket.remainingFraction !== undefined).slice(0, 2).map((bucket): QuotaLine => ({
      key: `agy.${bucket.group}.${bucket.label}`.slice(0, 120), label: known.length > 1 ? `${bucket.group} ${bucket.label}` : bucket.group || bucket.label,
      used: bucket.resetsAt !== undefined && bucket.resetsAt <= now ? null : 1 - bucket.remainingFraction!, resetsAt: bucket.resetsAt ?? null,
      weekly: /week/i.test(bucket.label), remaining: true }));
    return lines.length ? lines : [{ key: "agy", label: "Antigravity", used: null, resetsAt: null, weekly: false, missing }];
  }
  const status = quota?.quotaStatus?.[engine];
  const limits = quota?.[engine];
  const windows = ([["fiveHour", zh ? "5 小時" : "5 hours"], ["week", zh ? "本週" : "Week"]] as const).flatMap(([name, label]): QuotaLine[] => {
    const value = limits?.[name];
    if (!value) return [];
    const reset = value.resetsAt !== null && value.resetsAt <= now;
    return [{ key: `${engine}.${name}`, label, used: reset ? null : value.used, resetsAt: value.resetsAt, weekly: name === "week",
      ...(reset ? { missing: zh ? "已重置，等下一次讀數" : "Reset; waiting for a reading" } : {}) }];
  });
  if (windows.length && (!status || status === "available")) return windows;
  return [{ key: engine, label: zh ? "5 小時" : "5 hours", used: null, resetsAt: null, weekly: false, missing: status && status !== "missing" ? `${missing} (${status})` : missing }];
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
  const now = sample?.sampledAt ?? Date.now();
  const missing = zh ? "未回報" : "Unreported";
  const pressure = sample?.pressure;
  const pressureText = pressure ? (zh ? { normal: "正常", warning: "警告", critical: "嚴重" }[pressure] : pressure) : missing;
  const previous = stale ? (zh ? "上次：" : "Last: ") : "";
  const counts = processCounts(scope);
  const history = sample?.history ?? [];
  const retries = scope.filter(bot => bot.codexRetry?.reason === "rateLimited");
  const retryText = retries.map(bot => `${bot.name}${bot.codexRetry?.retryAt ? (zh ? " 重試 " : " retries ") + clock(bot.codexRetry.retryAt) : ""}`).join(" · ");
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
      <h3>{zh ? "帳戶額度" : "Account quota"} <span className="dispatch-n">{zh ? "照近 1 小時速度推算" : "projected from the last hour"}</span>
        <span className="dispatch-aside" title={zh ? "Claude worker 每個 bot 同時執行的上限" : "Claude workers at once, per bot"}>
          <EngineMark engine="claude" size={11} />{zh ? "每 bot 上限" : "Limit per bot"} {limit ?? missing}</span></h3>
      <div className="dispatch-panel">
        {ENGINES.map(engine => <div key={engine} className="dispatch-qeng" data-engine={engine}>
          <span className="qname"><EngineMark engine={engine} size={13} />{engineNames[engine]}
            {engine === "codex" && retries.length > 0 && <span className="dispatch-429" title={`Codex 429 · ${retryText}`}
              aria-label={`Codex 429 · ${retryText}`}><Icon name="clock" size={10} />429</span>}</span>
          <span className="qrun" title={zh ? "執行中的 worker" : "Running workers"}><span className="wk-s running" aria-hidden="true" />{previous}{running[engine]}</span>
          <div className="qlines">{quotaLines(engine, quota, now, zh).map(line =>
            <QuotaLineRow key={line.key} line={line} history={quota?.quotaHistory} now={now} zh={zh} />)}</div>
        </div>)}
      </div>
    </section>
  </div>;
}
