// The Markdown report (report.md and its cards) drawn as a reply in the chat is: the chat's own Markdown (Web/src/markdown.ts,
// with its CJK bold rule, chips and tables) and its CSS, and each card where its line is, with the chat's html_render
// defaults (theme variables, light and dark). It goes in the same frame as report.html (report-frame.ts): one document,
// cleaned by the same rules, under the same policy (no script but the frame's own measurer). A card is not a frame of its
// own there, but a declarative shadow root: its styles stay its own and it is as tall as what it holds. Math is the chat's
// too (ccb-latex's delimiters), typeset here, before the frame: KaTeX's markup and its stylesheet, with the fonts the
// formulas use inline, are plain HTML and CSS the policy already allows (style-src 'unsafe-inline', font-src data:).
import katex from "katex";
import type MarkdownIt from "markdown-it";
import { mathPlugin } from "../../ccb-latex/src/math";
import { mathCss } from "../../../src/chat-visual/lib/math";
import { createMarkdown } from "../../../../Web/src/markdown";
import { HTML_RENDER_BASE_STYLE } from "../../../src/contract/html-render-style";
import chatPage from "../../../../Web/src/chat/01-page-and-messages.css";
import chatCards from "../../../../Web/src/chat/06-markdown-cards.css";
import tokens from "tickets-theme";
import { CARD_NAME, reportRules } from "../../../plugin-sdk/tickets/report-md";
import { type ReportMarks, cleanDocument, markStyle, reportDocument, reportHead } from "./report-frame";
import { declarationOf, frameTokens, pickRules, scopeCardCss } from "./report-css";

const escape = (text: string) => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
const MISSING = "無法載入這個視覺內容";

/**
 * One formula, typeset as the chat does (ccb-latex `renderMath`: HTML and MathML, `trust: false`, so no `\href`,
 * `\htmlId`, `\htmlStyle` or `\includegraphics` adds a link, id, style or picture). TeX KaTeX cannot typeset shows as
 * its source, in the chat's error colour, and the rest of the report is drawn.
 */
function typeset(tex: string, display: boolean) {
  let html: string;
  try {
    html = katex.renderToString(tex, { displayMode: display, throwOnError: true, output: "htmlAndMathml", strict: "ignore", trust: false });
  } catch (error) {
    const reason = String((error as Error | null)?.message ?? error).replace(/^KaTeX parse error: /, "");
    html = `<span class="katex-error" title="${escape(reason)}">${escape(tex)}</span>`;
  }
  return display ? `<div class="math-display">${html}</div>` : `<span class="math-inline">${html}</span>`;
}

let md: MarkdownIt | null = null;
function markdown() {
  if (md) return md;
  // The chat's math rules (ccb-latex): `$…$`, `\(…\)`, `$$…$$`, `\[…\]`; code, prices and `\$` stay text.
  md = reportRules(createMarkdown()).use(mathPlugin);
  const rules = md.renderer.rules;
  rules.math_inline = (tokens, index) => typeset(tokens[index]!.content, false);
  rules.math_display = (tokens, index) => typeset(tokens[index]!.content, true);
  // A details block with an id is its own section: the id goes on <details>, whose <summary> titles it.
  rules.report_section_open = (tokens, index) => {
    const meta = tokens[index]!.meta as { id: string; details?: boolean };
    return meta.details ? "" : `<section id="${escape(meta.id)}" class="report-section">\n`;
  };
  rules.report_section_close = (tokens, index) => {
    for (let at = index - 1; at >= 0; at--) {
      const token = tokens[at]!;
      if (token.type === "report_section_open" && (token.meta as { id: string }).id === (tokens[index]!.meta as { id: string }).id) {
        return (token.meta as { details?: boolean }).details ? "" : "</section>\n";
      }
    }
    return "</section>\n";
  };
  rules.report_details_open = (tokens, index) => {
    const { id, summary } = tokens[index]!.meta as { id: string | null; summary: string };
    return `<details class="report-details"${id ? ` id="${escape(id)}"` : ""}><summary>${escape(summary || "更多內容")}</summary>\n`;
  };
  rules.report_details_close = () => "</details>\n";
  rules.report_card = (tokens, index) => {
    const token = tokens[index]!;
    const name = (token.meta as { name: string | null }).name;
    return name ? `<div class="report-card" data-card="${escape(name)}"></div>\n`
      : `<p class="report-card-missing" data-path="${escape(token.content)}"></p>\n`;
  };
  return md;
}

/** report.md as the chat's Markdown draws it, with section wrappers and an empty slot for each card. */
export function renderReportMd(text: string) {
  return markdown().render(text);
}

