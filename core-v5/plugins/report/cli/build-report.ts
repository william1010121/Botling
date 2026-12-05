// Free-form HTML report assembler and checker for botling.report.
// Fills Botling's fixed shell.html with an author-written body.html, expands native flowchart/sequence
// diagrams (data-diagram), inlines local figures as base64 with PNG size/DPI checks, typesets offline
// KaTeX math with subsetted WOFF2 fonts, adds click-to-zoom lightbox + aria labels, rejects external
// URLs / scripts / path escapes, and reports editorial warnings.
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, resolve, sep } from "node:path";
import { defaultTreeAdapter, parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { mathCss, typesetHtml } from "./lib/math";
import { renderDiagram } from "./diagram";
import { sanitizeChartSvg } from "./lib/chart-svg";
import { MAX_FIGURE_BYTES, preparePlotlyFigure, themePlotlyPaint, type PlotlyRenderResult } from "./lib/plotly-figure";
import { handwritingCss } from "./lib/handwriting";
import { DIAGRAM_CSS } from "./lib/sketch";

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

/** Click / Enter lightbox for [data-zoom] figures and generated diagrams (inline, no network). */
export const LIGHTBOX_JS = `(()=>{let o=null,from=null,c=null,r0=null,x=0,y=0,s=1,max=8,drag=null,dragged=false,label=null;
const close=()=>{if(!o)return;removeEventListener('resize',onResize);o.remove();o=c=null;from&&from.focus&&from.focus({preventScroll:true});from=null};
const place=(nx,ny,ns)=>{s=Math.min(Math.max(ns,1),max);const w=r0.width*s,h=r0.height*s,vw=o.clientWidth,vh=o.clientHeight;
x=w<=vw?(vw-w)/2-r0.left:Math.min(-r0.left,Math.max(vw-w-r0.left,nx));y=h<=vh?(vh-h)/2-r0.top:Math.min(-r0.top,Math.max(vh-h-r0.top,ny));
c.style.transform='translate('+x+'px, '+y+'px) scale('+s+')';label.textContent=Math.round(s*100)+'%';o.classList.toggle('zoomed',s>1)};
const zoomAt=(ns,cx,cy)=>{const px=(cx-r0.left-x)/s,py=(cy-r0.top-y)/s,n=Math.min(Math.max(ns,1),max);place(cx-r0.left-px*n,cy-r0.top-py*n,n)};
const measure=()=>{c.style.transform='';r0=c.getBoundingClientRect();const p=c.tagName==='IMG'?c:[...c.querySelectorAll('img')].find(i=>getComputedStyle(i).display!=='none');
const nw=p&&p.naturalWidth;max=Math.max(8,nw&&r0.width?4*nw/r0.width:0)};
const fit=()=>{if(!c)return;measure();place(0,0,1)};
const onResize=()=>{if(!c)return;const k=s,kx=x,ky=y;measure();place(kx,ky,k)};
const dedupSvg=el=>{if(el.tagName.toLowerCase()!=='svg')return;const ids=new Map();
const nodes=[el,...el.querySelectorAll('*')];for(const n of nodes){const id=n.getAttribute('id');if(id){ids.set(id,id+'-lb');n.setAttribute('id',id+'-lb')}}
const refs=v=>v.replace(/url\\(\\s*(['"]?)#([^'")\\s]+)\\1\\s*\\)/g,(m,_q,id)=>ids.has(id)?'url(#'+ids.get(id)+')':m);
for(const n of nodes){for(const a of ['marker-end','marker-mid','marker-start','clip-path','mask','fill','stroke','style','href','xlink:href']){
const v=n.getAttribute(a);if(!v)continue;const next=v[0]==='#'&&ids.has(v.slice(1))?'#'+ids.get(v.slice(1)):refs(v);if(next!==v)n.setAttribute(a,next)}
if(n.tagName.toLowerCase()==='style')n.textContent=refs(n.textContent.replace(/#([\\w-]+)(?=[^{}]*\\{)/g,(m,id)=>ids.has(id)?'#'+ids.get(id):m))}};
const open=el=>{close();from=el;o=document.createElement('div');o.className='lb';o.setAttribute('role','dialog');o.setAttribute('aria-modal','true');o.tabIndex=-1;
const svg=el.hasAttribute('data-chart-kind')&&[...el.querySelectorAll(':scope > svg')].find(n=>getComputedStyle(n).display!=='none');
c=(svg||el).cloneNode(true);['data-zoom','tabindex','role','style','width','height'].forEach(a=>c.removeAttribute(a));dedupSvg(c);c.classList.add('lb-fig');c.setAttribute('role','img');c.setAttribute('draggable','false');
if(c.tagName==='IMG'&&!c.alt)c.alt='';const bar=document.createElement('div');bar.className='lb-bar';label=document.createElement('output');label.setAttribute('aria-live','polite');
const x_=document.createElement('button');x_.type='button';x_.className='lb-x';x_.textContent='✕';x_.setAttribute('aria-label','Close');bar.append(label,x_);
o.append(c,bar);document.body.appendChild(o);s=1;x=y=0;fit();addEventListener('resize',onResize);
if(c.tagName==='IMG'&&!c.complete)c.addEventListener('load',()=>fit(),{once:true});
o.addEventListener('click',e=>{e.stopPropagation();if(dragged){dragged=false;return}if(e.target.closest('.lb-x'))return close();if(e.target.closest('.lb-bar'))return;
if(c&&c.contains(e.target)){if(s>1)place(0,0,1);else zoomAt(2,e.clientX,e.clientY);return}close()});
o.addEventListener('wheel',e=>{e.preventDefault();const line=e.deltaMode===1?16:e.deltaMode===2?o.clientHeight:1,dx=e.deltaX*line,dy=e.deltaY*line;
if(!e.ctrlKey&&!e.metaKey&&Math.abs(dx)>Math.abs(dy))return place(x-dx,y-dy,s);zoomAt(s*Math.exp(-dy*(e.ctrlKey?0.01:0.002)),e.clientX,e.clientY)},{passive:false});
o.addEventListener('pointerdown',e=>{if(e.button!==0||e.target.closest('.lb-bar'))return;drag={id:e.pointerId,sx:e.clientX,sy:e.clientY,fx:x,fy:y,moved:false};dragged=false});
o.addEventListener('pointermove',e=>{if(!drag||e.pointerId!==drag.id)return;const dx=e.clientX-drag.sx,dy=e.clientY-drag.sy;if(!drag.moved&&Math.hypot(dx,dy)<4)return;
if(!drag.moved){drag.moved=true;o.classList.add('dragging');try{o.setPointerCapture(drag.id)}catch(_){}}e.preventDefault();place(drag.fx+dx,drag.fy+dy,s)});
const up=e=>{if(!drag||e.pointerId!==drag.id)return;dragged=drag.moved;try{o.releasePointerCapture(drag.id)}catch(_){}drag=null;o.classList.remove('dragging')};
o.addEventListener('pointerup',up);o.addEventListener('pointercancel',up);o.focus({preventScroll:true})};
document.addEventListener('click',e=>{const t=e.target.closest&&e.target.closest('[data-zoom]');if(t&&!o){e.preventDefault();open(t)}});
addEventListener('keydown',e=>{if(o){e.stopPropagation();const k=e.key;if(k==='Escape'||((k==='Enter'||k===' ')&&!(e.target.closest&&e.target.closest('.lb-x')))){e.preventDefault();close()}
else if(!e.altKey&&!e.ctrlKey&&(k==='0'||k==='='||k==='+'||k==='-')){e.preventDefault();if(k==='0')place(0,0,1);else zoomAt(s*(k==='-'?1/1.25:1.25),o.clientWidth/2,o.clientHeight/2)}return}
const t=document.activeElement;if((e.key==='Enter'||e.key===' ')&&t&&t.matches&&t.matches('[data-zoom]')){e.preventDefault();e.stopPropagation();open(t)}},true);})();`;

export interface PngInfo {
  widthPx: number;
  heightPx: number;
  dpiX: number;
  dpiY: number;
  hasPhys: boolean;
}

/** Parse PNG IHDR width/height and optional pHYs DPI without external dependencies. */
export function parsePngInfo(buf: Buffer): PngInfo | null {
  if (buf.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) if (buf[i] !== sig[i]) return null;
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  const widthPx = buf.readUInt32BE(16);
  const heightPx = buf.readUInt32BE(20);
  let dpiX = 144;
  let dpiY = 144;
  let hasPhys = false;
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const kind = buf.toString("ascii", pos + 4, pos + 8);
    if (kind === "pHYs" && len >= 9 && pos + 8 + len <= buf.length) {
      const ppuX = buf.readUInt32BE(pos + 8);
      const ppuY = buf.readUInt32BE(pos + 12);
      const unit = buf[pos + 16];
      if (unit === 1 && ppuX > 0 && ppuY > 0) {
        dpiX = ppuX / 39.37007874;
        dpiY = ppuY / 39.37007874;
        hasPhys = true;
      }
      break;
    }
    if (kind === "IEND") break;
    pos += 12 + len;
  }
  return { widthPx, heightPx, dpiX, dpiY, hasPhys };
}

