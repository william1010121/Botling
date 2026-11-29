// Free-form HTML report assembler and checker for botling.report.
// Fills Botling's fixed shell.html with an author-written body.html, expands native flowchart/sequence
// diagrams (data-diagram), inlines local figures as base64 with PNG size/DPI checks, typesets offline
// KaTeX math with subsetted WOFF2 fonts, adds click-to-zoom lightbox + aria labels, rejects external
// URLs / scripts / path escapes, and reports editorial warnings.
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, resolve, sep } from "node:path";
import { mathCss, typesetHtml } from "../../../reports/v2/core/math";
import { renderDiagram } from "./diagram";

/** Common technical acronyms that do not require first-use definition. */
export const ACRONYM_WHITELIST = new Set([
  "HTML", "CSS", "JS", "TS", "JSON", "YAML", "TOML", "XML", "SVG", "PNG", "JPG", "JPEG", "WEBP", "GIF",
  "PDF", "CSV", "TSV", "API", "CLI", "GUI", "TUI", "UI", "UX", "URL", "URI", "HTTP", "HTTPS", "RPC",
  "IPC", "TCP", "UDP", "TLS", "SSL", "SSH", "DNS", "SQL", "DOM", "MIME", "UTF", "ASCII", "CJK", "DPI",
  "RGB", "RGBA", "KB", "MB", "GB", "TB", "MS", "NS", "FPS", "CPU", "GPU", "RAM", "SSD", "HDD", "OS",
  "PID", "EOF", "TTY", "PTY", "OK", "PR", "CI", "CD", "QA", "ID", "UUID", "SHA", "MD5", "HMAC", "AES",
  "RSA", "JWT", "AI", "ML", "LLM", "MCP", "ACP", "SDK", "IDE", "NPM", "NODE", "CJS", "ESM", "KPI",
  "FAQ", "TBD", "WIP", "SLA", "SLO", "P50", "P90", "P95", "P99", "SD", "SE", "IO", "AB", "WKWebView",
  "KaTeX", "LaTeX", "MacOS", "macOS", "iOS", "GitHub", "GitLab", "SQLite", "WebView", "TypeScript",
  "JavaScript", "Markdown", "Electron", "Chromium", "Python", "Botling",
]);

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
const dedupSvg=el=>{if(el.tagName.toLowerCase()!=='svg')return;const ids=[];el.querySelectorAll('[id]').forEach(n=>{const id=n.getAttribute('id');if(id){ids.push(id);n.setAttribute('id',id+'-lb')}});
if(ids.length){el.querySelectorAll('[marker-end],[marker-start],[clip-path],[fill],[stroke]').forEach(n=>{for(const a of ['marker-end','marker-start','clip-path','fill','stroke']){const v=n.getAttribute(a);if(!v)continue;let nv=v;for(const id of ids)nv=nv.split('url(#'+id+')').join('url(#'+id+'-lb)');if(nv!==v)n.setAttribute(a,nv)}})}};
const open=el=>{close();from=el;o=document.createElement('div');o.className='lb';o.setAttribute('role','dialog');o.setAttribute('aria-modal','true');o.tabIndex=-1;
c=el.cloneNode(true);['data-zoom','tabindex','role','style','width','height','id'].forEach(a=>c.removeAttribute(a));dedupSvg(c);c.classList.add('lb-fig');c.setAttribute('role','img');c.setAttribute('draggable','false');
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

/** Approximate CJK character units (CJK/fullwidth = 1, ASCII = 0.45). */
function cjkUnits(val: string): number {
  let n = 0;
  for (const ch of val) n += ch.charCodeAt(0) > 0x2e80 ? 1 : 0.45;
  return n;
}

/** Resolve a local asset path strictly inside `rootReal` (L-001: realpathSync.native containment). */
function resolveInside(rootReal: string, relPath: string, kind: string): { path?: string; error?: string } {
  const trimmed = relPath.trim();
  if (!trimmed) return { error: `${kind} path is empty` };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith("//")) {
    return { error: `external or URI ${kind} is not allowed: "${trimmed}"` };
  }
  const candidate = resolve(rootReal, trimmed);
  if (!existsSync(candidate)) {
    return { error: `${kind} not found: "${trimmed}"` };
  }
  let real: string;
  try {
    real = realpathSync.native(candidate);
  } catch {
    return { error: `${kind} cannot be resolved: "${trimmed}"` };
  }
  if (real !== rootReal && !real.startsWith(rootReal + sep)) {
    return { error: `${kind} escapes the body directory: "${trimmed}"` };
  }
  return { path: real };
}

