import { SECTION_ID } from "./model";

export const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'; frame-src 'none'";
const removed = "script, base, meta, link, iframe, frame, frameset, object, embed, portal, fencedframe, template, noscript, form, animate, set";

/**
 * The tag after each section's heading (「Q3 新增」/「Q4 更新」: the question that last changed it) and whether that was
 * the ticket's latest question (those sections are also shaded), by the `id` the worker gave each section.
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

// Scriptless frame: the marks are plain CSS keyed by section id, appended after the report's own styles. A section the
// host jumps to (the frame's #fragment, set from a citation chip) is outlined by `:target`.
export function markStyle(marks: ReportMarks) {
  let css = "html{scroll-behavior:smooth}"
    + `:target{outline:2px solid ${MARK_COLOR}!important;outline-offset:-2px;border-radius:8px;scroll-margin-top:10px;`
    + "animation:ticket-hit 1.8s ease-out both}"
    + `@keyframes ticket-hit{from{background:color-mix(in srgb,${MARK_COLOR} 30%,transparent)}`
    + `to{background:color-mix(in srgb,${MARK_COLOR} 10%,transparent)}}`;
  for (const { id, text, latest } of marks) {
    if (!SECTION_ID.test(id) || !markText.test(text)) continue;
    css += `[id="${id}"]${HEADING_RULE}{content:"${text}";margin-left:6px;font-size:11px;font-weight:600;padding:0 5px;`
      + `border-radius:6px;vertical-align:1px;white-space:nowrap;`
      + (latest ? `color:${MARK_COLOR};background:color-mix(in srgb,${MARK_COLOR} 14%,transparent)}`
        : "color:var(--faint, #8E8E96);background:color-mix(in srgb,currentColor 8%,transparent)}");
    if (latest) {
      css += `[id="${id}"]{background:color-mix(in srgb,${MARK_COLOR} 9%,transparent);`
        + `box-shadow:inset 2px 0 0 ${MARK_COLOR};border-radius:8px;padding-left:10px;padding-right:6px}`;
    }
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
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
${doc.head.innerHTML}${markStyle(marks)}</head>${doc.body.outerHTML}</html>`;
}

/** The report in a frame with no permission at all (no script, no same origin): `srcdoc` is a whole document. */
export function reportFrame(html: string, marks?: ReportMarks, srcdoc = reportDocument(html, marks)) {
  const frame = document.createElement("iframe");
  frame.title = "工單研究報告";
  frame.setAttribute("sandbox", "");
  frame.srcdoc = srcdoc;
  return frame;
}

type Schedule = (next: () => void) => void;

/**
 * Scrolls the sandboxed report to section `id` and outlines it. The parent may set a cross-origin frame's location, and
 * `about:srcdoc#id` differs from the frame's own URL only in its fragment, so this is a same-document fragment navigation:
 * nothing loads, no script runs in the frame, and the main process's frame guard is not asked (it sees no navigation).
 * The fragment is cleared first, so a second click on the same section flashes it again.
 */
export function jumpTo(frame: HTMLIFrameElement | null | undefined, id: string, schedule: Schedule = next => requestAnimationFrame(next)) {
  if (!frame || !SECTION_ID.test(id)) return false;
  try {
    const target = frame.contentWindow?.location;
    if (!target) return false;
    target.href = "about:srcdoc#";
    schedule(() => {
      try { if (frame.isConnected) frame.contentWindow!.location.href = "about:srcdoc#" + id; } catch { /* the frame was replaced */ }
    });
    return true;
  } catch { return false; }
}
