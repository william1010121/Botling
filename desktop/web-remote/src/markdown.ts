// A bot's Markdown on the Remote v1 page (docs/remote-v1.md), built as DOM nodes: reply text never goes through innerHTML.
//
// A small parser of its own instead of the desktop's markdown-it (Web/src/markdown.ts), which would about double the
// page's script on a bad network. It covers what replies use: paragraphs (a line break stays one), headings, bullet,
// numbered, nested and task lists, tables, fenced and indented code, block quotes, rules, bold, italic, strikethrough,
// code and links, with the desktop's CJK-friendly emphasis, and formulas by the Mac's delimiter rules (math.ts typesets
// them). Anything else, raw HTML included, stays as written.
// Links open only http(s), in a new tab; another link (file://, a path) is its name as text, and a picture its caption.
// A link to a file a device may read is that text in a marked span, which files.ts turns into its chip or picture.
//
// Replies are long at times and arrive half written: every scan here is linear (or has a fixed cap), and nesting stops
// at `DEPTH`.

import { formulas } from "../../builtin-plugins/ccb-latex/src/delimiters";
import { destination, fileKind, isFileLink, linkHash } from "../../src/remote/file-links";
import { mathNode } from "./math";

const DEPTH = 8;
/** A table wider than this stays text (each missing cell of a row would be made up: rows × columns nodes). */
const COLUMNS = 40;
/** Past this many cells a table's short rows are not filled out (a line of bars each would make a phone build 300,000). */
const CELLS = 4000;
/** Emphasis and link openers waiting for their end, at most (the oldest gives up first). */
const OPEN = 32;

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/;
const TASK = /^\[([ xX])\](?:[ \t]+|$)/;
const DELIMITER = /^:?-+:?$/;
/** A CJK character, CJK punctuation or a full-width form (as Web/src/markdown.ts). */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3000-\u303F\u30FC\uFF00-\uFFEF]/u;
const PUNCT = /[\p{P}\p{S}]/u;
const SPACE = /\s/;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

const blank = (line: string) => line.trim() === "";
const indentOf = (line: string) => line.length - line.trimStart().length;

/** Three or more of one of `-`, `*`, `_`, spaces between allowed. */
function isRule(line: string): boolean {
  if (indentOf(line) > 3) return false;
  const marks = line.replace(/[ \t]/g, "");
  return marks.length >= 3 && "-*_".includes(marks[0]!) && marks === marks[0]!.repeat(marks.length);
}

/** A table row's cells (`\|` is a bar in a cell). */
function cells(line: string): string[] {
  const out: string[] = [];
  let cell = "";
  const row = line.trim();
  for (let i = 0; i < row.length; i++) {
    if (row[i] === "\\" && row[i + 1] === "|") { cell += "|"; i++; }
    else if (row[i] === "|") { out.push(cell); cell = ""; }
    else cell += row[i];
  }
  out.push(cell);
  if (row.startsWith("|")) out.shift();
  if (row.length > 1 && row.endsWith("|") && !row.endsWith("\\|")) out.pop();
  return out.map((item) => item.trim());
}

/** The column alignments when a table starts at `lines[at]` (header, then `|---|`), else null. */
function tableAt(lines: string[], at: number): string[] | null {
  const header = lines[at]!, rule = lines[at + 1];
  if (rule === undefined || !header.includes("|") || !rule.includes("-") || indentOf(header) > 3) return null;
  const marks = cells(rule);
  if (!marks.every((mark) => DELIMITER.test(mark))) return null;
  const count = cells(header).length;
  if (count !== marks.length || count > COLUMNS || (count === 1 && !rule.includes("|"))) return null;
  return marks.map((mark) => mark.endsWith(":") ? (mark.startsWith(":") ? "center" : "right") : "");
}

/** Per block of lines: where the closing `$$` or `\]` was last found, so many openers with none are read once. */
const closers = new WeakMap<string[], Map<string, { from: number; at: number }>>();

/** Per block of lines: closing lines with words after them, which open nothing themselves. */
const spent = new WeakMap<string[], Set<number>>();

function lineWith(lines: string[], closer: string, from: number): number {
  let found = closers.get(lines);
  if (!found) closers.set(lines, found = new Map());
  const known = found.get(closer);
  if (known && from >= known.from && (known.at === -1 || from <= known.at)) return known.at;
  let at = from;
  while (at < lines.length && !lines[at]!.includes(closer)) at++;
  if (at === lines.length) at = -1;
  found.set(closer, { from, at });
  return at;
}

