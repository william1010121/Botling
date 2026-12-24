// The sections of `report.md` as `ticket.mjs report` records them (Node): the same ids and titles the tab draws
// (report-md.ts), and a hash of each section's own lines (whitespace runs count as one space) and of the card files placed
// on them, so changing a card marks its section changed. A nested section's lines count for it, not for the one around it.
import { createHash } from "node:crypto";
import type MarkdownIt from "markdown-it";
import type { ParsedSection } from "./sections";
import { reportRules, reportStructure } from "./report-md";

/** The block structure only: the chat's own options (Web/src/markdown.ts), whose inline rules do not move blocks. */
const parser = () => {
  // Required here, not imported: botlingd loads this file at start-up and markdown-it only when a report is read.
  // The bundlers still put it inside botlingd and ticket.mjs, and run it on this first call.
  // The package path, not "markdown-it": desktop/tsconfig.json maps that name to its type declarations, and the bundler follows it.
  const { default: Parser } = require("markdown-it/index.mjs") as { default: typeof MarkdownIt };
  return reportRules(new Parser({ html: false, linkify: false, breaks: true, typographer: false }));
};
let md: MarkdownIt | null = null;

/** The text as markdown-it reads it (core `normalize`), so its line numbers index these lines. */
export const normalizeMd = (text: string) => text.replace(/\r\n?/g, "\n").replace(/\0/g, "�");

/** Every card file the report places (valid names, each once, in order). */
export function reportCards(text: string) {
  return reportStructure(md ??= parser(), normalizeMd(text)).cards;
}

/** `card(name)`: the card file's text, or null when it is missing. */
export function reportMdSections(text: string, card: (name: string) => string | null): ParsedSection[] {
  const source = normalizeMd(text);
  const lines = source.split("\n");
  const { sections } = reportStructure(md ??= parser(), source);
  const seen = new Set<string>();
  const result: ParsedSection[] = [];
  for (const section of sections) {
    if (seen.has(section.id)) continue;
    seen.add(section.id);
    const own = section.lines.map(([from, to]) => lines.slice(from, to).join("\n")).join("\n");
    const hash = createHash("sha256").update(own.replace(/\s+/g, " ").trim());
    for (const name of section.cards) {
      const body = card(name);
      hash.update("\0card:" + name + "\0" + (body === null ? "missing" : createHash("sha256").update(body).digest("hex")));
    }
    result.push({ id: section.id, title: (section.title || section.id).slice(0, 120), hash: hash.digest("hex").slice(0, 16) });
  }
  return result;
}
