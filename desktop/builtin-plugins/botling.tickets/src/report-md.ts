// The Markdown report (`report.md`): how its card lines, section ids and 細節 blocks are read. One set of markdown-it rules
// for the CLI (`report` hashes the sections), the host (which cards to send) and the tab (which draws it with the chat's own
// Markdown, Web/src/markdown.ts), so all three see the same structure. No DOM and no Node here.
//
//   <render file="cards/s3-cer.html"/>          a card: a line of its own, like the chat's `<render id="…"/>` line
//   ## 標題 {#s3}                              a section: a heading ending in `{#id}`; it runs to the next heading of its
//                                              level or higher (or the end of the block it is in)
//   <details id="details">                     a folded block (id optional: with one it is a section, titled by its summary)
//   <summary>細節</summary>                     (the summary may also be on the `<details>` line)
//   …Markdown…
//   </details>
//
// Inside a fenced code block, a list or a quote none of these count, as in the chat.
import type MarkdownIt from "markdown-it";
import type StateBlock from "markdown-it/lib/rules_block/state_block.mjs";
import type StateCore from "markdown-it/lib/rules_core/state_core.mjs";
import type Token from "markdown-it/lib/token.mjs";
import { SECTION_ID } from "./model";

/** A card file's name in a card line: `cards/<name>.html`. */
export const CARD_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** report.md itself (its base64 must fit one plugin call reply, with room for its headers). */
export const REPORT_MD_LIMIT = 128 * 1024;
/** One card file, as the chat's html_render document limit. */
export const CARD_LIMIT = 128 * 1024;
/** report.md and the cards it places, together. */
export const REPORT_TOTAL_LIMIT = 512 * 1024;
/** Different card files one report may place. */
export const CARD_COUNT_LIMIT = 60;