/**
 * The formula on lines of its own that `lines[at]` opens with `$$` or `\[` (as the desktop's math.ts), else null: one
 * not closed yet is words. So is one with words after its closing mark: they would be lost, and the mark may well be
 * some code's (`tmp.$$`).
 */
function mathAt(lines: string[], at: number): { tex: string; source: string; next: number } | null {
  const first = lines[at]!.trimStart();
  const opener = first.startsWith("$$") ? "$$" : first.startsWith("\\[") ? "\\[" : null;
  if (!opener || indentOf(lines[at]!) >= 4 || spent.get(lines)?.has(at)) return null;
  const closer = opener === "$$" ? "$$" : "\\]";
  const rest = first.slice(2);
  const same = rest.indexOf(closer);
  let tex: string, next = at + 1;
  if (same !== -1) {
    // Words after it: read with the line's words.
    if (rest.slice(same + 2).trim() !== "") return null;
    tex = rest.slice(0, same);
  } else {
    const end = lineWith(lines, closer, at + 1);
    if (end === -1) return null;
    const last = lines[end]!.trimStart();
    const stop = last.indexOf(closer);
    if (last.slice(stop + 2).trim() !== "") {
      const known = spent.get(lines);
      if (known) known.add(end);
      else spent.set(lines, new Set([end]));
      return null;
    }
    tex = [rest, ...lines.slice(at + 1, end).map((line) => line.trimStart()), last.slice(0, stop)].join("\n");
    next = end + 1;
  }
  return tex.trim() === "" ? null : { tex, source: `${opener}${tex}${closer}`, next };
}

/** Whether `lines[at]` starts a block of its own, ending a paragraph before it. */
function interrupts(lines: string[], at: number): boolean {
  const line = lines[at]!;
  if (FENCE.test(line) || HEADING.test(line) || QUOTE.test(line) || isRule(line) || mathAt(lines, at)) return true;
  const item = ITEM.exec(line);
  // As CommonMark: a numbered list cuts a paragraph only from 1 (「…，共\n2026. 」 stays a sentence), an empty item never.
  if (item && item[1]!.length <= 3 && item[4] && (!/\d/.test(item[2]!) || parseInt(item[2]!, 10) === 1)) return true;
  return tableAt(lines, at) !== null;
}

/** How wide a cell's text is in Latin letters (CJK counts two). */
function units(text: string): number {
  let count = 0;
  for (const char of text) count += CJK.test(char) ? 2 : 1;
  return count;
}

function table(header: string[], align: string[], rows: string[][]): HTMLElement {
  const wrap = el("div", "md-table");
  const box = el("table");
  const head = el("thead"), body = el("tbody");
  // A column with any long cell keeps a readable width (the table then scrolls in its box); a short one stays on a line.
  const long = header.map((cell, column) => units(cell) > 12 || rows.some((row) => units(row[column] ?? "") > 12));
  const sparse = header.length * rows.length > CELLS;
  const row = (tag: "th" | "td", values: string[]) => {
    const tr = el("tr");
    header.slice(0, sparse ? values.length : header.length).forEach((_, column) => {
      const cell = el(tag, [align[column] ? `md-${align[column]}` : "", long[column] ? "" : "md-short"].filter(Boolean).join(" ") || undefined);
      const nodes = inline(values[column] ?? "");
      if (long[column]) {
        const inner = el("div", "md-cell");
        inner.append(...nodes);
        cell.append(inner);
      } else cell.append(...nodes);
      tr.append(cell);
    });
    return tr;
  };
  head.append(row("th", header));
  body.append(...rows.map((values) => row("td", values)));
  box.append(head);
  if (rows.length) box.append(body);
  wrap.append(box);
  return wrap;
}

function code(text: string): HTMLElement {
  const pre = el("pre");
  const inner = el("code");
  inner.textContent = text;
  pre.append(inner);
  return pre;
}

