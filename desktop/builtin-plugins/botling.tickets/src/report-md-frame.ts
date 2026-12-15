// The Markdown report (report.md and its cards) drawn as a reply in the chat is: the chat's own Markdown (Web/src/markdown.ts,
// with its CJK bold rule, chips and tables) and its CSS, and each card where its line is, with the chat's html_render
// defaults (theme variables, light and dark). It goes in the same scriptless frame as report.html (report-frame.ts): one
// document, cleaned by the same rules, under the same policy. A card cannot be a frame of its own there (no script could
// size it), so each is a declarative shadow root: its styles stay its own and it is as tall as what it holds.
import type MarkdownIt from "markdown-it";
import { createMarkdown } from "../../../../Web/src/markdown";
import { HTML_RENDER_BASE_STYLE } from "../../../src/contract/html-render-style";
import chatPage from "../../../../Web/src/chat/01-page-and-messages.css";
import chatCards from "../../../../Web/src/chat/06-markdown-cards.css";
import tokens from "tickets-theme";
import { CARD_NAME, reportRules } from "./report-md";
import { CSP, type ReportMarks, cleanDocument, markStyle } from "./report-frame";
import { declarationOf, frameTokens, pickRules, scopeCardCss } from "./report-css";

const escape = (text: string) => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
const MISSING = "無法載入這個視覺內容";

let md: MarkdownIt | null = null;
function markdown() {
  if (md) return md;
  md = reportRules(createMarkdown());
  const rules = md.renderer.rules;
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
    + pickRules([chatPage, chatCards], [".markdown", ".chip", ".media"])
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
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${reportMdCss()}</style>${markStyle(marks)}</head>${doc.body.outerHTML}</html>`;
}

/** A Markdown report as the host sends it (store.ts `ReportMd`). */
export type ReportMdReply = { format: "md"; md: string; cards: { name: string; hash: string | null }[] };
export const isReportMd = (value: unknown): value is ReportMdReply =>
  typeof value === "object" && value !== null && (value as { format?: unknown }).format === "md";

const fromBase64 = (text: string) => new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(text), char => char.charCodeAt(0)));

/** The cards a tab holds, by ticket and name: a card is asked for again only when its hash changes. */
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
  if (typeof reply === "string") return { key: "html\0" + reply, source: reply, srcdoc: () => undefined };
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
  const source = renderReportMd(text);
  return {
    key: "md\0" + JSON.stringify([text, reply.cards, [...cards.values()].map(html => html !== null)]),
    source,
    srcdoc: marks => reportMdDocument(text, cards, marks),
  };
}