let pageCss: string | null = null;
/** The frame's own CSS: the app's tokens, the chat's text and Markdown rules, and the report's few parts. */
export function reportMdCss() {
  if (pageCss !== null) return pageCss;
  const font = declarationOf(chatPage, "body", "font") ?? "15px/1.65 -apple-system, \"PingFang TC\", \"Noto Sans TC\", sans-serif";
  pageCss = frameTokens(tokens)
    + ":root{color-scheme:dark}@media (prefers-color-scheme: light){:root{color-scheme:light}}"
    + "*{box-sizing:border-box}"
    // The panel's inset (its 「報告」 head's) is the report's: no side padding and no centred column of its own.
    + `html{background:var(--bubble)}body{margin:0;padding:10px 0 32px;color:var(--text);font:${font};`
    + "-webkit-font-smoothing:antialiased;overflow-wrap:anywhere}"
    + "main.report-md{margin:0}"
    + pickRules([chatPage, chatCards], [".markdown", ".chip", ".media", ".math-display", ".katex", ".katex-error"])
    + ".chip{cursor:default}"
    // Space before each section after the first, as between two paragraphs of a reply plus a little.
    + ".report-section{scroll-margin-top:10px}.markdown > .report-section ~ .report-section{margin-top:18px}"
    + ".report-section > :first-child{margin-top:0}.report-section > :last-child{margin-bottom:0}"
    // Cards sit in the text column as the chat's html_render cards: no frame of their own.
    + ".report-card{display:block;margin:10px 0 14px;min-width:0;contain:paint}"
    + ".report-card-missing{display:flex;align-items:center;gap:6px;margin:10px 0;padding:10px 12px;font-size:12.5px;"
    + "color:var(--muted);border:1px solid var(--line);border-radius:12px}.report-card-missing svg{flex:none}"
    + ".report-details{margin:0 0 10px;border:1px solid var(--line);border-radius:12px;padding:0 14px}"
    + ".report-details > summary{cursor:pointer;padding:8px 0;color:var(--muted);font-size:13.5px;font-weight:600}"
    + ".report-details[open] > summary{margin-bottom:6px;border-bottom:1px solid var(--line)}"
    + ".report-details > :last-child{margin-bottom:10px}";
  return pageCss;
}

/** What report.html sits on in a view of its own (report-page.ts), as it does on the tab's panel; its own styles win. */
export const reportBackdropCss = () => frameTokens(tokens) + ":root{color-scheme:dark}@media (prefers-color-scheme: light){:root{color-scheme:light}}"
  + "html{background:var(--bubble);color:var(--text)}";

/** report.html's document on that backdrop: first in the head, so the report's own styles win. */
export const htmlReportDocument = (html: string, marks: ReportMarks = []) =>
  reportDocument(html, marks).replace("<head>", `<head><style>${reportBackdropCss()}</style>`);

/** Inside each card's shadow root: the chat card's defaults (scoped like the card's own CSS), then the card's. */
const CARD_BASE = scopeCardCss(HTML_RENDER_BASE_STYLE) + "\n.card-html{display:block}";