/** The list starting at `lines[at]` and the index after it. */
function list(lines: string[], at: number, depth: number): [HTMLElement, number] {
  const first = ITEM.exec(lines[at]!)!;
  const base = first[1]!.length;
  const ordered = /\d/.test(first[2]!);
  const node = el(ordered ? "ol" : "ul");
  if (ordered && parseInt(first[2]!, 10) !== 1) node.setAttribute("start", String(parseInt(first[2]!, 10)));
  const items: string[][] = [];
  let loose = false;
  let i = at;
  while (i < lines.length) {
    const match = ITEM.exec(lines[i]!);
    if (!match || match[1]!.length > base + 1 || /\d/.test(match[2]!) !== ordered || isRule(lines[i]!)) break;
    const content = match[1]!.length + match[2]!.length + Math.min(match[3]?.length ?? 1, 4);
    const item = [match[4] ?? ""];
    items.push(item);
    i++;
    let gap = false;
    for (; i < lines.length; i++) {
      const line = lines[i]!;
      if (blank(line)) { gap = true; item.push(""); continue; }
      const indent = indentOf(line);
      // Its own lines and nested lists: indented to its words, or (as replies often write) two past its marker.
      if (indent >= Math.min(content, match[1]!.length + 2)) item.push(line.slice(Math.min(indent, content)));
      else if (!gap && !ITEM.test(line) && !interrupts(lines, i)) item.push(line.trimStart());
      else break;
      if (gap && indent < content + 2 && !ITEM.test(line)) loose = true;
      gap = false;
    }
    if (gap) {
      const next = i < lines.length ? ITEM.exec(lines[i]!) : null;
      if (next && next[1]!.length <= base + 1 && /\d/.test(next[2]!) === ordered) loose = true;
    }
  }
  for (const item of items) {
    const li = el("li");
    const task = TASK.exec(item[0]!);
    if (task) {
      item[0] = item[0]!.slice(task[0].length);
      li.className = "md-task";
      const check = el("span", "md-check");
      check.dataset.checked = String(task[1] !== " ");
      check.setAttribute("role", "img");
      check.setAttribute("aria-label", task[1] === " " ? "☐" : "☑");
      li.append(check);
    }
    for (const child of blockNodes(item, depth + 1)) {
      // A tight list's paragraphs are bare words, as in Markdown.
      if (!loose && child instanceof HTMLElement && child.tagName === "P") li.append(...child.childNodes);
      else li.append(child);
    }
    node.append(li);
  }
  return [node, i];
}

function blockNodes(lines: string[], depth: number): Node[] {
  const out: Node[] = [];
  const paragraph = (rows: string[]) => {
    const p = el("p");
    p.append(...inline(rows.map((row) => row.trim()).join("\n")));
    out.push(p);
  };
  if (depth > DEPTH) {
    paragraph(lines);
    return out;
  }
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (blank(line)) { i++; continue; }
    const fence = FENCE.exec(line);
    if (fence && !(fence[1]![0] === "`" && fence[2]!.includes("`"))) {
      const mark = fence[1]!, indent = indentOf(line);
      const body: string[] = [];
      for (i++; i < lines.length; i++) {
        const end = lines[i]!.trim();
        if (indentOf(lines[i]!) <= 3 && end.length >= mark.length && end === mark[0]!.repeat(end.length)) { i++; break; }
        body.push(lines[i]!.slice(Math.min(indent, indentOf(lines[i]!))));
      }
      out.push(code(body.join("\n")));
      continue;
    }
    if (indentOf(line) >= 4) {
      const body: string[] = [];
      for (; i < lines.length && (blank(lines[i]!) || indentOf(lines[i]!) >= 4); i++) body.push(lines[i]!.slice(4));
      while (body.length && blank(body.at(-1)!)) body.pop();
      out.push(code(body.join("\n")));
      continue;
    }
    const math = mathAt(lines, i);
    if (math) {
      out.push(mathNode(math.tex, true, math.source));
      i = math.next;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      let words = (heading[2] ?? "").trimEnd();
      // A closing run of #s ("## Title ##").
      let end = words.length;
      while (end > 0 && words[end - 1] === "#") end--;
      if (end < words.length && (end === 0 || words[end - 1] === " ")) words = words.slice(0, end).trimEnd();
      const h = el(`h${heading[1]!.length}` as "h1");
      h.append(...inline(words));
      out.push(h);
      i++;
      continue;
    }
    if (isRule(line)) { out.push(el("hr")); i++; continue; }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      for (; i < lines.length; i++) {
        const row = lines[i]!;
        if (QUOTE.test(row)) body.push(row.replace(/^ {0,3}> ?/, ""));
        // A line without its `>` that goes on with the quote's sentence.
        else if (!blank(row) && !blank(body.at(-1)!) && !interrupts(lines, i)) body.push(row);
        else break;
      }
      const quote = el("blockquote");
      quote.append(...blockNodes(body, depth + 1));
      out.push(quote);
      continue;
    }
    const item = ITEM.exec(line);
    if (item && item[1]!.length <= 3) {
      const [node, next] = list(lines, i, depth);
      out.push(node);
      i = next;
      continue;
    }
    const align = tableAt(lines, i);
    if (align) {
      const rows: string[][] = [];
      const header = cells(line);
      for (i += 2; i < lines.length && !blank(lines[i]!) && lines[i]!.includes("|") && !interrupts(lines, i); i++) rows.push(cells(lines[i]!));
      out.push(table(header, align, rows));
      continue;
    }
    const rows = [line];
    let level = 0;
    for (i++; i < lines.length && !blank(lines[i]!); i++) {
      // A line of === or --- under words makes them a heading.
      const under = lines[i]!.trim();
      if (under.length >= 3 && (under === "=".repeat(under.length) || under === "-".repeat(under.length))) { level = under[0] === "=" ? 1 : 2; i++; break; }
      if (interrupts(lines, i)) break;
      rows.push(lines[i]!);
    }
    if (level) {
      const h = el(`h${level}` as "h1");
      h.append(...inline(rows.map((row) => row.trim()).join("\n")));
      out.push(h);
    } else paragraph(rows);
  }
  return out;
}