function unescHtml(val: string): string {
  const entities: Record<string, string> = {
    amp: "&", lt: "<", gt: ">", quot: '"', "#x27": "'", "#39": "'", nbsp: " ",
  };
  return val.replace(/&(amp|lt|gt|quot|#x27|#39|nbsp);/g, (_m, k: string) =>
    Object.hasOwn(entities, k) ? entities[k]! : _m,
  );
}

function escHtml(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function stripTags(markup: string): string {
  return unescHtml(markup.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

const SECTION_PROSE_LIMIT = 120;
const REPORT_PROSE_LIMIT = 600;
const KPI_FIELD_LIMIT = 40;
const CAPTION_LIMIT = 90;
const CAPTION_SENTENCE_LIMIT = 2;
const CAPTION_SENTENCES = new Intl.Segmenter("zh-Hant", { granularity: "sentence" });
const NON_PROSE_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const NON_VISIBLE_TAGS = new Set(["script", "style", "template"]);

interface EditorialSection {
  label: string;
  parent: EditorialSection | undefined;
  prose: number;
  hasVisual: boolean;
}

function textLength(text: string): number {
  return Array.from(text.replace(/\s/gu, "")).length;
}

function classNames(node: DefaultTreeAdapterTypes.Element): string[] {
  return node.attrs.find(attr => attr.name === "class")?.value.split(/\s+/) ?? [];
}

function isHidden(node: DefaultTreeAdapterTypes.Element): boolean {
  return NON_VISIBLE_TAGS.has(node.tagName) || node.attrs.some(attr => attr.name === "hidden") ||
    (node.tagName === "details" && !node.attrs.some(attr => attr.name === "open"));
}

function visibleText(element: DefaultTreeAdapterTypes.Element): string {
  const pending = [...element.childNodes].reverse();
  const parts: string[] = [];
  while (pending.length) {
    const node = pending.pop()!;
    if (defaultTreeAdapter.isTextNode(node)) parts.push(node.value);
    if (defaultTreeAdapter.isElementNode(node) && !isHidden(node)) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]!);
    }
  }
  return parts.join("");
}

function warningLabel(text: string, limit: number): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  return clean ? " " + JSON.stringify(Array.from(clean).slice(0, limit).join("")) : "";
}