/**
 * Read a file `resolveInside` accepted as `checkedReal`, anchored to what was checked (L-002): open without following a
 * final symlink and without blocking on a FIFO, require a regular file, then require that `relPath` still resolves inside
 * `rootReal` to the same path and that path to the same dev:ino as the open file.
 */
function readInside(rootReal: string, relPath: string, checkedReal: string, kind: string): { bytes?: Buffer; error?: string } {
  let fd: number | null = null;
  try {
    fd = openSync(checkedReal, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile()) return { error: `${kind} is not a regular file: "${relPath.trim()}"` };
    const again = resolveInside(rootReal, relPath, kind);
    if (again.error) return { error: again.error };
    const now = statSync(checkedReal);
    if (again.path !== checkedReal || now.dev !== opened.dev || now.ino !== opened.ino) {
      return { error: `${kind} changed while it was read: "${relPath.trim()}"` };
    }
    return { bytes: readFileSync(fd) };
  } catch {
    return { error: `${kind} cannot be read: "${relPath.trim()}"` };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Check whether a <table> is a symbol-only capability matrix (allowed in the main body). */
function isSymbolOnlyMatrix(tableHtml: string): boolean {
  const cells = [...tableHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)];
  if (cells.length === 0) return false;
  for (const cell of cells) {
    const plain = stripTags(cell[1] ?? "");
    if (!plain) continue;
    if (/\d/.test(plain)) return false;
    if (!/^[●○◐◑◒◓✓✔✗✘✕×—–\-·•/|\s]+$/.test(plain)) return false;
  }
  return true;
}

function isWhitelistedAcronym(token: string): boolean {
  if (ACRONYM_WHITELIST.has(token)) return true;
  if (token.endsWith("s") && ACRONYM_WHITELIST.has(token.slice(0, -1))) return true;
  return false;
}

function hasBracketDefinition(haystack: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Matches: 中文詞（ABC）, 中文詞 (ABC), 中文詞（ABC 說明）, ABC（中文解釋）, ABC (explanation)
  const reBefore = new RegExp(`[（(][^）)]{0,24}\\b${escaped}\\b[^）)]{0,24}[）)]`);
  const reAfter = new RegExp(`\\b${escaped}[^\\s（(]{0,3}\\s*[（(][^）)]{1,60}[）)]`);
  return reBefore.test(haystack) || reAfter.test(haystack);
}

export interface BuildReportOptions {
  bodyPath: string;
  shellPath: string;
  strict?: boolean;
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
    hasMath: boolean;
  };
}

