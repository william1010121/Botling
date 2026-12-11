const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'; frame-src 'none'";
const removed = "script, base, meta, link, iframe, frame, frameset, object, embed, portal, fencedframe, template, noscript, form, animate, set";

export function reportDocument(html: string) {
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
${doc.head.innerHTML}</head>${doc.body.outerHTML}</html>`;
}

export function reportFrame(html: string) {
  const frame = document.createElement("iframe");
  frame.title = "工單研究報告";
  frame.setAttribute("sandbox", "");
  frame.srcdoc = reportDocument(html);
  return frame;
}