/**
 * A reply's blocks. `streaming`: it is still being written, so a table whose `|---|` line has not all come is drawn as
 * the table it is about to be, not as a line of bars first.
 */
export function markdown(text: string, streaming = false): Node[] {
  const lines = text.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\t/g, "    ").split("\n");
  let coming: HTMLElement | null = null;
  if (streaming) {
    let end = lines.length;
    while (end > 0 && blank(lines[end - 1]!)) end--;
    const last = lines[end - 1]?.trim() ?? "";
    const rule = last.startsWith("|") && /^[|:\- ]*$/.test(last) ? 1 : 0;
    const header = lines[end - 1 - rule]?.trim() ?? "";
    const before = lines[end - 2 - rule]?.trim() ?? "";
    // Only a header: a bar line under other bar lines is a row of a table already drawn (or of a code block).
    if (header.startsWith("|") && !before.startsWith("|") && tableAt(lines, end - 1 - rule) === null) {
      const fences = lines.slice(0, end - 1 - rule).filter((line) => FENCE.test(line)).length;
      const names = cells(header);
      if (fences % 2 === 0 && names.length <= COLUMNS) {
        lines.length = end - 1 - rule;
        coming = table(names, [], []);
      }
    }
  }
  const out = blockNodes(lines, 0);
  if (coming) out.push(coming);
  return out;
}

// ---------- Inline ----------

/** `size` is the run's length as written (`length` is what is left of it); `cjk`: a CJK character is beside it. */
interface Mark { node: Text; at: number; length: number; size: number; cjk: boolean; open: boolean; close: boolean }
interface Bracket { node: Text; image: boolean; dead: boolean }