/** Assemble a free-form report body into Botling's fixed shell and run security + editorial checks. */
export function buildReport(opts: BuildReportOptions): BuildReportResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const addErr = (m: string) => errors.push(m);
  const addWarn = (m: string) => warnings.push(m);

  const absBody = resolve(opts.bodyPath);
  const absShell = resolve(opts.shellPath);
  if (!existsSync(absBody)) {
    return { ok: false, title: "", errors: [`body file not found: ${opts.bodyPath}`], warnings, stats: { bytes: 0, figures: 0, diagrams: 0, hasMath: false } };
  }
  if (!existsSync(absShell)) {
    return { ok: false, title: "", errors: [`shell file not found: ${opts.shellPath}`], warnings, stats: { bytes: 0, figures: 0, diagrams: 0, hasMath: false } };
  }

  const bodyDir = realpathSync.native(dirname(absBody));
  const shellHtml = readFileSync(absShell, "utf8");
  let body = readFileSync(absBody, "utf8");

  // 1. Pre-injection security checks: forbid author <script> and external URLs.
  if (/<script\b/i.test(body)) {
    addErr("author <script> tag is not allowed; the shell supplies zoom behavior automatically");
  }
  for (const m of body.matchAll(/\b(src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const attr = (m[1] ?? "").toLowerCase();
    const val = (m[2] ?? m[3] ?? "").trim();
    if (!val) continue;
    if (/^(https?:|\/\/|javascript:)/i.test(val)) {
      addErr(`external or unsafe URL in ${attr}="${val}" is not allowed; pages must be self-contained`);
    } else if (attr === "src" && /^file:/i.test(val)) {
      addErr(`file:// URL in src="${val}" is not allowed (blocked by ccb-preview:); use a relative path inside the body directory`);
    }
  }
  for (const m of body.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi)) {
    const val = (m[2] ?? "").trim();
    if (/^(https?:|\/\/|file:|javascript:)/i.test(val)) {
      addErr(`external or unsafe CSS url("${val}") is not allowed`);
    }
  }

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
      const read = readInside(bodyDir, rel, checked.path, "diagram");
      if (read.error || !read.bytes) {
        addErr(read.error ?? `diagram cannot be read: ${rel}`);
        return full;
      }
      try {
        const rendered = renderDiagram(JSON.parse(read.bytes.toString("utf8")) as unknown);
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
    const read = readInside(bodyDir, rawSrc, checked.path, "image");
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
        const displayScale = Math.min(1, 916 / info.widthPx);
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

  // 4. Add click-to-zoom and aria-label automatically to .fg figure containers.
  body = body.replace(/<div\b([^>]*?\bclass="[^"]*\bfg\b[^"]*"[^>]*)>([\s\S]*?)<\/div>/gi, (_full, attrs: string, inner: string) => {
    let nextAttrs = attrs;
    if (!/\bdata-zoom\b/i.test(nextAttrs)) nextAttrs += ' data-zoom=""';
    if (!/\btabindex\s*=/i.test(nextAttrs)) nextAttrs += ' tabindex="0"';
    if (!/\brole\s*=/i.test(nextAttrs)) nextAttrs += ' role="button"';
    if (!/\baria-label\s*=/i.test(nextAttrs)) {
      const altMatch = /\balt="([^"]+)"/i.exec(inner);
      const labelVal = altMatch?.[1] ? `放大檢視：${unescHtml(altMatch[1])}` : "放大檢視圖表";
      nextAttrs += ` aria-label="${escHtml(labelVal)}"`;
    }
    return `<div${nextAttrs}>${inner}</div>`;
  });

  // 5. Typeset offline math with KaTeX (subsets WOFF2 fonts to only what is used).
  body = typesetHtml(body);
  const katexStyle = mathCss(body);
  const hasMath = katexStyle.length > 0;

  // 6. Editorial & structural checks (warnings, promoted to errors under --strict).
  const h1Match = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(body);
  const title = h1Match ? stripTags(h1Match[1] ?? "") : "Botling 報告";
  if (!h1Match) addWarn("no <h1> title");

  const verdictMatch = /<section\b[^>]*class="[^"]*\bverdict\b[^"]*"[^>]*>[\s\S]*?<\/section>/i.exec(body);
  const verdictHtml = verdictMatch?.[0] ?? "";
  if (!verdictHtml) {
    addWarn('no verdict card (<section class="verdict">)');
  } else {
    const vlineRaw = /<p\b[^>]*class="[^"]*\bvline\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(verdictHtml)?.[1] ?? "";
    const first = stripTags(vlineRaw);
    if (!first) {
      addWarn("verdict card has no .vline (the one-sentence answer)");
    } else {
      if (/^(本報告|本文|為了|We (ran|did|looked)|This (report|page))/i.test(first)) {
        addWarn(`verdict opens with background, not the answer: "${first.slice(0, 24)}…"`);
      }
      const vUnits = cjkUnits(first);
      if (vUnits > 80) {
        addWarn(`verdict .vline is longer than ~80 CJK chars (~${Math.round(vUnits)} units); tighten the opening sentence`);
      }
    }
    if (!/\bclass="[^"]*\bvimpact\b/.test(verdictHtml)) addWarn("verdict card has no impact line (.vimpact)");
    const riskCount = [...verdictHtml.matchAll(/\bclass="[^"]*\bvrisk\b/g)].length;
    if (riskCount === 0) addWarn("verdict card has no biggest-risk line (.vrisk)");
    else if (riskCount > 2) addWarn(`verdict card has ${riskCount} .vrisk items (max 2)`);
    if (!/\bclass="[^"]*\bplan\b/.test(verdictHtml)) addWarn("verdict card has no next steps (.plan)");
  }

  if (!/<section\b[^>]*class="[^"]*\basks\b/i.test(body)) {
    addWarn('no asks section (<section class="asks">; write "不需要你處理。" when there is nothing to decide)');
  }

  const detailsRanges = [...body.matchAll(/<details\b[^>]*class="[^"]*\bmore\b[^"]*"[\s\S]*?<\/details>/gi)].map(
    (m) => [m.index ?? 0, (m.index ?? 0) + m[0].length] as const,
  );
  const inDetails = (idx: number) => detailsRanges.some(([a, b]) => idx >= a && idx < b);

  for (const m of body.matchAll(/<section\b[^>]*class="[^"]*\bsec\b[^"]*"[^>]*>[\s\S]*?<\/section>/gi)) {
    if (inDetails(m.index ?? 0)) continue;
    const kicker = stripTags(/class="[^"]*\bkicker\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(m[0])?.[1] ?? "");
    const h2 = stripTags(/<h2[^>]*>([\s\S]*?)<\/h2>/i.exec(m[0])?.[1] ?? "");
    if (!h2) {
      addWarn(`a section has no takeaway headline (<h2>), kicker "${kicker}"`);
    } else {
      if (kicker && h2 === kicker) addWarn(`headline is only the topic: "${h2}"`);
      if (cjkUnits(h2) > 48) addWarn(`headline longer than ~48 units: "${h2.slice(0, 24)}…"`);
    }
  }

  // Hand-written <svg> check: allow SVGs generated by Botling's native diagram tool only.
  for (const m of body.matchAll(/<svg\b[^>]*>/gi)) {
    if (!/\bdata-botling-diagram="(flowchart|sequence)"/i.test(m[0])) {
      addWarn("hand-written <svg> found: use matplotlib (mkfig.py) for charts or --diagram for flowcharts/sequence diagrams");
      break;
    }
  }

  // Image alt & light/dark pair checks.
  for (const m of body.matchAll(/<img\b[^>]*>/gi)) {
    if (!/\balt="[^"]+"/i.test(m[0])) addWarn("an <img> has no alt text");
  }
  const figBlocks = [...body.matchAll(/<div\b[^>]*class="[^"]*\bfg\b[^"]*"[^>]*>[\s\S]*?<\/div>/gi)];
  if (figBlocks.length > 8) addWarn(`${figBlocks.length} charts (max 8)`);
  for (const f of figBlocks) {
    if (!/\bclass="[^"]*\bfg-l\b/.test(f[0]) || !/\bclass="[^"]*\bfg-d\b/.test(f[0])) {
      addWarn("a chart lacks its light (.fg-l) or dark (.fg-d) copy");
    }
  }

  // Max 1 KPI row per page.
  const kpiRows = [...body.matchAll(/\bclass="[^"]*\bblk-kpi\b/g)].length;
  if (kpiRows > 1) addWarn(`${kpiRows} KPI rows (.blk-kpi) on the page (max 1)`);

  // Main-body tables (symbol-only capability matrix is allowed), callouts, and bullet lists.
  let mainTables = 0;
  for (const m of body.matchAll(/<table\b[\s\S]*?<\/table>/gi)) {
    if (inDetails(m.index ?? 0)) continue;
    if (!isSymbolOnlyMatrix(m[0])) mainTables += 1;
  }
  if (mainTables > 0) {
    addWarn(`${mainTables} numeric/prose table(s) in the main part: turn it into a chart, keep only a symbol capability matrix (●○◐), or move it into <details class="more">`);
  }

  let mainCallouts = 0;
  for (const m of body.matchAll(/\bclass="[^"]*\bblk-callout\b/g)) {
    if (!inDetails(m.index ?? 0)) mainCallouts += 1;
  }
  if (mainCallouts > 1) addWarn(`${mainCallouts} callouts in the main part (max 1)`);

  for (const m of body.matchAll(/<ul\b[^>]*>[\s\S]*?<\/ul>/gi)) {
    if (!inDetails(m.index ?? 0) && (m[0].match(/<li\b/gi) ?? []).length > 3) {
      addWarn("a bullet list in the main part has more than 3 items");
    }
  }

  // Acronyms used in verdict card: ignore whitelist, accept glossary <dt> or bracket def anywhere (including inside verdict).
  if (verdictHtml) {
    const dtTerms = [...body.matchAll(/<dt[^>]*>([\s\S]*?)<\/dt>/gi)]
      .map((m) => stripTags(m[1] ?? ""))
      .join(" ");
    const glossaryDefs = new Set(dtTerms.match(/\b[A-Z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*\b|\b[A-Z]{2,}\b/g) ?? []);
    const fullPlain = stripTags(
      body
        .replace(/<svg\b[\s\S]*?<\/svg>/gi, " ")
        .replace(/<code\b[\s\S]*?<\/code>/gi, " ")
        .replace(/<pre\b[\s\S]*?<\/pre>/gi, " "),
    );
    const verdictPlain = stripTags(
      verdictHtml
        .replace(/<code\b[\s\S]*?<\/code>/gi, " ")
        .replace(/<pre\b[\s\S]*?<\/pre>/gi, " "),
    );
    const checkedTokens = new Set<string>();
    for (const m of verdictPlain.matchAll(/\b([A-Z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z]{2,})\b/g)) {
      const tok = m[1] ?? "";
      const idx = m.index ?? 0;
      if (!tok || checkedTokens.has(tok)) continue;
      if (/\d/.test(verdictPlain[idx - 1] ?? "")) continue; // e.g. 40KB, 12MS
      checkedTokens.add(tok);
      if (isWhitelistedAcronym(tok) || glossaryDefs.has(tok)) continue;
      if (hasBracketDefinition(fullPlain, tok)) continue;
      addWarn(`"${tok}" is used in the verdict card without a definition (glossary entry or "白話說明（${tok}）")`);
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      title,
      errors,
      warnings,
      stats: { bytes: 0, figures: figBlocks.length || figureImgCount, diagrams: diagramCount, hasMath },
    };
  }

  // 7. Assemble final self-contained HTML inside shell.html.
  const lightboxTag = /\bdata-zoom\b/.test(body) ? `<script>${LIGHTBOX_JS}</script>` : "";
  let out = shellHtml
    .replace("{{TITLE}}", () => escHtml(title))
    .replace("/*KATEX_CSS*/", () => katexStyle)
    .replace("{{BODY}}", () => body);
  if (out.includes("<!--LIGHTBOX_SCRIPT-->")) {
    out = out.replace("<!--LIGHTBOX_SCRIPT-->", () => lightboxTag);
  } else if (lightboxTag) {
    out = `${out}\n${lightboxTag}\n`;
  }

  const outBytes = Buffer.byteLength(out, "utf8");
  if (outBytes > 2.5 * 1024 * 1024) {
    addWarn(`assembled HTML is ${(outBytes / 1024 / 1024).toFixed(1)} MB (> 2.5 MB); ensure mkfig.py uses 144 dpi + PNG quantization`);
  }

  const strictFailed = Boolean(opts.strict && warnings.length > 0);
  if (strictFailed) {
    addErr(`--strict failed with ${warnings.length} warning(s)`);
  }

  return {
    ok: !strictFailed,
    html: out,
    title,
    errors,
    warnings,
    stats: { bytes: outBytes, figures: figBlocks.length || figureImgCount, diagrams: diagramCount, hasMath },
  };
}
