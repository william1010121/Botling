const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'; frame-src 'none'";
const removed = "script, base, meta, link, iframe, frame, frameset, object, embed, portal, fencedframe, template, noscript, form, animate, set";

/** Report sections the latest answered reply added or changed, by the `id` the worker gave each section. */
export type ReportMarks = { added: readonly string[]; changed: readonly string[] };
const markId = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

// Scriptless frame: the marks are plain CSS keyed by section id, appended after the report's own styles.
function markStyle({ added, changed }: ReportMarks) {
  const select = (ids: readonly string[], tail = "") => ids.filter(id => markId.test(id)).map(id => `[id="${id}"]${tail}`).join(",");
  const all = select([...added, ...changed]);
  if (!all) return "";
  const heading = (ids: readonly string[]) => select(ids, " :is(h1,h2,h3,h4,summary):first-of-type::after");
  const tag = (ids: readonly string[], text: string) => ids.length && heading(ids)
    ? `${heading(ids)}{content:"${text}";margin-left:6px;font-size:11px;font-weight:600;color:#3b82f6;vertical-align:1px;white-space:nowrap}` : "";
  return `<style data-ticket-marks>${all}{background:color-mix(in srgb,#3b82f6 11%,transparent)!important;`
    + `box-shadow:inset 2px 0 0 #3b82f6;border-radius:8px;padding-left:10px;padding-right:6px}`
    + tag(added, "＋ 新段落") + tag(changed, "已更新") + "</style>";
}

export function reportDocument(html: string, marks?: ReportMarks) {
  const doc = new DOMParser().parseFromString(html, "text/html");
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
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
${doc.head.innerHTML}${marks ? markStyle(marks) : ""}</head>${doc.body.outerHTML}</html>`;
}

export function reportFrame(html: string, marks?: ReportMarks) {
  const frame = document.createElement("iframe");
  frame.title = "工單研究報告";
  frame.setAttribute("sandbox", "");
  frame.srcdoc = reportDocument(html, marks);
  return frame;
}
