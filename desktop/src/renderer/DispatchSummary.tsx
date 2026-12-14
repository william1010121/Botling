import { useEffect, useState } from "react";
import { UsageView, type BotView } from "../contract";
import type { DispatchResources } from "../dispatch-resources";
import type { Client } from "./client";
import { processCounts, type DispatchTask } from "./dispatch-model";
import { EngineMark, engineNames } from "./engine-mark";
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

type Props = {
  client: Client;
  bots: BotView[];
  project?: BotView;
  tasks: DispatchTask[];
  limit?: number;
  zh: boolean;
};

export function DispatchSummary({ client, bots, project, tasks, limit, zh }: Props) {
  const { sample, quota } = useReadings(client);
  const missing = zh ? "未回報" : "Unreported";
  const gb = (bytes?: number | null) => bytes == null ? missing : (bytes / 2 ** 30).toFixed(1) + " GiB";
  const pressure = sample?.pressure;
  const pressureText = pressure && (zh ? { normal: "正常", warning: "警告", critical: "嚴重" }[pressure] : pressure);
  const scope = project ? bots.filter(bot => bot.id === project.id || bot.parent === project.id) : bots;
  const counts = processCounts(scope);
  const machine = processCounts(bots);
  const rows = tasks.filter(t => (!project || project.id === t.project.id) && t.row.status === "running");
  const unknown = rows.filter(t => !t.row.workerEngine).length;
  const waiting = rows.filter(t => t.status === "waiting").length;
  const retries = scope.filter(bot => bot.codexRetry?.reason === "rateLimited");
  const engines = (["claude", "codex", "agy"] as const).map(engine => {
    const windows: string[] = [];
    const seen: number[] = [];
    if (engine === "agy") {
      const agy = quota?.antigravity;
      if (agy?.status === "available") for (const bucket of agy.buckets) {
        if (bucket.remainingFraction != null && (!bucket.resetsAt || bucket.resetsAt > Date.now())) {
          seen.push(agy.seen);
          windows.push(bucket.label + " " + (zh ? "剩餘 " : "left ") + Math.round(bucket.remainingFraction * 100) + "%");
        }
      }
    } else if (quota && (!quota.quotaStatus || quota.quotaStatus[engine] === "available")) {
      const limits = quota[engine];
      for (const [label, value] of [["5h", limits.fiveHour], ["7d", limits.week]] as const) {
        if (value && (!value.resetsAt || value.resetsAt > Date.now())) {
          seen.push(value.seen);
          windows.push(label + " " + Math.round(value.used * 100) + "%");
        }
      }
    }
    const count = rows.filter(t => t.row.workerEngine === engine).length;
    const updated = seen.length ? new Date(Math.min(...seen)).toLocaleString() : missing;
    return <span key={engine} title={[engineNames[engine], ...windows, updated].join(" · ")}>
      <EngineMark engine={engine} /> {count} · {windows.join(" · ") || missing}
    </span>;
  });
  return <div className="dispatch-summary">
    <section>
      <strong>{zh ? "全機" : "This Mac"}</strong>
      <small>{sample && clock(sample.sampledAt)}</small>
      <div><span>{zh ? "Bot 執行中 / 閒置" : "Active / idle bots"} <b>{machine.active} / {machine.idle}</b></span></div>
      <div><span>CPU <b>{sample?.cpu == null ? missing : sample.cpu + "%"}</b></span>
        <span>{zh ? "記憶體壓力" : "Memory pressure"} <b data-pressure={pressure}>{pressureText || missing}</b></span>
        <span>Swap <b>{gb(sample?.swapUsed)}{sample?.swapTotal != null && " / " + gb(sample.swapTotal)}</b></span></div>
      <div><span>{zh ? "內建可用" : "Internal free"} <b>{gb(sample?.internal)}</b></span>
        <span>My-SSD {zh ? "可用" : "free"} <b>{gb(sample?.external)}</b></span></div>
    </section>
    <section>
      <strong>{project?.name ?? (zh ? "全部專案" : "All projects")}</strong>
      <div><span>{zh ? "Bot 執行中 / 閒置" : "Active / idle bots"} <b>{counts.active} / {counts.idle}</b></span>
        <span>{zh ? "Worker 執行中 / 等待" : "Running / waiting workers"} <b>{rows.length - waiting} / {waiting}</b></span></div>
      <div><span title="Claude"><EngineMark engine="claude" size={12} /> {zh ? "每 Bot 上限" : "Limit per bot"} <b>{limit ?? missing}</b></span>
        <span>{zh ? "其他引擎上限" : "Other engine limits"} <b>{missing}</b></span>
        {retries.map(bot => <span key={bot.id} className="dispatch-warn">{bot.name} · Codex 429
          {bot.codexRetry?.retryAt ? " → " + clock(bot.codexRetry.retryAt) : ""}</span>)}</div>
    </section>
    <div className="dispatch-quotas"><small>{zh ? "進行中 · 帳戶用量" : "Active workers · account usage"}</small>{engines}
      {unknown > 0 && <span>{zh ? "引擎未回報" : "Unknown engine"} {unknown}</span>}</div>
  </div>;
}