function checkCaption(node: DefaultTreeAdapterTypes.Element, section: EditorialSection | undefined, warn: (message: string) => void): void {
  const text = visibleText(node);
  const length = textLength(text);
  const sentences = [...CAPTION_SENTENCES.segment(text)].filter(part => part.segment.trim()).length;
  if (length <= CAPTION_LIMIT && sentences <= CAPTION_SENTENCE_LIMIT) return;
  const where = section ? ` in ${section.label}` : "";
  warn(`figure caption${where} has ${length} visible characters (limit ${CAPTION_LIMIT}) and ${sentences} sentences (limit ${CAPTION_SENTENCE_LIMIT}). ` +
    "Keep how to read the figure and its takeaway. Move extra numbers to figure labels and explanations to a closed details.more.");
}

function isKeyNumberCard(node: DefaultTreeAdapterTypes.Element): boolean {
  if (!classNames(node).includes("kpi")) return false;
  const list = node.parentNode;
  if (!list || !defaultTreeAdapter.isElementNode(list)) return false;
  if (classNames(list).includes("kpi-grid")) return true;
  if (node.tagName !== "div" || list.tagName !== "dl" || !classNames(list).includes("kpis")) return false;
  const row = list.parentNode;
  return !!row && defaultTreeAdapter.isElementNode(row) && classNames(row).includes("blk-kpi");
}

/** Only label and value fields in valid cards are treated as visual text. */
function keyNumberFields(node: DefaultTreeAdapterTypes.Element, index: number, warn: (message: string) => void): DefaultTreeAdapterTypes.Element[] {
  if (!isKeyNumberCard(node)) return [];

  const fields = node.childNodes.filter(defaultTreeAdapter.isElementNode).filter(field => !isHidden(field));
  const label = fields.find(field => field.tagName === "dt");
  const value = fields.find(field => field.tagName === "dd" && classNames(field).includes("kv"));
  if (!label || !value) return [];
  const labelText = visibleText(label);
  const labelLength = textLength(labelText);
  const valueLength = textLength(visibleText(value));
  if (!labelLength || !valueLength) return [];

  for (const [field, length] of [["label", labelLength], ["value", valueLength]] as const) {
    if (length > KPI_FIELD_LIMIT) {
      const card = `${index}${warningLabel(labelText.replace(/\s+/gu, " "), 24)}`;
      warn(`key-number card ${card} ${field} has ${length} visible characters (limit ${KPI_FIELD_LIMIT}). ` +
        "Keep only the metric, number, unit or comparison. Move explanations to a closed details.more.");
    }
  }
  return [label, value];
}