/** The address when a link may be opened from the phone: an absolute http(s) one. */
export function webUrl(url: string): string | null {
  if (!/^https?:\/\//i.test(url) || /[\u0000-\u0020]/.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch { return null; }
}

/** A file's name from its link, for one that says nothing else. */
function nameOf(url: string): string {
  const path = url.replace(/[?#].*$/, "").replace(/\/+$/, "");
  const name = path.slice(path.lastIndexOf("/") + 1) || url;
  try { return decodeURIComponent(name); } catch { return name; }
}

/**
 * One block's words: **bold**, *italic*, ~~struck~~, `code`, links and picture captions; a newline is a line break.
 * `links: false` for text inside a button (a preview): a link is its words, and a formula its source (typeset in one
 * line of a row, it would cover what is beside it).
 */
export function inline(text: string, links = true): Node[] {
  const out = document.createElement("div");
  let words = "";
  const flush = () => {
    if (words) out.append(words);
    words = "";
  };
  const mark = (value: string): Text => {
    flush();
    const node = document.createTextNode(value);
    out.append(node);
    return node;
  };
  /** Takes every node after `from` into `into`, which goes where they were. */
  const wrap = (from: Node, into: HTMLElement) => {
    while (from.nextSibling) into.append(from.nextSibling);
    out.append(into);
  };

  // Where each run of backticks starts, by its length, to find a code span's end at once.
  const ticks = new Map<number, number[]>();
  for (const run of text.matchAll(/`+/g)) {
    const known = ticks.get(run[0].length);
    if (known) known.push(run.index);
    else ticks.set(run[0].length, [run.index]);
  }
  const passed = new Map<number, number>();

  const openers = new Map<string, Mark[]>([["*", []], ["_", []], ["~", []]]);
  const brackets: Bracket[] = [];
  /** Emphasis opened at or after `from` can no longer close (its opener went inside a finished element). */
  const drop = (from: number) => {
    for (const stack of openers.values()) while (stack.length && stack.at(-1)!.at >= from) stack.pop();
  };
  const bracketAt: number[] = [];
  const lastLink = text.lastIndexOf("](");
  const autolink = /<(https?:\/\/[^\s<>]{1,2048})>/iy;
  const formulaAt = formulas(text);

  for (let i = 0; i < text.length;) {
    const char = text[i]!;
    // Before the escapes: `\(` opens a formula. Nothing inside one is read as emphasis.
    const formula = char === "$" || char === "\\" ? formulaAt(i) : null;
    if (formula) {
      const source = text.slice(i, formula.end);
      if (links) {
        flush();
        out.append(mathNode(formula.tex, formula.display, source));
      } else words += source;
      i = formula.end;
    } else if (char === "\\" && i + 1 < text.length && /[!-/:-@[-`{-~]/.test(text[i + 1]!)) {
      words += text[i + 1];
      i += 2;
    } else if (char === "\n") {
      words = words.trimEnd();
      flush();
      out.append(el("br"));
      i++;
    } else if (char === "`") {
      let length = 1;
      while (text[i + length] === "`") length++;
      const starts = ticks.get(length) ?? [];
      let next = passed.get(length) ?? 0;
      while (next < starts.length && starts[next]! < i + length) next++;
      passed.set(length, next);
      const end = starts[next];
      if (end === undefined) words += "`".repeat(length);
      else {
        flush();
        const span = el("code");
        let body = text.slice(i + length, end).replace(/\n/g, " ");
        if (body.length > 2 && body.startsWith(" ") && body.endsWith(" ")) body = body.slice(1, -1);
        span.textContent = body;
        out.append(span);
      }
      i = end === undefined ? i + length : end + length;
    } else if (char === "$") {
      // No formula starts here: a `$$` is passed whole, or its second `$` would open one of its own.
      const length = text[i + 1] === "$" ? 2 : 1;
      words += "$".repeat(length);
      i += length;
    } else if (char === "<") {
      autolink.lastIndex = i;
      const match = autolink.exec(text);
      const url = match && links ? webUrl(match[1]!) : null;
      if (url) {
        flush();
        out.append(anchor(url, [document.createTextNode(match![1]!)]));
        i = autolink.lastIndex;
      } else { words += char; i++; }
    } else if (char === "[" || (char === "!" && text[i + 1] === "[")) {
      const image = char === "!";
      brackets.push({ node: mark(image ? "![" : "["), image, dead: false });
      bracketAt.push(i);
      if (brackets.length > OPEN) { brackets.shift(); bracketAt.shift(); }
      i += image ? 2 : 1;
    } else if (char === "]") {
      flush();
      const open = brackets.pop();
      const from = bracketAt.pop()!;
      const to = open && !open.dead ? destination(text, i + 1) : null;
      if (!open || !to) { words += char; i++; continue; }
      const label = document.createElement("span");
      while (open.node.nextSibling) label.append(open.node.nextSibling);
      drop(from);
      const url = webUrl(to.url);
      const said = label.textContent ?? "";
      let shown: Node[] = [...label.childNodes];
      // A picture is its caption; a link with no words, or a local file written as its own words, is the file's name.
      if (open.image) shown = [document.createTextNode(said || nameOf(to.url))];
      else if (!said || (!url && said === to.url)) shown = [document.createTextNode(url ? to.url : nameOf(to.url))];
      if (url && links) out.append(anchor(url, shown));
      // A picture of a kind no device reads is marked too: files.ts says so under its caption.
      else if (links && isFileLink(to.url) && (open.image || fileKind(nameOf(to.url)))) out.append(fileMark(to.url, open.image, shown));
      else out.append(...shown);
      open.node.remove();
      // Links do not nest: an earlier "[" is now just a bracket.
      if (!open.image) for (const bracket of brackets) if (!bracket.image) bracket.dead = true;
      i = to.end;
    } else if (char === "*" || char === "_" || char === "~") {
      let length = 1;
      while (text[i + length] === char) length++;
      const before = i > 0 ? Array.from(text.slice(Math.max(0, i - 2), i)).at(-1)! : " ";
      const after = i + length < text.length ? String.fromCodePoint(text.codePointAt(i + length)!) : " ";
      const beforeSpace = SPACE.test(before), afterSpace = SPACE.test(after);
      const beforePunct = PUNCT.test(before), afterPunct = PUNCT.test(after);
      // As CommonMark, and as the desktop for Chinese: `**說明：**可以` and `**狀態：**EEG` close though no space follows.
      const cjk = CJK.test(before) || CJK.test(after);
      const left = !afterSpace && (!afterPunct || beforeSpace || beforePunct || cjk);
      const right = !beforeSpace && (!beforePunct || afterSpace || afterPunct || cjk);
      const under = char === "_";
      const run: Mark = {
        node: mark(char.repeat(length)), at: i, length, size: length, cjk,
        open: under ? left && (!right || beforePunct) : left,
        close: under ? right && (!left || afterPunct) : right,
      };
      const stack = openers.get(char)!;
      const usable = char !== "~" || length === 2;
      while (usable && run.close && run.length > 0 && stack.length) {
        // CommonMark's rule of 3, where CJK is beside a run: in `**重點：*EEG* 很好**` the first `*` does not close `**`.
        // An opener it refuses is passed over for an earlier one (`甲**乙*丙**`); those between stay as written.
        let at = stack.length - 1;
        while (char !== "~" && at >= 0 && (stack[at]!.cjk || run.cjk) && (run.open || stack[at]!.close)
          && (stack[at]!.size + run.size) % 3 === 0 && (stack[at]!.size % 3 || run.size % 3)) at--;
        const opener = stack[at];
        if (!opener) break;
        // A link binds tighter: marks do not reach across a "[" that may still become one.
        if (lastLink > i && bracketAt.length && bracketAt.at(-1)! > opener.at) break;
        const use = char === "~" ? 2 : Math.min(opener.length, run.length) >= 2 ? 2 : 1;
        flush();
        const element = el(char === "~" ? "del" : use === 2 ? "strong" : "em");
        // The closer stays last in the line: take what is between the two, then put it back after the element.
        run.node.remove();
        wrap(opener.node, element);
        out.append(run.node);
        // Openers of the other kinds inside the element can no longer close.
        drop(opener.at + 1);
        while (bracketAt.length && bracketAt.at(-1)! > opener.at) { bracketAt.pop(); brackets.pop(); }
        opener.length -= use;
        run.length -= use;
        opener.node.data = char.repeat(opener.length);
        run.node.data = char.repeat(run.length);
        if (!opener.length) { opener.node.remove(); stack.pop(); }
      }
      if (usable && run.open && run.length > 0) {
        stack.push(run);
        if (stack.length > OPEN) stack.shift();
      }
      i += length;
    } else {
      words += char;
      i++;
    }
  }
  flush();
  out.normalize();
  return [...out.childNodes];
}

function fileMark(url: string, picture: boolean, shown: Node[]): HTMLElement {
  const span = el("span", "md-file");
  span.dataset.file = linkHash(url);
  span.dataset.name = nameOf(url);
  if (picture) span.dataset.picture = "";
  span.append(...shown);
  return span;
}

function anchor(url: string, shown: Node[]): HTMLAnchorElement {
  const link = el("a");
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.append(...shown);
  return link;
}

/** A line or two of a reply without its block symbols, for a one-line preview. */
export function plain(text: string): string {
  const rows: string[] = [];
  for (const row of text.slice(0, 600).split("\n")) {
    const line = row.trim();
    if (!line || FENCE.test(line) || isRule(line) || (line.includes("-") && /^[|:\- ]+$/.test(line))) continue;
    let words = line.replace(/^(?:>[ \t]?)+/, "").replace(/^(?:#{1,6}|[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/, "").replace(TASK, "");
    if (words.startsWith("|")) words = cells(words).filter(Boolean).join(" · ");
    if (words) rows.push(words);
  }
  return rows.join(" ");
}