const cardLine = /^<render[ \t]+file[ \t]*=[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)')[ \t]*\/?>[ \t]*$/;
const detailsOpen = /^<details(?:[ \t]+id[ \t]*=[ \t]*"([^"\r\n]*)")?(?:[ \t]+open)?[ \t]*>[ \t]*(?:<summary>(.*)<\/summary>)?[ \t]*$/;
const summaryLine = /^<summary>(.*)<\/summary>[ \t]*$/;
const detailsClose = /^<\/details>[ \t]*$/;
const headingId = /[ \t]*\{#([^}\s]*)\}[ \t]*$/;
const SUMMARY_LIMIT = 120;

/** The card a card line names (`cards/x.html` → `x`), or null when the path is not one. */
export function cardName(path: string) {
  const match = /^cards\/([^/]*)\.html$/.exec(path);
  return match && CARD_NAME.test(match[1]!) ? match[1]! : null;
}

const lineText = (state: StateBlock, line: number) => state.src.slice(state.bMarks[line]! + state.tShift[line]!, state.eMarks[line]);
const indented = (state: StateBlock, line: number) => state.sCount[line]! - state.blkIndent >= 4;

function cardRule(state: StateBlock, line: number, _end: number, silent: boolean) {
  if (indented(state, line)) return false;
  const match = cardLine.exec(lineText(state, line));
  if (!match) return false;
  if (silent) return true;
  if (state.parentType === "blockquote" || state.parentType === "list") return false;
  const token = state.push("report_card", "", 0);
  token.map = [line, line + 1];
  token.content = match[1] ?? match[2] ?? "";
  token.meta = { name: cardName(token.content) };
  state.line = line + 1;
  return true;
}

function detailsRule(state: StateBlock, start: number, end: number, silent: boolean) {
  if (indented(state, start) || state.parentType === "blockquote" || state.parentType === "list") return false;
  const open = detailsOpen.exec(lineText(state, start));
  if (!open) return false;
  // The matching close line, counting nested blocks; none: the line is a paragraph.
  let depth = 1, close = -1;
  for (let line = start + 1; line < end; line++) {
    if (state.sCount[line]! < state.blkIndent) break;
    const text = lineText(state, line);
    if (detailsOpen.test(text)) depth++;
    else if (detailsClose.test(text) && --depth === 0) { close = line; break; }
  }
  if (close < 0) return false;
  if (silent) return true;
  let inner = start + 1, summary = open[2];
  const next = inner < close ? summaryLine.exec(lineText(state, inner)) : null;
  if (summary === undefined && next) { summary = next[1]; inner++; }
  const id = open[1] !== undefined && SECTION_ID.test(open[1]) ? open[1] : null;
  const token = state.push("report_details_open", "details", 1);
  token.map = [start, close + 1];
  token.meta = { id, summary: (summary ?? "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim().slice(0, SUMMARY_LIMIT) };
  const oldParent = state.parentType, oldMax = state.lineMax;
  state.parentType = "report_details" as typeof state.parentType;
  state.lineMax = close;
  state.md.block.tokenize(state, inner, close);
  state.parentType = oldParent;
  state.lineMax = oldMax;
  const shut = state.push("report_details_close", "details", -1);
  shut.map = [close, close + 1];
  state.line = close + 1;
  return true;
}

type Open = { id: string; level: number; token: Token };

/**
 * Wraps each section in `report_section_open` / `report_section_close` (meta: id, title) and takes the `{#id}` off its
 * heading. Only headings directly in the report or in a 細節 block count; a section ends at the next heading of its level
 * or higher in the same block, at the block's end, or at the end. A details block with an id is a section of its own,
 * nested in whatever section it sits in.
 */
function sectionRule(state: StateCore) {
  const out: Token[] = [];
  const frames: { level: number; open: Open[] }[] = [{ level: 0, open: [] }];
  const close = (frame: { open: Open[] }, level: number, at: number) => {
    while (frame.open.length && frame.open.at(-1)!.level >= level) {
      const section = frame.open.pop()!;
      const token = new state.Token("report_section_close", "section", -1);
      token.meta = { id: section.id };
      token.map = [at, at];
      section.token.map = [section.token.map![0], at];
      out.push(token);
    }
  };
  const tokens = state.tokens;
  const lineCount = state.src.split("\n").length;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    const frame = frames.at(-1)!;
    if (token.type === "report_details_close") close(frame, 0, token.map![0]);
    if (token.type === "report_details_close" && frames.length > 1) {
      frames.pop();
      out.push(token);
      const outer = frames.at(-1)!;
      const own = outer.open.at(-1);
      if (own?.level === Infinity) close(outer, Infinity, token.map![1]);
      continue;
    }
    if (token.type === "heading_open" && token.level === frame.level) {
      const inline = tokens[index + 1];
      const level = Number(token.tag.slice(1));
      const match = inline?.type === "inline" ? headingId.exec(inline.content) : null;
      const id = match && SECTION_ID.test(match[1]!) ? match[1]! : null;
      close(frame, level, token.map![0]);
      if (inline && match) {
        inline.content = inline.content.slice(0, match.index);
        const last = inline.children?.at(-1);
        if (last?.type === "text") {
          const tail = headingId.exec(last.content);
          if (tail) last.content = last.content.slice(0, tail.index);
        }
      }
      if (id) {
        const open = new state.Token("report_section_open", "section", 1);
        open.map = [token.map![0], lineCount];
        open.meta = { id, title: inline ? plainText(inline) : "" };
        out.push(open);
        frame.open.push({ id, level, token: open });
      }
    }
    if (token.type === "report_details_open") {
      const { id, summary } = token.meta as { id: string | null; summary: string };
      if (id) {
        // A details section: closed with its block (level Infinity: no heading inside closes it).
        const open = new state.Token("report_section_open", "section", 1);
        open.map = [token.map![0], token.map![1]];
        open.meta = { id, title: summary, details: true };
        out.push(open);
        frame.open.push({ id, level: Infinity, token: open });
      }
      out.push(token);
      frames.push({ level: token.level + 1, open: [] });
      continue;
    }
    out.push(token);
  }
  while (frames.length) close(frames.pop()!, 0, lineCount);
  state.tokens = out;
}

/** A heading's text as the tab shows it (code, emphasis and links reduced to their words). */
function plainText(inline: Token) {
  const words = (inline.children ?? []).map(child => child.type === "text" || child.type === "code_inline" ? child.content
    : child.type === "softbreak" || child.type === "hardbreak" ? " " : child.type === "image" ? child.content : "").join("");
  return words.replace(/\s+/g, " ").trim();
}

/** Adds the report's rules to a markdown-it instance (the chat's, in the tab; a plain one in the CLI and the host). */
export function reportRules(md: MarkdownIt) {
  const alt = ["paragraph", "reference", "blockquote", "list"];
  md.block.ruler.before("paragraph", "report_card", cardRule, { alt });
  md.block.ruler.before("paragraph", "report_details", detailsRule, { alt });
  md.core.ruler.push("report_sections", sectionRule);
  return md;
}

export type MdSection = {
  id: string;
  title: string;
  /** The report's lines that are this section's own (nested sections' lines left out), as [from, to) ranges. */
  lines: [number, number][];
  /** The cards placed on those lines, in order. */
  cards: string[];
};

/** The sections of a parsed report and every card it places (valid names only, each once, in order). */
export function reportStructure(md: MarkdownIt, text: string) {
  const tokens = md.parse(text, {});
  const sections: MdSection[] = [];
  const cards: string[] = [];
  type Range = { section: MdSection; from: number; to: number; nested: [number, number][] };
  const stack: Range[] = [];
  for (const token of tokens) {
    if (token.type === "report_section_open") {
      const { id, title } = token.meta as { id: string; title: string };
      const [from, to] = token.map!;
      stack.at(-1)?.nested.push([from, to]);
      const section: MdSection = { id, title, lines: [], cards: [] };
      sections.push(section);
      stack.push({ section, from, to, nested: [] });
    } else if (token.type === "report_section_close") {
      const range = stack.pop();
      if (!range) continue;
      let at = range.from;
      for (const [from, to] of range.nested) {
        if (from > at) range.section.lines.push([at, from]);
        at = Math.max(at, to);
      }
      if (range.to > at) range.section.lines.push([at, range.to]);
    } else if (token.type === "report_card") {
      const name = (token.meta as { name: string | null }).name;
      if (!name) continue;
      if (!cards.includes(name)) cards.push(name);
      stack.at(-1)?.section.cards.push(name);
    }
  }
  return { sections, cards };
}
