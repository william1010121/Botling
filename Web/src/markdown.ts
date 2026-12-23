import { t } from "./i18n";
import MarkdownIt from "markdown-it";
import { escapeHTML } from "./util";

const videoExtensions = /\.(mp4|mov|m4v|webm)$/i;
const taskPrefix = /^\[([ xX])\] /;

/**
 * Bot replies: markdown. Raw HTML from the bot is shown as text, never run. Links become chips;
 * `![caption](url)` becomes an image or a playing video. Plugins add to it (LaTeX is the
 * ccb-latex plugin); since markdown-it plugins cannot be taken out, unloading one rebuilds it.
 */
export function createMarkdown(): MarkdownIt {
  const md = new MarkdownIt({ html: false, linkify: false, breaks: true, typographer: false });
  cjkFriendlyEmphasis(md);

  // Results and pictures are local files, so file: is allowed; script and data URLs are not
  // (except data: images).
  md.validateLink = (url) => {
    const value = url.trim().toLowerCase();
    if (/^(javascript|vbscript):/.test(value)) return false;
    if (value.startsWith("data:")) return /^data:image\/(png|jpe?g|gif|webp);/.test(value);
    return true;
  };

  // Detect GFM task-list items (`[ ] `, `[x] `, `[X] `) in list items while keeping selectable text intact.
  md.core.ruler.after("inline", "task_lists", (state) => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length - 2; i++) {
      if (tokens[i].type !== "list_item_open") continue;
      if (tokens[i + 1].type !== "paragraph_open" || tokens[i + 2].type !== "inline") continue;
      const inline = tokens[i + 2];
      const match = taskPrefix.exec(inline.content);
      if (!match) continue;
      const first = inline.children?.[0];
      if (!first || first.type !== "text" || !first.content.startsWith(match[0])) continue;
      const checked = match[1].toLowerCase() === "x";
      first.content = first.content.slice(match[0].length);
      inline.content = inline.content.slice(match[0].length);
      tokens[i].attrJoin("class", "md-task");
      tokens[i].attrSet("data-checked", checked ? "true" : "false");
    }
  });

  const defaultListItemOpen = md.renderer.rules.list_item_open;
  md.renderer.rules.list_item_open = (tokens, index, options, env, self) => {
    const rendered = defaultListItemOpen
      ? defaultListItemOpen(tokens, index, options, env, self)
      : self.renderToken(tokens, index, options);
    if (tokens[index].attrGet("data-checked") !== null) {
      return `${rendered}<span class="md-check" aria-hidden="true"></span>`;
    }
    return rendered;
  };

  md.renderer.rules.link_open = (tokens, index) => {
    const href = tokens[index].attrGet("href") ?? "";
    return `<a class="chip" href="#" data-url="${escapeHTML(href)}">`;
  };

  md.renderer.rules.image = (tokens, index, _options, env: MarkdownEnv | undefined) => {
    const token = tokens[index];
    // A linked image is the link's label, not another control inside it.
    // Preserve the enclosing destination; standalone images retain preview access.
    let linked = false;
    for (let i = index - 1; i >= 0; i--) {
      if (tokens[i].type === "link_close") break;
      if (tokens[i].type === "link_open") { linked = true; break; }
    }
    return mediaHTML(token.attrGet("src") ?? "", token.content, !linked, env?.line);
  };

  // A table too wide for one line per row gets column widths from its text, so a short column
  // (a version, a name) is not squeezed to a letter while a long one takes the whole bubble.
  md.renderer.rules.table_open = (tokens, index, options, _env, self) => {
    const rows: string[][] = [];
    let bodyRows = 0;
    let inBody = false;
    for (let i = index + 1; i < tokens.length && tokens[i].type !== "table_close"; i++) {
      const type = tokens[i].type;
      if (type === "tbody_open") inBody = true;
      else if (type === "tbody_close") inBody = false;
      else if (type === "tr_open") {
        rows.push([]);
        if (inBody) bodyRows++;
      } else if (type === "inline") {
        rows[rows.length - 1]?.push(tokens[i].content);
      }
    }
    const colCount = Math.max(0, ...rows.map((row) => row.length));
    const widths = tableColumnWidths(rows);
    const meta = ` data-rows="${bodyRows}" data-cols="${colCount}"`;
    // In a block of its own that scrolls sideways when the table is still too wide (many columns,
    // a long URL), so it never widens the chat column.
    if (!widths) return `<div class="table-scroll"${meta}>${self.renderToken(tokens, index, options)}`;
    const cols = widths.map((width) => `<col style="width: ${width}%">`).join("");
    return `<div class="table-scroll"${meta}><table class="fitted"><colgroup>${cols}</colgroup>\n`;
  };
  md.renderer.rules.table_close = (tokens, index, options, _env, self) => `${self.renderToken(tokens, index, options)}</div>\n`;

  // Annotate fenced code blocks with normalized language and line count for post-render cards.
  const defaultFence = md.renderer.rules.fence;
  md.renderer.rules.fence = (tokens, index, options, env, self) => {
    const token = tokens[index];
    const lang = (token.info.trim().split(/\s+/)[0] ?? "").toLowerCase();
    const raw = token.content;
    const trimmed = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
    const lines = trimmed === "" ? (raw === "" ? 0 : 1) : trimmed.split("\n").length;
    const html = defaultFence
      ? defaultFence(tokens, index, options, env, self)
      : `<pre><code${lang ? ` class="language-${escapeHTML(lang)}"` : ""}>${escapeHTML(raw)}</code></pre>\n`;
    // Markdown-it counts the closing fence in map, and leaves it out of content.
    // This also works for fences inside a list or block quote and for indented backticks inside the data.
    const closed = (lang === "plotly" || lang === "block" || lang === "mermaid") && token.map && token.map[1] - token.map[0] <= 1 + lines
      ? ' data-closed="0"' : "";
    return html.replace(/^<pre\b/, `<pre data-lang="${escapeHTML(lang)}" data-lines="${lines}"${closed}`);
  };

  return md;
}

