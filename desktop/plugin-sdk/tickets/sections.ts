// The report's sections as `ticket.mjs report` sees them (Node, no DOM): each element with a well-formed `id` that has
// a heading among its direct children (`h1`–`h4` or `summary`; the first one titles it, as the tab tags it in
// report-frame.ts), with that heading's text and a hash of the section's own content. A nested section's content counts for itself, not for the
// section around it, so a change inside it marks only it. Whitespace runs count as one space.
import { createHash } from "node:crypto";
import { SECTION_ID } from "./model";

export type ParsedSection = { id: string; title: string; hash: string };

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "textarea", "title", "xmp", "noembed", "noframes", "plaintext"]);
const HEADING = /^(?:h[1-4]|summary)$/;
const TAG = /<(\/?)([A-Za-z][A-Za-z0-9:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>/y;
const ID_ATTR = /(?:^|\s)id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
const TITLE_LIMIT = 120;

type Candidate = { id: string; start: number; end: number; heading: boolean; title: string; outer: Candidate | null };
type Open = { name: string; candidate: Candidate | null; parent: Open | null };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
function decode(text: string) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    const key = name.toLowerCase();
    return Object.hasOwn(ENTITIES, key) ? ENTITIES[key]! : whole;
  });
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim();

export function reportSections(html: string): ParsedSection[] {
  const all: Candidate[] = [];
  // Asserted, not annotated: the parse loop reassigns it, and a plain `= null` narrows every read in the loop to null.
  let top = null as Open | null;
  const nearest = (node: Open | null) => { for (let at = node; at; at = at.parent) if (at.candidate) return at.candidate; return null; };
  // The heading being read: whose title it is, its element, and its text so far.
  let reading: { owner: Candidate; node: Open; text: string } | null = null;
  const finish = () => {
    if (reading) reading.owner.title = squash(decode(reading.text.replace(/<[^>]*>/g, ""))).slice(0, TITLE_LIMIT);
    reading = null;
  };
  const text = (from: number, to: number) => { if (reading) reading.text += html.slice(from, to); };
  let at = 0;
  while (at < html.length) {
    const lt = html.indexOf("<", at);
    if (lt < 0) { text(at, html.length); break; }
    text(at, lt);
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const end = html.indexOf(">", lt);
      at = end < 0 ? html.length : end + 1;
      continue;
    }
    TAG.lastIndex = lt;
    const tag = TAG.exec(html);
    if (!tag) { text(lt, lt + 1); at = lt + 1; continue; }
    const [whole, closing, rawName, attrs, selfClosing] = tag;
    const name = rawName!.toLowerCase();
    at = lt + whole.length;
    if (closing) {
      let match: Open | null = top;
      while (match && match.name !== name) match = match.parent;
      if (!match) continue;
      // Everything above the match closes here too (an unclosed <p> inside a section, say).
      for (let node: Open | null = top; node; node = node.parent) {
        if (node.candidate) node.candidate.end = lt;
        if (reading?.node === node) finish();
        if (node === match) break;
      }
      top = match.parent;
      continue;
    }
    // A candidate with a heading among its direct children is a section; the first such heading is its title.
    const titles = !!top?.candidate && HEADING.test(name) && !top.candidate.heading && !reading;
    if (top?.candidate && HEADING.test(name)) top.candidate.heading = true;
    if (RAW.has(name)) {
      // Searched without lowercasing the page: a lowercased copy can differ in length, and its index in the page.
      const close = new RegExp("</" + name, "ig");
      close.lastIndex = at;
      const end = close.exec(html)?.index ?? -1;
      if (name === "title" || name === "textarea") text(at, end < 0 ? html.length : end);
      at = end < 0 ? html.length : end;
      continue;
    }
    if (VOID.has(name) || selfClosing) continue;
    const idMatch = ID_ATTR.exec(attrs ?? "");
    const id = idMatch ? decode(idMatch[1] ?? idMatch[2] ?? idMatch[3] ?? "") : "";
    let candidate: Candidate | null = null;
    if (SECTION_ID.test(id)) {
      candidate = { id, start: at, end: html.length, heading: false, title: "", outer: nearest(top) };
      all.push(candidate);
    }
    const node: Open = { name, candidate, parent: top };
    if (titles) reading = { owner: top!.candidate!, node, text: "" };
    top = node;
  }
  finish();
  // The section a candidate's content counts for: the nearest enclosing one that is a section.
  const sectionOf = (candidate: Candidate | null) => { for (let at = candidate; at; at = at.outer) if (at.heading) return at; return null; };
  // The sections nested in each one, in one walk (`all` is in document order).
  const nested = new Map<Candidate, Candidate[]>();
  for (const node of all) {
    const owner = node.heading ? sectionOf(node.outer) : null;
    if (!owner) continue;
    const list = nested.get(owner);
    if (list) list.push(node);
    else nested.set(owner, [node]);
  }
  const seen = new Set<string>();
  const sections: ParsedSection[] = [];
  for (const candidate of all) {
    if (!candidate.heading || seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    let own = "", from = candidate.start;
    for (const part of nested.get(candidate) ?? []) {
      if (part.start < from) continue;
      own += html.slice(from, part.start);
      from = Math.max(from, part.end);
    }
    own += html.slice(from, Math.max(from, candidate.end));
    const hash = createHash("sha256").update(squash(own)).digest("hex").slice(0, 16);
    sections.push({ id: candidate.id, title: candidate.title || candidate.id, hash });
  }
  return sections;
}
