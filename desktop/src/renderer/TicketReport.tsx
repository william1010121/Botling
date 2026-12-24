import { useEffect, useRef, useState } from "react";
import { tIn, type Lang } from "../../../Web/src/i18n";
import { Icon } from "./icons";
import { Dialog } from "./ui/Dialog";
import type { TicketStep } from "./ticket-report";

/** Sent by the main process when Escape is pressed inside a report's own frame, where this page hears no keys. */
export const FRAME_ESCAPE = "botling:frame-escape";

/**
 * One step of a ticket as a small report floating in the middle of the window, over the chat and the right column.
 * The report page is the same one the full-size viewer shows, in the same sandbox. `load` answers the page's URL, or null
 * when the app opened the report elsewhere; a step without a report shows its conclusion instead.
 */
export function TicketReport({ ticket, steps, step, lang, mac, load, onStep, onClose, onBring, onFull, onReveal, onJump }: {
  ticket: string; steps: readonly TicketStep[]; step: string; lang: Lang | null; mac: boolean;
  load: (report: string) => Promise<string | null>;
  onStep: (step: string) => void; onClose: () => void; onBring: (step: TicketStep) => void;
  onFull: (url: string) => void; onReveal: (report: string) => void; onJump: (message: string) => void;
}) {
  const index = steps.findIndex(candidate => candidate.id === step);
  const shown = steps[index];
  const report = shown?.report ?? null;
  const [page, setPage] = useState<{ report: string; url: string | null; failed?: string } | null>(null);
  const loader = useRef(load);
  loader.current = load;
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!report) return;
    let live = true;
    setPage(null);
    loader.current(report).then(
      url => { if (live) setPage({ report, url }); },
      (failure: unknown) => { if (live) setPage({ report, url: null, failed: failure instanceof Error ? failure.message : String(failure) }); });
    return () => { live = false; };
  }, [report]);
  useEffect(() => {
    const escape = () => close.current();
    window.addEventListener(FRAME_ESCAPE, escape);
    return () => window.removeEventListener(FRAME_ESCAPE, escape);
  }, []);
  if (!shown) return null;
  const say = (key: Parameters<typeof tIn>[1], values?: Parameters<typeof tIn>[2]) => tIn(lang ?? "en", key, values);
  const ready = report && page?.report === report ? page : null;
  const action = (name: Parameters<typeof Icon>[0]["name"], label: string, press: () => void, disabled = false) =>
    <button type="button" title={label} aria-label={label} disabled={disabled} onClick={press}><Icon name={name} size={15} /></button>;
  return <Dialog open onOpenChange={onClose} className="ticket-report" label={shown.title}>
    <div className="ticket-report-panel">
      <header>
        <span className="ticket-report-tag">{shown.id === ticket ? ticket : `${ticket} · ${shown.id}`}</span>
        <strong title={shown.title}>{shown.title}</strong>
        {steps.length > 1 && <span className="ticket-report-count">{index + 1}／{steps.length}</span>}
        <span className="ticket-report-actions">
          {action("chevronLeft", say("ticketReport.previous"), () => onStep(steps[index - 1]!.id), index === 0)}
          {action("chevronRight", say("ticketReport.next"), () => onStep(steps[index + 1]!.id), index === steps.length - 1)}
          {action("bubble", say("ticketReport.bring"), () => onBring(shown))}
          {report && action("expand", say("ticketReport.full"), () => { if (ready?.url) onFull(ready.url); }, !ready?.url)}
          {report && action("folder", say(mac ? "lightbox.showInFinder" : "report.showInFolder"), () => onReveal(report))}
          {action("xmark", say("ticketReport.close"), onClose)}
        </span>
      </header>
      {report
        ? ready?.url ? <iframe key={ready.url} src={ready.url} title={shown.title} sandbox="allow-scripts" />
          : <div className="ticket-report-text" role="status">{!ready ? say("ticketReport.loading")
            : ready.failed ? say("tickets.failed", { error: ready.failed }) : say("ticketReport.outside")}</div>
        : <div className="ticket-report-text">
          <p>{shown.conclusion ?? say("tickets.noConclusion")}</p>
          {shown.message
            ? <button type="button" onClick={() => onJump(shown.message!)}><Icon name="bubble" size={14} /> {say("tickets.jump")}</button>
            : <p className="ticket-report-none">{say("ticketReport.noMessages")}</p>}
        </div>}
    </div>
  </Dialog>;
}