/** A CJK character, CJK punctuation or a full-width form (East Asian text puts no spaces between words). */
const cjkChar = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3000-\u303F\u30FC\uFF00-\uFFEF]/u;

/**
 * `**說明：**可以空著`: CommonMark does not close the `**` after the full-width `：`, because a run preceded by
 * punctuation must be followed by whitespace or punctuation to close, and Chinese has no spaces. As CJK-friendly
 * renderers do (markdown-cjk-friendly's rule 2c), a run next to punctuation also flanks when the character on its
 * other side is CJK. Past that rule, so does a run whose punctuation is itself CJK or full-width, whatever is on the
 * other side (`**狀態：**EEG`, `EEG**「重點」**`). A run with no CJK character beside it scans exactly as markdown-it's
 * own `scanDelims`. The web-remote page's parser follows the same rule.
 */
function cjkFriendlyEmphasis(md: MarkdownIt): void {
  const { isWhiteSpace, isMdAsciiPunct, isPunctChar } = md.utils;
  const punct = (ch: string) => isMdAsciiPunct(ch.codePointAt(0) ?? 0) || isPunctChar(ch);
  md.inline.State = class extends md.inline.State {
    override scanDelims(start: number, canSplitWord: boolean) {
      const result = super.scanDelims(start, canSplitWord);
      const end = start + result.length;
      // Line start and end count as whitespace, as in markdown-it.
      const last = start > 0 ? [...this.src.slice(Math.max(0, start - 2), start)].pop()! : " ";
      const next = end < this.posMax ? String.fromCodePoint(this.src.codePointAt(end)!) : " ";
      if (!cjkChar.test(last) && !cjkChar.test(next)) return result;
      const lastWhite = isWhiteSpace(last.codePointAt(0)!);
      const nextWhite = isWhiteSpace(next.codePointAt(0)!);
      const lastPunct = punct(last);
      const nextPunct = punct(next);
      const cjk = cjkChar.test(last) || cjkChar.test(next);
      const left = !nextWhite && (!nextPunct || lastWhite || lastPunct || cjk);
      const right = !lastWhite && (!lastPunct || nextWhite || nextPunct || cjk);
      result.can_open = left && (canSplitWord || !right || lastPunct);
      result.can_close = right && (canSplitWord || !left || nextPunct);
      return result;
    }
  };
}

