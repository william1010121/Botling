// The small "what is wrong" box a reply's flag and a chart card's 「這張不好」 open (style: chat/02-composer-and-work.css .report).
import { t } from "./i18n";
import { isSendEnter } from "./ime";
import { acceptPictures, type Picture } from "./pictures";
import { escapeHTML } from "./util";

/** The one small box that is open now; opening another puts this one away first (so its `onClose` runs). */
let shutReportBox: (() => void) | null = null;

/** What a report box asks and does; `oneLine` makes it one row where Enter sends. */
export interface ReportBoxSpec {
  question: string;
  placeholder: string;
  pictures: boolean;
  send: (text: string, images: Picture[]) => void;
  onClose?: () => void;
  oneLine?: boolean;
}

/**
 * The small box beside a reply's (or a chart card's) button where you type a few words (and, if `pictures`, paste or drop pictures), then send.
 * `onClose` runs once when the box goes away (sent, a press outside it, or another box opening), so a caller can keep what it
 * hangs on (a card's hover tools) in place for as long as the box is open.
 */
export function openReportBox(anchor: HTMLElement, spec: ReportBoxSpec): void {
  shutReportBox?.();
  document.querySelector(".report")?.remove();
  const box = document.createElement("div");
  box.className = "report";
  box.innerHTML = `<div class="report-title">${escapeHTML(spec.question)}</div>
<textarea rows="${spec.oneLine ? 1 : 3}" placeholder="${escapeHTML(spec.placeholder)}"></textarea>
<div class="report-images" hidden></div>
<div class="report-actions"><span></span><button class="primary send">${escapeHTML(t("composer.send"))}</button></div>`;
  const textarea = box.querySelector("textarea")!;
  const images = spec.pictures ? acceptPictures(box, textarea, box.querySelector<HTMLElement>(".report-images")!, () => place()) : [];
  let shut = false;
  const close = () => {
    if (shut) return;
    shut = true;
    box.remove();
    document.removeEventListener("mousedown", away);
    if (shutReportBox === close) shutReportBox = null;
    spec.onClose?.();
  };
  const away = (event: MouseEvent) => { if (!box.contains(event.target as Node)) close(); };
  // Once only: a second Enter or click after the box went away sends nothing (L-007).
  const send = () => {
    if (shut) return;
    close();
    spec.send(textarea.value.trim(), images);
  };
  box.querySelector(".send")!.addEventListener("click", send);
  // One line (`oneLine`): Enter sends, as in the input box; the words may be empty.
  if (spec.oneLine) textarea.addEventListener("keydown", (event) => { if (isSendEnter(event)) { event.preventDefault(); send(); } });
  document.body.append(box);
  shutReportBox = close;
  const rect = anchor.getBoundingClientRect();
  const place = () => {
    box.style.top = `${Math.max(12, Math.min(rect.top - 8, window.innerHeight - box.offsetHeight - 12))}px`;
  };
  place();
  box.style.left = `${Math.max(12, Math.min(rect.left - 316, window.innerWidth - 316))}px`;
  textarea.focus();
  setTimeout(() => { if (!shut) document.addEventListener("mousedown", away); }, 0);
}
