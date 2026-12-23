import { SECTION_ID } from "../../../plugin-sdk/tickets/model";

/**
 * The one script the report frame runs (watchReport's other half): it says the content's height (the root's box, or the
 * body's own height when the root is held at the frame's height) on load and on every change, and answers a jump: it
 * outlines the section (`markStyle`'s `[data-ticket-hit]`) and says where its top is. It listens to the panel only.
 */
export const FIT_SCRIPT = "(()=>{const root=document.documentElement,up=m=>parent.postMessage(m,\"*\");"
  + "const size=()=>{const b=document.body;up({type:\"botling.report-height\",height:Math.max(root.getBoundingClientRect().height,b?b.scrollHeight:0)})};"
  + "const watch=new ResizeObserver(size);watch.observe(root);"
  + "addEventListener(\"DOMContentLoaded\",()=>{if(document.body)watch.observe(document.body)});addEventListener(\"load\",size);"
  + "addEventListener(\"message\",e=>{if(e.source!==parent)return;const d=e.data;"
  + "if(!d||d.type!==\"botling.report-jump\"||typeof d.id!==\"string\")return;const t=document.getElementById(d.id);if(!t)return;"
  + "for(const h of document.querySelectorAll(\"[data-ticket-hit]\"))h.removeAttribute(\"data-ticket-hit\");"
  + "void t.offsetWidth;t.setAttribute(\"data-ticket-hit\",\"\");"
  + "up({type:\"botling.report-at\",id:d.id,top:t.getBoundingClientRect().top+scrollY})})})();";
/** `FIT_SCRIPT`'s hash (base64 SHA-256 of its text; a test computes it again). */
export const FIT_SCRIPT_HASH = "sha256-dlLZ4q9MVFtO7gPNNQhgo/c+Mr4UKyaORjrbwywSW3Y=";
/** The report document's policy: offline, its styles inline, and no script but `FIT_SCRIPT`. */
export const CSP = `default-src 'none'; script-src '${FIT_SCRIPT_HASH}'; style-src 'unsafe-inline'; img-src data:; font-src data:; `
  + "form-action 'none'; base-uri 'none'; frame-src 'none'";
/** The head every report document starts with: its policy first, then the one script. */
export const reportHead = () => `<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1"><script>${FIT_SCRIPT}</script>
`;
const removed = "script, base, meta, link, iframe, frame, frameset, object, embed, portal, fencedframe, template, noscript, form, animate, set";

/**
 * The tag after each section's heading (「Q3 新增」/「Q4 更新」: the question that last changed it) and whether that was
 * the ticket's latest question (its tag is in the link colour; the section itself is drawn as every other), by the `id`
 * the worker gave each section.
 */
export type ReportMark = { id: string; text: string; latest: boolean };
export type ReportMarks = readonly ReportMark[];
const markText = /^Q[1-9]\d{0,2} (?:新增|更新)$/;

/** The tags that title a section. Its title is its first direct child among them (not a nested `<details>` summary). */
const HEADINGS = ":is(h1,h2,h3,h4,summary)";
export const sectionHeading = (section: Element) => [...section.children].find(child => child.matches(HEADINGS));
// The same element in CSS: a direct child heading with no heading sibling before it.
const HEADING_RULE = ` > ${HEADINGS}:not(${HEADINGS} ~ ${HEADINGS})::after`;
/** The report template's link colour (the app's `--link` token in both themes); a report without it gets the app's blue. */
const MARK_COLOR = "var(--link, #4C8DFF)";

// The marks are plain CSS keyed by section id, appended after the report's own styles. A section the host jumps to from a
// citation chip (`FIT_SCRIPT` sets the attribute), or a link in the report to its own `#id`, is outlined. The frame is as
// tall as its content: no scrollbar of its own takes room from the text (one left from its first, short layout would).
export function markStyle(marks: ReportMarks) {
  let css = "html{scroll-behavior:smooth;scrollbar-width:none}"
    + `:target,[data-ticket-hit]{outline:2px solid ${MARK_COLOR}!important;outline-offset:-2px;border-radius:8px;scroll-margin-top:10px;`
    + "animation:ticket-hit 1.8s ease-out both}"
    + `@keyframes ticket-hit{from{background:color-mix(in srgb,${MARK_COLOR} 30%,transparent)}`
    + `to{background:color-mix(in srgb,${MARK_COLOR} 10%,transparent)}}`;
  for (const { id, text, latest } of marks) {
    if (!SECTION_ID.test(id) || !markText.test(text)) continue;
    css += `[id="${id}"]${HEADING_RULE}{content:"${text}";margin-left:6px;font-size:11px;font-weight:600;padding:0 5px;`
      + `border-radius:6px;vertical-align:1px;white-space:nowrap;`
      + (latest ? `color:${MARK_COLOR};background:color-mix(in srgb,${MARK_COLOR} 14%,transparent)}`
        : "color:var(--faint, #8E8E96);background:color-mix(in srgb,currentColor 8%,transparent)}");
  }
  return `<style data-ticket-marks>${css}</style>`;
}