export let md: MarkdownIt = createMarkdown();

export function resetMarkdown(): MarkdownIt {
  md = createMarkdown();
  return md;
}

/** What a render knows about where its text is: `line`, the chat line it belongs to. */
export interface MarkdownEnv { line?: string }

let mediaSource: (url: string, line?: string) => string = (url) => url;

/**
 * Where a picture or video is loaded from. The Swift app loads the page from file://, so a file://
 * URL (or a bare absolute path) loads as it is; a host whose page has an origin of its own (the
 * desktop app's botling-chat://chat) maps local ones to a URL it serves. The element's `data-url`
 * keeps the URL the bot wrote. `line`, the chat line showing it, gives each line's picture a URL of its
 * own. Every line shows the file as it is now (no copy is kept, 2026-12-15); a deleted one becomes
 * 「檔案已刪除」 (media-gone.ts).
 */
export function setMediaSource(source: (url: string, line?: string) => string): void {
  mediaSource = source;
}

export function mediaSrc(url: string, line?: string): string {
  return mediaSource(url, line);
}

export function mediaHTML(src: string, label: string, interactive = true, line?: string): string {
  const url = escapeHTML(src);
  const shown = escapeHTML(mediaSrc(src, line));
  const name = escapeHTML(label);
  if (videoExtensions.test(src.split("?")[0])) {
    return `<video class="media" src="${shown}" ${interactive ? "controls" : ""} preload="metadata" aria-label="${name || escapeHTML(t("markdown.video"))}"></video>`;
  }
  const trigger = interactive ? ` role="button" tabindex="0" aria-haspopup="dialog" aria-label="${name || escapeHTML(t("lightbox.picture"))}" data-url="${url}" data-label="${name}"` : "";
  return `<img class="media"${trigger} src="${shown}" alt="${name}" loading="lazy">`;
}

/** About how many Latin letters fit across a bot bubble at the table's 14px. */
const tableLineUnits = 64;
/** A short column keeps its natural width up to this share of the table. */
const shortColumnShare = 0.4;

/**
 * Column widths in percent for a markdown table (header row first), or null when every row fits
 * on one line and the browser's own sizing is fine. Short columns, smallest first, keep their
 * natural width (at most 40%, and no more than an even split of what is left); the long columns
 * share the rest by length.
 */
export function tableColumnWidths(rows: string[][]): number[] | null {
  const count = Math.max(0, ...rows.map((row) => row.length));
  if (count < 2) return null;
  // The cell's right padding is about two letters.
  const natural = Array.from({ length: count }, (_, column) =>
    Math.max(...rows.map((row) => textUnits(row[column] ?? ""))) + 2);
  if (natural.reduce((sum, units) => sum + units, 0) <= tableLineUnits) return null;
  const shares: number[] = new Array(count).fill(0);
  const open = natural.map((_, column) => column).sort((a, b) => natural[a] - natural[b]);
  let left = 1;
  while (open.length > 1) {
    const share = natural[open[0]] / tableLineUnits;
    if (share > left / open.length) break;
    shares[open[0]] = Math.min(share, shortColumnShare);
    left -= shares[open.shift()!];
  }
  const openUnits = open.reduce((sum, column) => sum + natural[column], 0);
  for (const column of open) shares[column] = (left * natural[column]) / openUnits;
  return shares.map((share) => Math.round(share * 1000) / 10);
}

/** Width of a cell's text in Latin letters: CJK and full-width characters count as two. */
function textUnits(text: string): number {
  let units = 0;
  for (const character of text.replace(/[*_`~]/g, "")) {
    units += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(character) ? 2 : 1;
  }
  return units;
}

export function renderMarkdown(text: string, line?: string): string {
  return md.render(text, line ? ({ line } satisfies MarkdownEnv) : {});
}