function warning(doc: Document) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(ns, "svg");
  for (const [key, value] of [["viewBox", "0 0 16 16"], ["width", "14"], ["height", "14"], ["aria-hidden", "true"]]) svg.setAttribute(key!, value!);
  const path = doc.createElementNS(ns, "path");
  for (const [key, value] of [["d", "M8 2.5l6 11H2l6-11zM8 6.5v3.5M8 12h.01"], ["fill", "none"], ["stroke", "currentColor"],
    ["stroke-width", "1.5"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"]]) path.setAttribute(key!, value!);
  svg.append(path);
  return svg;
}

function missingNote(doc: Document, path: string, note = doc.createElement("p")) {
  note.className = "report-card-missing";
  note.removeAttribute("data-path");
  note.setAttribute("role", "note");
  const text = doc.createElement("span");
  text.textContent = `${path}：${MISSING}`;
  note.replaceChildren(warning(doc), text);
  return note;
}

/** A card's document, cleaned as the report is, as a declarative shadow root for `doc`. */
function cardRoot(doc: Document, html: string) {
  const card = new DOMParser().parseFromString(html, "text/html");
  cleanDocument(card);
  // Its text would be written out as read, and read back it runs to the end of the frame's document.
  for (const plain of card.querySelectorAll("plaintext")) plain.remove();
  const styles = [...card.querySelectorAll("style")].map(style => {
    style.remove();
    return scopeCardCss(style.textContent ?? "");
  });
  const template = doc.createElement("template");
  template.setAttribute("shadowrootmode", "open");
  const style = doc.createElement("style");
  style.textContent = [CARD_BASE, ...styles].join("\n");
  const root = doc.createElement("div");
  const body = doc.createElement("div");
  for (const [box, from, name] of [[root, card.documentElement, "card-html"], [body, card.body, "card-body"]] as const) {
    box.className = name;
    const own = from.getAttribute("class");
    if (own) box.className += " " + own;
    const inline = from.getAttribute("style");
    if (inline) box.setAttribute("style", inline);
  }
  body.append(...[...card.body.childNodes].map(node => doc.importNode(node, true)));
  root.append(body);
  template.content.append(style, root);
  return template;
}

/** The whole frame document of a Markdown report; `cards` holds each placed card's text (missing: null or absent). */
export function reportMdDocument(text: string, cards: ReadonlyMap<string, string | null>, marks: ReportMarks = []) {
  const doc = new DOMParser().parseFromString(
    `<!doctype html><html><head></head><body><main class="markdown report-md">${renderReportMd(text)}</main></body></html>`, "text/html");
  cleanDocument(doc);
  // The chat's link chips open a URL there; here nothing opens, so they are words in a chip.
  for (const link of doc.querySelectorAll("a.chip")) link.removeAttribute("href");
  for (const note of doc.querySelectorAll<HTMLParagraphElement>("p.report-card-missing")) missingNote(doc, note.dataset.path ?? "", note);
  for (const slot of doc.querySelectorAll<HTMLElement>(".report-card")) {
    const name = slot.dataset.card ?? "";
    const html = CARD_NAME.test(name) ? cards.get(name) : null;
    // The shadow host is a box inside the slot, whose `contain: paint` holds whatever the card's CSS does to its host.
    if (html) {
      const root = doc.createElement("div");
      root.className = "report-card-root";
      root.append(cardRoot(doc, html));
      slot.append(root);
    } else slot.replaceWith(missingNote(doc, `cards/${name}.html`));
  }
  const body = doc.body.outerHTML;
  // KaTeX's rules and the fonts the formulas reach (woff2 as data: URLs), once, and only in a report that has math.
  const math = mathCss(body);
  return `<!doctype html><html lang="zh-Hant"><head>${reportHead()}<style>${reportMdCss()}</style>`
    + `${math ? `<style data-report-math>${math}</style>` : ""}${markStyle(marks)}</head>${body}</html>`;
}

/** A Markdown report as the host sends it (store.ts `ReportMd`). */
export type ReportMdReply = { format: "md"; md: string; cards: { name: string; hash: string | null }[] };
export const isReportMd = (value: unknown): value is ReportMdReply =>
  typeof value === "object" && value !== null && (value as { format?: unknown }).format === "md";

const fromBase64 = (text: string) => new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(text), char => char.charCodeAt(0)));

/**
 * The cards a tab holds, by ticket and name: a card is asked for again only when its hash changes. Each ticket's drawn
 * report.md (`renderReportMd`) is kept beside them, by its text, so a poll of an unchanged report typesets nothing again.
 */
export type CardCache = Map<string, { hash: string; html: string }>;

/**
 * A loaded report: `key` changes when anything drawn changes; `source` is the HTML the chips take section titles from
 * (qa.ts `sectionTitles`); `srcdoc(marks)` is the frame's document.
 */
export type LoadedReport = { key: string; source: string; srcdoc: (marks: ReportMarks) => string | undefined };

/** Reads the ticket's report (`report`, then `reportCard` for each new or changed card) and makes it ready to draw. */
export async function loadReport(call: (method: string, input: object) => Promise<unknown>, id: string, cache: CardCache): Promise<LoadedReport | null> {
  const reply = await call("report", { id });
  if (reply === null || reply === undefined) return null;
  if (typeof reply === "string") return { key: "html\0" + reply, source: reply, srcdoc: marks => htmlReportDocument(reply, marks) };
  if (!isReportMd(reply)) throw new Error("Unknown report.");
  const text = fromBase64(reply.md);
  // The host names valid cards only (store.ts `reportCards`), and its `reportCard` checks the name again.
  const cards = new Map<string, string | null>(await Promise.all(reply.cards.map(async ({ name, hash }) => {
    const key = id + "/" + name, kept = cache.get(key);
    if (hash === null) { cache.delete(key); return [name, null] as const; }
    if (kept?.hash === hash) return [name, kept.html] as const;
    const body = await call("reportCard", { id, name });
    const html = typeof body === "string" ? fromBase64(body) : null;
    if (html !== null) cache.set(key, { hash, html });
    return [name, html] as const;
  })));
  const drawn = id + "\0report", last = cache.get(drawn);
  const source = last?.hash === text ? last.html : renderReportMd(text);
  cache.set(drawn, { hash: text, html: source });
  return {
    key: "md\0" + JSON.stringify([text, reply.cards, [...cards.values()].map(html => html !== null)]),
    source,
    srcdoc: marks => reportMdDocument(text, cards, marks),
  };
}