/** Count the author text once, before diagram expansion and KaTeX duplicate it. */
function checkFigureFirst(body: string, warn: (message: string) => void): void {
  const sections: EditorialSection[] = [];
  const root = parseFragment(body);
  const pending: Array<{ node: DefaultTreeAdapterTypes.ChildNode; section?: EditorialSection; inVisual: boolean }> =
    root.childNodes.map(node => ({ node, inVisual: false })).reverse();
  let reportProse = 0;
  let cardCount = 0;

  while (pending.length) {
    let { node, section, inVisual } = pending.pop()!;
    if (defaultTreeAdapter.isTextNode(node) && !inVisual) {
      const length = textLength(node.value);
      reportProse += length;
      if (section) section.prose += length;
      continue;
    }
    if (!defaultTreeAdapter.isElementNode(node)) continue;

    const { tagName, attrs, childNodes } = node;
    if (isHidden(node)) continue;
    if (!inVisual && tagName === "section" && classNames(node).includes("sec")) {
      const id = attrs.find(attr => attr.name === "id")?.value ?? "";
      const label = `section ${sections.length + 1}${warningLabel(id, 80)}`;
      section = { label, parent: section, prose: 0, hasVisual: false };
      sections.push(section);
    }

    if (tagName === "figcaption") {
      checkCaption(node, section, warn);
      continue;
    }
    const visual = tagName === "table" || tagName === "svg" ||
      (tagName === "img" && attrs.some(attr => attr.name === "src" && attr.value.trim())) ||
      ((tagName === "div" || tagName === "figure") &&
        attrs.some(attr => /^(data-diagram|data-chart|data-plotly)$/.test(attr.name) && attr.value.trim()));
    if (visual && section) section.hasVisual = true;
    inVisual ||= visual;
    if (NON_PROSE_TAGS.has(tagName)) continue;
    const fields = keyNumberFields(node, cardCount + 1, warn);
    if (fields.length) {
      cardCount++;
      if (section) section.hasVisual = true;
    }
    for (let i = childNodes.length - 1; i >= 0; i--) {
      const child = childNodes[i]!;
      if (!defaultTreeAdapter.isElementNode(child) || !fields.includes(child)) pending.push({ node: child, section, inVisual });
    }
  }

  // Outer sections include their visible subsections. The report total counts each character only once.
  for (let i = sections.length - 1; i >= 0; i--) {
    const { parent, prose, hasVisual } = sections[i]!;
    if (!parent) continue;
    parent.prose += prose;
    parent.hasVisual ||= hasVisual;
  }
  const shorten = "Keep one or two takeaway sentences. Move dimensions, values and model names to figure labels, " +
    "and move methods, exact tables and reproduction steps to a closed <details class=\"more\"> (details.more).";
  for (const { label, prose, hasVisual } of sections) {
    if (prose > SECTION_PROSE_LIMIT) warn(`${label} has ${prose} visible prose characters (limit ${SECTION_PROSE_LIMIT}). ${shorten}`);
    if (!hasVisual) warn(`${label} has no visible figure, diagram, chart or table. Add one that carries the section's evidence, or move the section to a closed details.more.`);
  }
  if (reportProse > REPORT_PROSE_LIMIT) warn(`report has ${reportProse} visible prose characters (limit ${REPORT_PROSE_LIMIT}). ${shorten}`);
}

const ACTIVE_TAGS = new Set([
  "script", "style", "iframe", "frame", "object", "embed", "link", "meta", "base", "form",
  "template", "foreignobject", "animate", "animatetransform", "animatemotion", "set",
  "audio", "video", "source", "track", "portal", "image",
]);
const IMAGE_DATA = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z0-9+/=]+$/i;
const LOCAL_IMAGE = /^[\p{L}\p{N}_. /-]+\.(?:png|jpe?g|gif|webp|avif)$/iu;

