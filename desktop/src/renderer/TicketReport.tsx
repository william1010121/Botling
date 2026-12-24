import { useEffect, useRef, useState, type ReactNode } from "react";
import { tIn, type Lang } from "../../../Web/src/i18n";
import { Icon } from "./icons";
import { Dialog } from "./ui/Dialog";
import { repeatsOpening, type StepMessages, type TicketStep } from "./ticket-report";

/** Sent by the main process when Escape is pressed inside a report's own frame, where this page hears no keys. */
export const FRAME_ESCAPE = "botling:frame-escape";
/** Sent by the main process once a report is drawn: `{ page, height }`, how tall its content is (its frame runs no script). */
export const REPORT_HEIGHT = "botling:report-height";
/** How long after the page loaded its height is waited for before the window takes its full height. */
const MEASURE_WAIT = 600;

/**
 * One step of a ticket as a small report floating in the middle of the window, over the chat and the right column.
 * The report page is the same one the full-size viewer shows, in the same sandbox. `load` answers the page's URL, or null
 * when the app opened the report elsewhere. A step without a report shows its conclusion and its replies themselves (`read`
 * finds them, `draw` shows them as the chat does); a step with one can switch to them.
 */
export function TicketReport({ ticket, steps, step, lang, mac, load, read, draw, onStep, onClose, onBring, onFull, onReveal }: {
  ticket: string; steps: readonly TicketStep[]; step: string; lang: Lang | null; mac: boolean;
  load: (report: string) => Promise<string | null>;
  onStep: (step: string) => void; onClose: () => void; onBring: (step: TicketStep) => void;
  onFull: (url: string) => void; onReveal: (report: string) => void;
  read: (replies: readonly string[]) => Promise<StepMessages>;
  draw: (messages: StepMessages["messages"], onHeight: (height: number) => void, onStep: (step: string) => void) => ReactNode;
}) {
  const index = steps.findIndex(candidate => candidate.id === step);
  const shown = steps[index];
  const [switched, setSwitched] = useState<string | null>(null);
  const talk = !!shown && (!shown.report || switched === step);
  const report = talk ? null : shown?.report ?? null;
  const [said, setSaid] = useState<(StepMessages & { step: string }) | null>(null);
  const [talkHeight, setTalkHeight] = useState<{ step: string; height: number } | null>(null);
  const reader = useRef(read);
  reader.current = read;
  const [page, setPage] = useState<{ report: string; url: string | null; failed?: string } | null>(null);
  // The height of the report on page `url` (null: none came, take the full height). Until then the body keeps `held`, the
  // height it had before the step, so the window changes height once per step.
  const [size, setSize] = useState<{ url: string; height: number | null } | null>(null);
  const [drawn, setDrawn] = useState<string | null>(null);
  const [held, setHeld] = useState<number | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const loader = useRef(load);
  loader.current = load;
  /** The page the window shows now: a height measured for any other is not taken. */
  const shownPage = useRef<string | null>(null);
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
  const replies = talk ? shown.replies.join(" ") : "";
  useEffect(() => {
    if (!replies) return;
    let live = true;
    void reader.current(replies.split(" ")).then(answer => { if (live) setSaid({ step, ...answer }); });
    return () => { live = false; };
  }, [step, replies]);
  useEffect(() => {
    const escape = () => close.current();
    window.addEventListener(FRAME_ESCAPE, escape);
    return () => window.removeEventListener(FRAME_ESCAPE, escape);
  }, []);
  useEffect(() => {
    const measured = (event: Event) => {
      const { page: url, height } = (event as CustomEvent<{ page: string; height: number }>).detail;
      if (height > 0 && url === shownPage.current) setSize({ url, height });
    };
    window.addEventListener(REPORT_HEIGHT, measured);
    return () => window.removeEventListener(REPORT_HEIGHT, measured);
  }, []);
  useEffect(() => {
    if (!drawn) return;
    const timer = setTimeout(() => setSize(now => now?.url === drawn ? now : { url: drawn, height: null }), MEASURE_WAIT);
    return () => clearTimeout(timer);
  }, [drawn]);
  if (!shown) return null;
  const say = (key: Parameters<typeof tIn>[1], values?: Parameters<typeof tIn>[2]) => tIn(lang ?? "en", key, values);
  const ready = report && page?.report === report ? page : null;
  shownPage.current = ready?.url ?? null;
  const sized = ready?.url && size?.url === ready.url ? size : null;
  const waiting = !!report && (!ready || (!!ready.url && !sized));
  const height = !report ? undefined : sized ? sized.height ?? "100vh" : waiting ? held ?? 96 : undefined;
  const hold = () => setHeld(body.current?.offsetHeight || null);
  const move = (to: string) => { hold(); setSwitched(null); onStep(to); };
  const answers = talk && said?.step === step ? said : null;
  const reply = answers?.messages.find(message => message.role === "bot");
  const lead = shown.conclusion && !(reply && repeatsOpening(shown.conclusion, reply.text)) ? shown.conclusion : null;
  const talkSized = talkHeight?.step === step ? talkHeight.height : null;
  const action = (name: Parameters<typeof Icon>[0]["name"], label: string, press: () => void, disabled = false) =>
    <button type="button" title={label} aria-label={label} disabled={disabled} onClick={press}><Icon name={name} size={15} /></button>;
  return <Dialog open onOpenChange={onClose} className="ticket-report" label={shown.title}>
    <div className="ticket-report-panel">
      <header>
        <span className="ticket-report-tag">{shown.id === ticket ? ticket : `${ticket} · ${shown.id}`}</span>
        <strong title={shown.title}>{shown.title}</strong>
        {steps.length > 1 && <span className="ticket-report-count">{index + 1}／{steps.length}</span>}
        <span className="ticket-report-actions">
          {action("chevronLeft", say("ticketReport.previous"), () => move(steps[index - 1]!.id), index === 0)}
          {action("chevronRight", say("ticketReport.next"), () => move(steps[index + 1]!.id), index === steps.length - 1)}
          {action("bubble", say("ticketReport.bring"), () => onBring(shown))}
          {shown.report && shown.replies.length > 0 && action(talk ? "doc" : "chats", say(talk ? "ticketReport.report" : "ticketReport.replies"),
            () => { hold(); setSwitched(talk ? null : step); })}
          {report && action("expand", say("ticketReport.full"), () => { if (ready?.url) onFull(ready.url); }, !ready?.url)}
          {shown.report && action("folder", say(mac ? "lightbox.showInFinder" : "report.showInFolder"), () => onReveal(shown.report!))}
          {action("xmark", say("ticketReport.close"), onClose)}
        </span>
      </header>
      <div ref={body} className={`ticket-report-body${waiting ? " waiting" : ""}`} style={{ height }}>
        {report
          ? <>
            {ready?.url && <iframe key={ready.url} src={ready.url} title={shown.title} sandbox="allow-scripts" onLoad={() => setDrawn(ready.url)} />}
            {waiting || !ready?.url ? <div className="ticket-report-text" role="status">{waiting ? say("ticketReport.loading")
              : ready?.failed ? say("tickets.failed", { error: ready.failed }) : say("ticketReport.outside")}</div> : null}
          </>
          : <>
            {(lead || !shown.replies.length || !answers || answers.missing > 0 || answers.failed) && <div className="ticket-report-text lead">
              {(lead || !shown.replies.length) && <p>{lead ?? say("tickets.noConclusion")}</p>}
              {!shown.replies.length && <p className="ticket-report-none">{say("ticketReport.noMessages")}</p>}
              {shown.replies.length > 0 && !answers && <p className="ticket-report-none" role="status">{say("ticketReport.loading")}</p>}
              {answers?.failed && <p className="ticket-report-none" role="status">{say("tickets.failed", { error: answers.failed })}</p>}
              {!!answers?.missing && <p className="ticket-report-none" role="status">{say("ticketReport.gone", { n: answers.missing })}</p>}
            </div>}
            {!!answers?.messages.length && <div key={step} className="ticket-report-replies" style={{ height: talkSized ?? 360 }}>
              {draw(answers.messages, height => setTalkHeight({ step, height }), to => { if (to !== step) move(to); })}
            </div>}
          </>}
      </div>
    </div>
  </Dialog>;
}