/** Takes scripts, frames, forms and every outside URL out of `doc` (a link to `#id` and a data: image stay). */
export function cleanDocument(doc: Document) {
  for (const item of doc.querySelectorAll(removed)) item.remove();
  for (const element of doc.querySelectorAll("*")) {
    for (const attr of [...element.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || ["autofocus", "ping", "download", "target", "srcset"].includes(name)) element.removeAttributeNode(attr);
      if (["href", "xlink:href", "src", "poster", "background", "action", "formaction"].includes(name)) {
        const local = attr.value.startsWith("#") && name.endsWith("href");
        const image = /^data:image\//i.test(attr.value) && ["img", "image"].includes(element.localName);
        if (!local && !image) element.removeAttributeNode(attr);
      }
    }
  }
}

export function reportDocument(html: string, marks: ReportMarks = []) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  cleanDocument(doc);
  return `<!doctype html><html lang="zh-Hant"><head>${reportHead()}${doc.head.innerHTML}${markStyle(marks)}</head>${doc.body.outerHTML}</html>`;
}

/**
 * The frame's sandbox: scripts and nothing else, so an opaque origin (no same origin, forms, popups or top navigation), as the
 * plugin's live cards (live-card.ts). Same origin would not help: the panel's own frame is sandboxed, and its flags pass down.
 * The only script that runs is `FIT_SCRIPT`: the policy (`CSP`) allows it by its hash and nothing else; the report's own
 * scripts are taken out (`cleanDocument`) and, were one left, refused.
 */
export const REPORT_SANDBOX = "allow-scripts";

/** The report in a sandboxed frame (`REPORT_SANDBOX`): `srcdoc` is a whole document. */
export function reportFrame(html: string, marks?: ReportMarks, srcdoc = reportDocument(html, marks)) {
  const frame = document.createElement("iframe");
  frame.title = "工單研究報告";
  frame.setAttribute("sandbox", REPORT_SANDBOX);
  frame.srcdoc = srcdoc;
  return frame;
}

/** Growths in a row, each at least the last, after which content is taken to follow the frame's own height (`100vh`). */
const RUNAWAY = 4;
/** The tallest the frame is made (a report is far shorter); a taller content scrolls inside it. */
export const REPORT_MAX_HEIGHT = 200_000;
/** Where a jump stops above a section. */
const JUMP_MARGIN = 10;

type FrameMessage = { type?: unknown; height?: unknown; id?: unknown; top?: unknown };

/**
 * Keeps the report frame as tall as its content, so the page around it (`page`) is the one scroll area, and jumps the page to
 * a section of it. `FIT_SCRIPT` in the frame says the content's height on load and whenever it changes (a late image or
 * card, a wrap at a new width, a theme) and, asked for a section, outlines it and says where it is. Content that grows with
 * the frame's own height (a `100vh` box) stops growing after a few steps; the frame then scrolls what is left. Only that
 * frame's messages count, and only an answer to the jump asked for moves the page.
 */
export function watchReport(frame: HTMLIFrameElement, page: HTMLElement, fitted: () => void = () => {}, win: Window = window) {
  let height = 0, grew = 0, streak = 0, stuck = false, asked: string | null = null, width = -1;
  const fit = (next: number) => {
    // A new width (the window or panel resized) rewraps the text: growths then are the report's own, so the count starts over.
    if (frame.clientWidth !== width) { width = frame.clientWidth; grew = streak = 0; stuck = false; }
    if (next === height || stuck) return;
    if (next > height && height > 0) {
      streak = next - height >= grew ? streak + 1 : 1;
      grew = next - height;
      if (streak >= RUNAWAY) { stuck = true; return; }
    } else streak = grew = 0;
    height = next;
    frame.style.height = next + "px";
    fitted();
  };
  const onMessage = (event: MessageEvent) => {
    if (!frame.isConnected || !frame.contentWindow || event.source !== frame.contentWindow || event.origin !== "null") return;
    const message = event.data as FrameMessage | null;
    if (!message || typeof message !== "object") return;
    if (message.type === "botling.report-height") {
      const next = message.height;
      if (typeof next === "number" && Number.isFinite(next) && next >= 0) fit(Math.min(REPORT_MAX_HEIGHT, Math.ceil(next)));
    } else if (message.type === "botling.report-at" && asked !== null && message.id === asked) {
      asked = null;
      const at = message.top;
      if (typeof at !== "number" || !Number.isFinite(at)) return;
      const top = page.scrollTop + frame.getBoundingClientRect().top - page.getBoundingClientRect().top + at - JUMP_MARGIN;
      page.scrollTo?.({ top: Math.max(0, Math.round(top)), behavior: "smooth" });
    }
  };
  win.addEventListener("message", onMessage);
  // A new document in the frame (it is not replaced on a poll, but a reload starts it over) is fitted afresh.
  const load = () => { height = grew = streak = 0; stuck = false; asked = null; width = -1; };
  frame.addEventListener("load", load);
  return {
    /** Asks the frame for section `id`; the page scrolls when it answers. False when `id` is no section id or the frame is gone. */
    jump(id: string) {
      if (!SECTION_ID.test(id) || !frame.isConnected || !frame.contentWindow) return false;
      asked = id;
      frame.contentWindow.postMessage({ type: "botling.report-jump", id }, "*");
      return true;
    },
    stop() { win.removeEventListener("message", onMessage); frame.removeEventListener("load", load); },
  };
}
export type ReportView = ReturnType<typeof watchReport>;