function unsafeMarkup(body: string): string | undefined {
  const pending = [...parseFragment(body).childNodes];
  while (pending.length) {
    const node = pending.pop()!;
    if (!defaultTreeAdapter.isElementNode(node)) continue;
    for (const child of node.childNodes) pending.push(child);
    const tag = node.tagName.toLowerCase();
    if (ACTIVE_TAGS.has(tag)) return "Report body contains an active or unsupported element";
    for (const { name, value } of node.attrs) {
      if (name.startsWith("on") || /^(srcset|ping|action|formaction|poster|background|srcdoc)$/.test(name)) {
        return "Report body contains an active or unsupported attribute";
      }
      if (name === "href" && !value.trim().startsWith("#")) return "Report links must use page anchors";
      if (name === "src" && !(tag === "img" && (IMAGE_DATA.test(value.trim()) || LOCAL_IMAGE.test(value.trim())))) {
        return "Report images must use embedded raster bytes or a local raster file";
      }
      if (name === "style" && /[\\@]|url\s*\(|image(?:-set)?\s*\(|expression\s*\(/i.test(value)) {
        return "Report body contains an unsupported style";
      }
      if (name !== "style" && /url\s*\(/i.test(value) && !/^url\(#[\w.-]+\)$/i.test(value.trim())) {
        return "Report SVG resources must use page anchors";
      }
    }
  }
}

/** Resolve a local asset path strictly inside `rootReal` (L-001: realpathSync.native containment). */
function resolveInside(rootReal: string, relPath: string, kind: string): { path?: string; error?: string } {
  const trimmed = relPath.trim();
  if (!trimmed) return { error: `${kind} path is empty` };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith("//")) {
    return { error: `external or URI ${kind} is not allowed: ${JSON.stringify(trimmed)}` };
  }
  const candidate = resolve(rootReal, trimmed);
  if (!existsSync(candidate)) {
    return { error: `${kind} not found: ${JSON.stringify(trimmed)}` };
  }
  let real: string;
  try {
    real = realpathSync.native(candidate);
  } catch {
    return { error: `${kind} cannot be resolved: ${JSON.stringify(trimmed)}` };
  }
  if (real !== rootReal && !real.startsWith(rootReal + sep)) {
    return { error: `${kind} escapes the body directory: ${JSON.stringify(trimmed)}` };
  }
  return { path: real };
}

/**
 * Read a file `resolveInside` accepted as `checkedReal`, anchored to what was checked (L-002): open without following a
 * final symlink and without blocking on a FIFO, require a regular file, then require that `relPath` still resolves inside
 * `rootReal` to the same path and that path to the same dev:ino as the open file.
 */
function readInside(rootReal: string, relPath: string, checkedReal: string, kind: string, maxBytes: number): { bytes?: Buffer; error?: string } {
  let fd: number | null = null;
  try {
    fd = openSync(checkedReal, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile()) return { error: `${kind} is not a regular file: ${JSON.stringify(relPath.trim())}` };
    const again = resolveInside(rootReal, relPath, kind);
    if (again.error) return { error: again.error };
    const now = statSync(checkedReal);
    if (again.path !== checkedReal || now.dev !== opened.dev || now.ino !== opened.ino) {
      return { error: `${kind} changed while it was read: ${JSON.stringify(relPath.trim())}` };
    }
    if (opened.size > maxBytes) return { error: `${kind} exceeds ${maxBytes} bytes` };
    const bytes = Buffer.allocUnsafe(opened.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const n = readSync(fd, bytes, count, bytes.length - count, null);
      if (!n) break;
      count += n;
    }
    if (count !== opened.size) return { error: `${kind} changed while it was read: ${JSON.stringify(relPath.trim())}` };
    return { bytes: bytes.subarray(0, count) };
  } catch {
    return { error: `${kind} cannot be read: ${JSON.stringify(relPath.trim())}` };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export function readLocalReportFile(file: string, kind: string, maxBytes: number) {
  const absolute = resolve(file);
  const root = realpathSync.native(dirname(absolute));
  return readInside(root, basename(absolute), resolve(root, basename(absolute)), kind, maxBytes);
}

function offlineShell(shell: string, extraScript: string): string {
  const allowedScripts = [...shell.matchAll(/<script\s*>([\s\S]*?)<\/script>/gi)].map((match) => match[1] ?? "");
  if (extraScript) allowedScripts.push(extraScript);
  const hashes = allowedScripts.map((code) => {
    const normalized = code.replace(/\r\n?/g, "\n");
    return "'sha256-" + createHash("sha256").update(normalized).digest("base64") + "'";
  });
  const csp = "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; " +
    "base-uri 'none'; form-action 'none'; script-src " + (hashes.join(" ") || "'none'");
  const headAnchor = /<head(?:\s[^>]*)?>/i.test(shell) ? /<head(?:\s[^>]*)?>/i : /<meta\s+charset=[^>]+>/i;
  if (!headAnchor.test(shell)) throw new Error("Report shell has no head or charset declaration");
  return shell.replace(headAnchor, (head) => head + '\n<meta http-equiv="Content-Security-Policy" content="' + csp + '">');
}

export interface BuildReportOptions {
  bodyPath: string;
  shellPath: string;
  strict?: boolean;
  renderPlotly?: (figureJson: string) => Promise<PlotlyRenderResult>;
}

export interface BuildReportResult {
  ok: boolean;
  html?: string;
  title: string;
  errors: string[];
  warnings: string[];
  stats: {
    bytes: number;
    figures: number;
    diagrams: number;
    charts: number;
    hasMath: boolean;
  };
}

/** Assemble a free-form report body into Botling's fixed shell and run security + editorial checks. */
export async function buildReport(opts: BuildReportOptions): Promise<BuildReportResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const addErr = (m: string) => errors.push(m);
  const addWarn = (m: string) => warnings.push(m);

  const absBody = resolve(opts.bodyPath);
  const absShell = resolve(opts.shellPath);
  const bodyDir = realpathSync.native(dirname(absBody));
  const bodyFile = readLocalReportFile(absBody, "body", 16 * 1024 ** 2);
  const shellFile = readLocalReportFile(absShell, "shell", 512 * 1024);
  if (!bodyFile.bytes || !shellFile.bytes) return {
    ok: false, title: "", errors: [bodyFile.error ?? shellFile.error ?? "Report input unavailable"], warnings,
    stats: { bytes: 0, figures: 0, diagrams: 0, charts: 0, hasMath: false },
  };
  const shellHtml = shellFile.bytes.toString("utf8");
  let body = bodyFile.bytes.toString("utf8");

  // Bound total expanded material as well as individual reads.
  let remaining = 16 * 1024 ** 2;
  function reserve(bytes: number) {
    if (bytes > remaining) throw new Error("Report assets exceed 16 MiB");
    remaining -= bytes;
  }
  function readAsset(file: string, path: string, kind: string, limit: number) {
    const result = readInside(bodyDir, file, path, kind, Math.min(limit, remaining));
    if (result.bytes) reserve(result.bytes.length);
    return result;
  }

  const unsafe = unsafeMarkup(body);
  if (unsafe) return {
    ok: false, title: "", errors: [unsafe], warnings,
    stats: { bytes: 0, figures: 0, diagrams: 0, charts: 0, hasMath: false },
  };

  if (!errors.length) checkFigureFirst(body, addWarn);

  // Hand-written <svg> check on what the author wrote: kit charts arrive through data-chart below, native
  // diagrams through data-diagram (a pasted --diagram SVG keeps its mark), KaTeX later.
  for (const m of body.matchAll(/<svg\b[^>]*>/gi)) {
    if (!/\bdata-botling-diagram="(?:flowchart|sequence)"/i.test(m[0])) {
      addWarn("hand-written <svg> found: use data-plotly for figures, data-chart for kit SVGs, or --diagram for flowcharts/sequence diagrams");
      break;
    }
  }

  // 2a. Inline chart SVGs. Keep replacement order so clip IDs are unique and the offscreen renderer is reused serially.
  let chartCount = 0;
  const chartMarkup = /<(div|figure)\b([^>]*?)\sdata-(chart|plotly)\s*=\s*(?:"([^"]*)"|'([^']*)')([^>]*)>([\s\S]*?)<\/\1>/gi;
  const chartParts: string[] = [];
  let chartEnd = 0;
  let rendererFailed = false;
  if (!errors.length) for (const match of body.matchAll(chartMarkup)) {
    const [full, tag, pre, kind, doubleQuoted, singleQuoted, post, inner] = match;
    chartParts.push(body.slice(chartEnd, match.index));
    chartEnd = match.index + full.length;

    const plotly = kind?.toLowerCase() === "plotly";
    if (plotly && rendererFailed) { chartParts.push(full); continue; }
    const rel = unescHtml((doubleQuoted ?? singleQuoted ?? "").trim());
    const attrs = `${pre}${post}`;
    const labelMatch = /\baria-label=(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const label = labelMatch ? unescHtml(labelMatch[1] ?? labelMatch[2] ?? "") : "";
    if (!label) addWarn(`chart ${JSON.stringify(rel)} has no aria-label: say what the chart shows`);
    const pair = !plotly && /-light\.svg$/i.test(rel) ? [rel, rel.replace(/-light\.svg$/i, "-dark.svg")] : [rel];
    const svgs: string[] = [];

    for (const [i, file] of pair.entries()) {
      const name = plotly ? "Plotly figure" : "chart";
      const quoted = JSON.stringify(file);
      const checked = resolveInside(bodyDir, file, name);
      if (checked.error || !checked.path) { addErr(checked.error ?? `${name} not found: ${quoted}`); break; }
      const extension = plotly ? ".json" : ".svg";
      if (extname(checked.path).toLowerCase() !== extension) { addErr(`${name} ${quoted} must be an ${extension} file`); break; }
      const read = readAsset(file, checked.path, name, plotly ? MAX_FIGURE_BYTES : 4 * 1024 * 1024);
      if (read.error || !read.bytes) { addErr(read.error ?? `${name} cannot be read: ${quoted}`); break; }

      try {
        let source = read.bytes.toString("utf8");
        if (plotly) {
          if (!opts.renderPlotly) throw new Error("run Botling --build-report to render data-plotly");
          const prepared = preparePlotlyFigure(source);
          let result: PlotlyRenderResult;
          try {
            result = await opts.renderPlotly(prepared);
          } catch {
            rendererFailed = true;
            throw new Error("Botling could not render the Plotly figure offline");
          }
          if (typeof result !== "string") {
            const detail = result.figureError.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
            const message = Array.from(detail).slice(0, 200).join("");
            throw new Error(message || "Plotly could not render the figure");
          }
          source = result;
          if (Buffer.byteLength(source) > 4 * 1024 * 1024) throw new Error("Plotly SVG exceeds 4 MiB");
          source = source.replace(/<svg\b/i, '<svg data-botling-chart="plotly"');
        }
        const bytes = Buffer.byteLength(source);
        if (plotly) reserve(bytes);
        if (bytes > 600 * 1024) addWarn(`chart ${quoted} is ${(bytes / 1024).toFixed(0)} KB (> 600 KB); thin out the points or use a PNG`);
        const chart = sanitizeChartSvg(source, `bc${++chartCount}-`, {
          extraClass: pair.length === 2 ? (i === 0 ? "fg-l" : "fg-d") : undefined,
          label: label || undefined,
          mapPaint: plotly ? themePlotlyPaint : undefined,
        });
        if (!chart.engine) addWarn(`chart ${quoted} is not marked as kit output (data-botling-chart); hand-written SVG charts are harder to keep readable in both themes`);
        if (pair.length === 1 && !chart.themed) addWarn(`chart ${quoted} has fixed colours: use the report palette or a -light.svg file with its -dark.svg twin`);
        if (chart.removed.length) addWarn(`chart ${quoted}: removed ${chart.removed.join(", ")}`);
        svgs.push(chart.svg);
      } catch (error) {
        addErr(`${name} ${quoted} failed: ${error instanceof Error ? error.message : String(error)}`);
        break;
      }
    }
    const withFg = /\bclass=(["'])[^"']*\bfg\b/i.test(attrs) ? attrs
      : /\bclass=(["'])/i.test(attrs) ? attrs.replace(/\bclass=(["'])/i, (_m, q: string) => `class=${q}fg `) : `${attrs} class="fg"`;
    chartParts.push(svgs.length === pair.length
      ? `<${tag}${withFg} data-chart-kind="${pair.length === 2 ? "pair" : "themed"}">${svgs.join("")}${inner}</${tag}>`
      : full);
  }
  if (chartParts.length) body = chartParts.join("") + body.slice(chartEnd);

  // 2. Expand declarative native diagrams: <div class="fl-wrap" data-diagram="figs/flow.json"></div>
  let diagramCount = 0;
  body = body.replace(
    /<(div|figure)\b([^>]*?)\sdata-diagram=(?:"([^"]+)"|'([^']+)')([^>]*)>([\s\S]*?)<\/\1>/gi,
    (full, tag: string, pre: string, d1: string | undefined, d2: string | undefined, post: string, inner: string) => {
      const rel = d1 ?? d2 ?? "";
      const checked = resolveInside(bodyDir, rel, "diagram");
      if (checked.error || !checked.path) {
        addErr(checked.error ?? `diagram error: ${rel}`);
        return full;
      }
      const read = readAsset(rel, checked.path, "diagram", 512 * 1024);
      if (read.error || !read.bytes) {
        addErr(read.error ?? `diagram cannot be read: ${rel}`);
        return full;
      }
      try {
        const rendered = renderDiagram(JSON.parse(read.bytes.toString("utf8")) as unknown);
        reserve(Buffer.byteLength(rendered.svg));
        diagramCount += 1;
        const attrs = `${pre}${post}`;
        return `<${tag}${attrs}>${rendered.svg}${inner}</${tag}>`;
      } catch (err) {
        addErr(`diagram "${rel}" failed: ${err instanceof Error ? err.message : String(err)}`);
        return full;
      }
    },
  );

  // 3. Inline local <img src="..."> as base64, validate path containment, and inspect PNG DPI/width.
  const imgSrcSeen = new Set<string>();
  let dupImgReported = false;
  let figureImgCount = 0;
  body = body.replace(/(<img\b[^>]*?\ssrc=)(?:"([^"]+)"|'([^']+)')/gi, (full, prefix: string, s1: string | undefined, s2: string | undefined) => {
    const rawSrc = (s1 ?? s2 ?? "").trim();
    if (/^data:image\//i.test(rawSrc)) {
      if (imgSrcSeen.has(rawSrc) && !dupImgReported) {
        addWarn("the same image appears more than once");
        dupImgReported = true;
      }
      imgSrcSeen.add(rawSrc);
      figureImgCount += 1;
      return full;
    }
    if (/^(https?:|\/\/|file:|javascript:|data:)/i.test(rawSrc)) {
      // Already reported above (except non-image data: URI).
      if (/^data:/i.test(rawSrc)) addErr(`unsupported data URI in <img src>: "${rawSrc.slice(0, 32)}…"`);
      return full;
    }
    const checked = resolveInside(bodyDir, rawSrc, "image");
    if (checked.error || !checked.path) {
      addErr(checked.error ?? `image not found: ${rawSrc}`);
      return full;
    }
    const ext = extname(checked.path).toLowerCase();
    const mime = Object.hasOwn(MIME_BY_EXT, ext) ? MIME_BY_EXT[ext] : undefined;
    if (!mime) {
      addErr(`unsupported image format "${ext}" for "${rawSrc}"`);
      return full;
    }
    const read = readAsset(rawSrc, checked.path, "image", 8 * 1024 ** 2);
    if (read.error || !read.bytes) {
      addErr(read.error ?? `image cannot be read: ${rawSrc}`);
      return full;
    }
    const bytes = read.bytes;
    if (imgSrcSeen.has(checked.path) && !dupImgReported) {
      addWarn(`the same image appears more than once ("${rawSrc}")`);
      dupImgReported = true;
    }
    imgSrcSeen.add(checked.path);
    figureImgCount += 1;

    if (ext === ".png") {
      const info = parsePngInfo(bytes);
      if (info && info.widthPx > 0) {
        const widthIn = info.widthPx / info.dpiX;
        const displayScale = Math.min(1, 772 / info.widthPx);
        const estTextPx = (11.5 / 72) * info.dpiX * displayScale;
        if (widthIn > 9.5) {
          addWarn(`figure "${rawSrc}" is ~${widthIn.toFixed(1)} in wide (set figsize width ≤ 9 in; warns above 9.5 in after tight cropping)`);
        }
        if (estTextPx < 12) {
          addWarn(`figure "${rawSrc}" in-figure text is estimated at ~${estTextPx.toFixed(1)} px (< 12 px at page width); keep figsize width ≤ 9 in or increase font size`);
        }
      }
    }
    return `${prefix}"data:${mime};base64,${bytes.toString("base64")}"`;
  });

  const remainingImages = [...parseFragment(body).childNodes];
  while (remainingImages.length) {
    const node = remainingImages.pop()!;
    if (!defaultTreeAdapter.isElementNode(node)) continue;
    for (const child of node.childNodes) remainingImages.push(child);
    const source = node.tagName === "img" && node.attrs.find(({ name }) => name === "src")?.value;
    if (source && !IMAGE_DATA.test(source)) addErr("Local image src must be quoted and successfully embedded");
  }

  // 4. Add click-to-zoom and aria-label automatically to .fg figure containers.
  body = body.replace(/<(div|figure)\b([^>]*?\bclass=(["'])[^"']*\bfg\b[^"']*\3[^>]*)>([\s\S]*?)<\/\1>/gi, (_full, tag: string, attrs: string, _quote: string, inner: string) => {
    let nextAttrs = attrs;
    if (!/\bdata-zoom\b/i.test(nextAttrs)) nextAttrs += ' data-zoom=""';
    if (!/\btabindex\s*=/i.test(nextAttrs)) nextAttrs += ' tabindex="0"';
    if (!/\brole\s*=/i.test(nextAttrs)) nextAttrs += ' role="button"';
    if (!/\baria-label\s*=/i.test(nextAttrs)) {
      const altMatch = /\balt="([^"]+)"/i.exec(inner);
      const labelVal = altMatch?.[1] ? `放大檢視：${unescHtml(altMatch[1])}` : "放大檢視圖表";
      nextAttrs += ` aria-label="${escHtml(labelVal)}"`;
    }
    return `<${tag}${nextAttrs}>${inner}</${tag}>`;
  });

  // Read the title before KaTeX inserts both visual and accessible representations of a formula.
  const h1Match = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(body);
  const heading = h1Match ? stripTags(h1Match[1] ?? "") : "";
  const title = heading || "Botling 報告";
  if (!heading) addWarn("no <h1> title");

  // Image alt & light/dark pair checks.
  for (const m of body.matchAll(/<img\b[^>]*>/gi)) {
    if (!/\balt="[^"]+"/i.test(m[0])) addWarn("an <img> has no alt text");
  }
  const figBlocks = [...body.matchAll(/<(div|figure)\b[^>]*class=(["'])[^"']*\bfg\b[^"']*\2[^>]*>[\s\S]*?<\/\1>/gi)];
  for (const f of figBlocks) {
    if (/\bdata-chart-kind="themed"|\bdata-(?:chart|plotly)\s*=/i.test(f[0])) continue;
    if (!/\bclass="[^"]*\bfg-l\b/.test(f[0]) || !/\bclass="[^"]*\bfg-d\b/.test(f[0])) {
      addWarn("a chart lacks its light (.fg-l) or dark (.fg-d) copy");
    }
  }

  // Typeset offline after checking author markup. KaTeX can emit its own SVG accents.
  body = typesetHtml(body);
  const katexStyle = mathCss(body);
  const hasMath = katexStyle.length > 0;
  if (body.includes('class="math-error"')) {
    addWarn("a LaTeX formula could not be rendered; inspect the marked source in the preview");
  }

  if (errors.length > 0) {
    return {
      ok: false,
      title,
      errors,
      warnings,
      stats: { bytes: 0, figures: figBlocks.length || figureImgCount, diagrams: diagramCount, charts: chartCount, hasMath },
    };
  }

  // 7. Assemble final self-contained HTML inside shell.html.
  const diagramStyle = diagramCount ? DIAGRAM_CSS + handwritingCss(body) : "";
  const zoom = /\bdata-zoom\b/.test(body) ? LIGHTBOX_JS : "";
  const lightboxTag = zoom ? `<script>${zoom}</script>` : "";
  let out = offlineShell(shellHtml, zoom)
    .replace("{{TITLE}}", () => escHtml(title))
    .replace("/*KATEX_CSS*/", () => katexStyle + diagramStyle)
    .replace("{{BODY}}", () => body);
  if (out.includes("<!--LIGHTBOX_SCRIPT-->")) {
    out = out.replace("<!--LIGHTBOX_SCRIPT-->", () => lightboxTag);
  } else if (lightboxTag) {
    out = `${out}\n${lightboxTag}\n`;
  }

  const outBytes = Buffer.byteLength(out, "utf8");
  if (outBytes > 40 * 1024 ** 2) addErr("Assembled HTML exceeds 40 MiB");
  if (outBytes > 2.5 * 1024 * 1024) {
    addWarn(`assembled HTML is ${(outBytes / 1024 / 1024).toFixed(1)} MB (> 2.5 MB); ensure mkfig.py uses 144 dpi + PNG quantization`);
  }

  const strictFailed = Boolean(opts.strict && warnings.length > 0);
  if (strictFailed) {
    addErr(`--strict failed with ${warnings.length} warning(s)`);
  }

  return {
    ok: errors.length === 0,
    html: out,
    title,
    errors,
    warnings,
    stats: { bytes: outBytes, figures: figBlocks.length || figureImgCount, diagrams: diagramCount, charts: chartCount, hasMath },
  };
}
