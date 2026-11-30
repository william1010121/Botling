#!/usr/bin/env node
// Checks that a worker report / progress file (markdown) has the four structure fields of docs/code-standards.md
// "Structure rules": Reuse, Adds / Removes, Exit, Docs, plus a "Structure check" answering S1-S10.
//
//   node scripts/lint/check-report.mjs <file...>            one line per problem on stderr, exit 1 if any
//   node scripts/lint/check-report.mjs --json <file...>     parsed fields as JSON on stdout (exit 1 if any problem)
//   node scripts/lint/check-report.mjs --ledger <file...>   the temporary items under Adds as JSON rows on stdout
//                                                           (exit 1 only when a file cannot be read)
// Zero dependencies. Bad input (missing, empty, binary, too big, a directory) is a message, never a crash.
import { readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MAX_BYTES = 1024 * 1024;
export const STRUCTURE_IDS = Array.from({ length: 10 }, (_, i) => `S${i + 1}`);
const TEMPORARY = /\b(temporary|shim|re-?export|compat(?:ibility)?|mirror|characterization)\b/gi;
const CARD_ID = /\b[A-Z]{1,3}\d+[a-z]?\b/;
const PERMANENT = /\bpermanent\s*:\s*\S/i;
const PAIR = /\d[\d,]*(?:\.\d+)?\s*(?:→|->)\s*\d[\d,]*(?:\.\d+)?/g;
const NEGATION = /^(?:no|not|without|zero|none|nor|0)$/i;

const FIELDS = [
  { key: "reuse", name: "Reuse", re: /^reuse/i },
  { key: "adds", name: "Adds / Removes", re: /^adds?\b(?:\s*(?:\/|&|and|,)?\s*removes?\b)?/i },
  { key: "exit", name: "Exit", re: /^exit\b/i },
  { key: "docs", name: "Docs", re: /^docs?\b/i },
  { key: "structure", name: "Structure check", re: /^structure\s+check/i },
];

/** A section label on a line: heading, bold label, or a plain `Label:`. Returns `{ field, level, rest }` or null. */
function labelOf(line) {
  const m = /^\s*(?:(#{1,6})\s+|(?:[-*+]|\d+[.)])\s+)?(\*\*|__)?\s*([^\n]*)$/.exec(line);
  if (!m) return null;
  const level = m[1] ? m[1].length : 7;
  const bold = Boolean(m[2]);
  const body = m[3];
  for (const field of FIELDS) {
    const hit = field.re.exec(body);
    if (!hit) continue;
    let rest = body.slice(hit[0].length);
    const closed = bold && /^\s*(?:\*\*|__)/.test(rest);
    if (closed) rest = rest.replace(/^\s*(?:\*\*|__)/, "");
    const colon = /^\s*[:：]/.test(rest);
    const dash = /^\s*(?:—|–|-{1,2})\s/.test(rest);
    const atEnd = /^\s*(?:\*\*|__)?\s*$/.test(rest);
    // A heading or a closed bold label is a label; plain prose needs "Label:" so "Exit code 1" is not one.
    if (!(m[1] || closed || colon || (bold && (dash || atEnd)))) continue;
    return { field: field.key, level, rest: rest.replace(/^\s*[:：—–-]*\s*/, "").replace(/^(?:\*\*|__)\s*/, "") };
  }
  return null;
}

/** Splits a report into the five fields. A field may appear twice: its text is joined. Fenced code never opens a field. */
export function parseSections(text) {
  const sections = {};
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let current = null;
  let level = 7;
  let fenced = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const label = fenced || /^\s*(```|~~~)/.test(line) ? null : labelOf(line);
    if (label) {
      current = label.field;
      level = label.level;
      sections[current] ??= { line: i + 1, lines: [] };
      if (label.rest.trim()) sections[current].lines.push({ line: i + 1, text: label.rest, fenced: false });
      return;
    }
    const heading = !fenced && /^\s*(#{1,6})\s/.exec(line);
    if (heading && heading[1].length <= level) current = null;
    if (current) sections[current].lines.push({ line: i + 1, text: line, fenced });
  });
  return sections;
}

const PLACEHOLDER = /^[\s\-*_.…:|`]*(?:todo|tbd|\.{3}|…)?[\s\-*_.…:|`]*$/i;
const bodyText = (sec) => (sec ? sec.lines.filter((l) => !PLACEHOLDER.test(l.text)).map((l) => l.text).join("\n") : "");

/** S1..S10 answers: for each `S<n>` (or range `S1-S10`) the first done / n/a before the next S token on the line. */
export function structureAnswers(sec) {
  const answers = {};
  if (!sec) return answers;
  for (const { text } of sec.lines) {
    const tokens = [...text.matchAll(/\bS(\d{1,2})(?:\s*[–-]\s*S?(\d{1,2}))?\b/g)];
    tokens.forEach((t, i) => {
      const end = i + 1 < tokens.length ? tokens[i + 1].index : text.length;
      const ans = /(?<![\w/])(done|n\/a)(?![\w/])/i.exec(text.slice(t.index + t[0].length, end));
      if (!ans) return;
      const from = Number(t[1]);
      const to = t[2] ? Number(t[2]) : from;
      for (let n = from; n <= Math.min(to, 10); n++) answers[`S${n}`] ??= ans[1].toLowerCase();
    });
  }
  return answers;
}

/** Items under Adds / Removes: a bullet plus its continuation lines. Removal items (and a "Removes" block) are tagged. */
export function addsItems(sec) {
  const items = [];
  let removing = false;
  for (const l of sec ? sec.lines : []) {
    if (l.fenced || !l.text.trim() || PLACEHOLDER.test(l.text)) continue;
    const bullet = /^\s*(?:[-*+]|\d+[.)]|\|)\s*/.exec(l.text);
    const plain = l.text.replace(/^\s*(?:[-*+]|\d+[.)]|\|)\s*/, "").replace(/^(?:\*\*|__)/, "").replace(/^(?:\*\*|__)\s*/, "");
    const block = /^(adds?|added|removes?|removed)\b(?:\s*\/\s*(?:adds?|removes?))?\s*(?:\*\*|__)?\s*[:：—–-]/i.exec(plain);
    if (block) removing = /^remove/i.test(block[1]);
    if (bullet || block || !items.length) {
      items.push({ line: l.line, text: plain, removal: removing || /^(removed|removes?|deleted?|dropped)\b/i.test(plain) });
    } else {
      items[items.length - 1].text += ` ${plain.trim()}`;
    }
  }
  return items;
}

/** Temporary markers in an item, ignoring negated ones ("no shim", "without a mirror"). */
function temporaryMarkers(text) {
  if (/^(?:none|n\/a|nothing)\b/i.test(text)) return [];
  const hits = [];
  for (const m of text.matchAll(TEMPORARY)) {
    const before = text.slice(0, m.index).split(/[^\w/-]+/).filter(Boolean).slice(-3);
    if (before.some((w) => NEGATION.test(w))) continue;
    hits.push(m[1].toLowerCase());
  }
  return [...new Set(hits)];
}

/** Temporary items under Adds with their removal card id and `permanent:` reason (null when missing). */
export function ledgerOf(sections) {
  const rows = [];
  for (const item of addsItems(sections.adds)) {
    if (item.removal) continue;
    const markers = temporaryMarkers(item.text);
    if (!markers.length) continue;
    const reason = /\bpermanent\s*:\s*(.*)$/i.exec(item.text);
    rows.push({
      line: item.line,
      text: item.text.trim(),
      markers,
      cardId: CARD_ID.exec(item.text)?.[0] ?? null,
      permanent: PERMANENT.test(item.text) && reason ? reason[1].trim() : null,
    });
  }
  return rows;
}

/** Parses and checks one report text. Never throws: bad input is a problem line. */
export function checkReport(text) {
  const problems = [];
  if (typeof text !== "string" || !text.trim()) return { problems: ["empty input: not a report"], fields: {}, structure: {}, ledger: [], exitPairs: [] };
  if (text.includes("\0")) return { problems: ["binary input (NUL byte): not a text report"], fields: {}, structure: {}, ledger: [], exitPairs: [] };
  const sections = parseSections(text);
  const fields = {};
  for (const f of FIELDS) {
    fields[f.key] = bodyText(sections[f.key]);
    if (!sections[f.key]) problems.push(`${f.name}: section is missing`);
    else if (!fields[f.key].trim()) problems.push(`line ${sections[f.key].line}: ${f.name} is empty`);
  }
  const answers = structureAnswers(sections.structure);
  if (fields.structure.trim()) {
    const missing = STRUCTURE_IDS.filter((id) => !answers[id]);
    if (missing.length) problems.push(`line ${sections.structure.line}: Structure check does not answer ${missing.join(", ")} with done / n/a`);
  }
  const ledger = ledgerOf(sections);
  for (const row of ledger) {
    if (!row.cardId && !row.permanent) {
      problems.push(`line ${row.line}: temporary item (${row.markers.join(", ")}) names no removal card id and no "permanent: <reason>": ${row.text.slice(0, 80)}`);
    }
  }
  const exitPairs = fields.exit ? [...new Set([...fields.exit.matchAll(PAIR)].map((m) => m[0].replace(/\s+/g, " ")))] : [];
  if (fields.exit.trim() && exitPairs.length < 2) {
    problems.push(`line ${sections.exit.line}: Exit needs a before → after pair for the outcome and one for the counter-metric (found ${exitPairs.length})`);
  }
  return { problems, fields, structure: answers, ledger, exitPairs };
}

/** Reads a file with the same never-crash rule; returns `{ text }` or `{ problem }`. */
export function readReport(file) {
  try {
    const st = statSync(file);
    if (!st.isFile()) return { problem: "not a file" };
    if (st.size > MAX_BYTES) return { problem: `larger than ${MAX_BYTES} bytes: not a report` };
    return { text: readFileSync(file, "utf8") };
  } catch (err) {
    return { problem: `cannot read: ${err && err.code ? err.code : "error"}` };
  }
}

export function main(argv, out = process.stdout, err = process.stderr) {
  const json = argv.includes("--json");
  const ledger = argv.includes("--ledger");
  const files = argv.filter((a) => !a.startsWith("--"));
  const unknown = argv.filter((a) => a.startsWith("--") && a !== "--json" && a !== "--ledger");
  if (unknown.length || !files.length) {
    err.write(`${unknown.length ? `unknown option ${unknown[0]}; ` : ""}usage: check-report.mjs [--json | --ledger] <report.md...>\n`);
    return 1;
  }
  let failed = false;
  const parsed = [];
  for (const file of files) {
    const r = readReport(file);
    if (r.problem) {
      err.write(`${file}: ${r.problem}\n`);
      failed = true;
      parsed.push({ file, problems: [r.problem], fields: {}, structure: {}, ledger: [], exitPairs: [] });
      continue;
    }
    const res = checkReport(r.text);
    parsed.push({ file, ...res });
    if (res.problems.length && !ledger) failed = true;
    if (!json && !ledger) for (const p of res.problems) err.write(`${file}: ${p}\n`);
  }
  if (ledger) out.write(`${JSON.stringify(parsed.flatMap((p) => p.ledger.map((row) => ({ file: p.file, ...row }))), null, 2)}\n`);
  else if (json) out.write(`${JSON.stringify(parsed.length === 1 ? parsed[0] : parsed, null, 2)}\n`);
  else if (!failed) out.write(`check-report: ok (${files.length} file${files.length === 1 ? "" : "s"})\n`);
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
