import { useEffect, useRef, useState, type ReactNode } from "react";
import { tIn, type Key, type Lang } from "../../../Web/src/i18n";
import type { SubagentView } from "../contract";
import type { WaitRow } from "../contract/waits";
import type { Client } from "./client";
import { Icon } from "./icons";
import { Dialog } from "./ui/Dialog";
import { FRAME_ESCAPE } from "./TicketReport";

/** How often the worker's progress is asked for while it is at work (the right pane's own beat). */
const PROGRESS_MS = 5000;
const STATES: Record<string, Key> = { running: "status.running", waiting: "status.waiting", completed: "status.done", failed: "status.failed", stopped: "status.stopped" };

/**
 * A worker over the chat, to read, in the ticket report's window: its name, state and progress, and its view as `draw`
 * shows it. It reads for itself and follows the worker's events: the chat behind and what the app shows stay as they are.
 */
export function WorkerWindow({ client, botId, id, name, lang, resyncs, draw, onClose, onFull, onPressOutside }: {
  client: Client; botId: string; id: string; name: string; lang: Lang | null;
  /** The app's snapshot count: events may have been missed before a new one, so the worker is read again. */
  resyncs: number;
  draw: (worker: SubagentView) => ReactNode;
  onClose: () => void; onFull: () => void;
  /** A press on the dimmed app around the window, at that point of this page. */
  onPressOutside: (x: number, y: number) => void;
}) {
  const [read, setRead] = useState<SubagentView | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [row, setRow] = useState<WaitRow | null>(null);
  const worker = read?.id === id ? read : null;
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => client.onEvent(({ event }) => {
    if (event.type === "subagent.updated" && event.botId === botId && event.subagent.id === id) setRead(event.subagent);
  }), [client, botId, id]);
  useEffect(() => {
    let live = true;
    setFailed(null);
    client.request({ type: "subagent.view", botId, subagentId: id }).then(
      ({ subagent }) => { if (live) setRead(subagent); },
      () => { if (live) setFailed(id); });
    return () => { live = false; };
  }, [client, botId, id, resyncs]);
  // Progress is the right pane's row of this worker: only there while it is at work or waited on.
  const going = !!worker && (worker.status === "running" || !!worker.wait);
  useEffect(() => {
    setRow(null);
    if (!going) return;
    let live = true;
    const ask = () => void client.request({ type: "waits.view", botId }).then(
      ({ waits }) => { if (live) setRow(waits.find(each => each.id === id) ?? null); }, () => {});
    ask();
    const timer = setInterval(ask, PROGRESS_MS);
    return () => { live = false; clearInterval(timer); };
  }, [client, botId, id, going]);
  useEffect(() => {
    const escape = () => close.current();
    window.addEventListener(FRAME_ESCAPE, escape);
    return () => window.removeEventListener(FRAME_ESCAPE, escape);
  }, []);

  const say = (key: Key, values?: Parameters<typeof tIn>[2]) => tIn(lang ?? "en", key, values);
  const title = worker?.title ?? name;
  const progress = row?.progress;
  const amount = progress && (progress.current !== undefined && progress.total !== undefined ? `${progress.current} / ${progress.total}` : `${progress.percent}%`);
  const action = (icon: Parameters<typeof Icon>[0]["name"], label: string, press: () => void) =>
    <button type="button" title={label} aria-label={label} onClick={press}><Icon name={icon} size={15} /></button>;
  return <Dialog open onOpenChange={onClose} closeOnBackdrop={false} className="ticket-report worker-window" label={title}>
    <div className="worker-window-backdrop" onClick={event => { if (event.target === event.currentTarget) onPressOutside(event.clientX, event.clientY); }}>
      <div className="ticket-report-panel">
        <header>
          <strong title={title}>{title}</strong>
          <span className="ticket-report-actions">
            {action("expand", say("workerWindow.full"), onFull)}
            {action("xmark", say("ticketReport.close"), onClose)}
          </span>
        </header>
        {worker && <div className="worker-window-status">
          <span className={`worker-window-state ${worker.status}`}>{STATES[worker.status] ? say(STATES[worker.status]!) : worker.status}</span>
          {worker.wait && worker.status !== "running" && <span className="worker-window-wait" title={worker.wait.label}>{say("subagent.parked", { label: worker.wait.label })}</span>}
          {row?.label && <span className="worker-window-label" title={row.command ?? row.label}>{row.label}</span>}
          {row?.unreadable ? <span className="worker-window-count">{say("waits.progressUnreadable")}</span> : progress && <>
            <span className="worker-window-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(progress.percent)}>
              <i style={{ width: `${Math.min(100, Math.max(0, progress.percent))}%` }} /></span>
            <span className="worker-window-count">{amount}</span>
          </>}
        </div>}
        <div className="worker-window-body">
          {worker ? draw(worker)
            : <div className="ticket-report-text" role="status">{say(failed === id ? "workerWindow.unreadable" : "workerWindow.loading")}</div>}
        </div>
      </div>
    </div>
  </Dialog>;
}
