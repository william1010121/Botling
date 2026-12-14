#!/usr/bin/env node
// Re-evaluate the hard rules with the before/after share method (docs/lessons-retro.md §6; the lessons impact
// analysis of 2026-12-15). Reads docs/code-standards.md, docs/LESSONS.md and docs/lessons-evidence.md; runs nothing.
//
//   node desktop/scripts/lessons-share.mjs [--date YYYY-MM-DD] [--json]
//
// For each live CS rule: its lesson's evidence lines (plus lessons whose status is `folded → CS-nn`) are split at the
// split date (the promotion date, or the date in "held by a script YYYY-MM-DD" in the heading; lines on that day count
// as before). share = the rule's lines / all evidence lines in the same period. ratio = share after / share before, with
// a 95% interval from the log-normal approximation (a zero count is taken as 0.5). A rule held by the pre-merge gate
// (its row of "Hard rules and the checks that hold them" names `premerge-check.test.ts`) counts only `bad-merge` lines,
// the mistakes that got past the gate. Verdicts: too early (< 14 days after the split), inconclusive (< 3 lines, no
// line after the split, or the interval crosses 1 with ratio < 1), no effect (ratio ≥ 1 with at least one line after),
// effect (upper bound < 1). `due` = its Re-evaluate date ≤ --date.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DAY = 86_400_000;
const days = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);

/** Evidence lines of the archive: `[{ lesson, date, category }]`. */
export function evidenceLines(archive) {
  const out = [];
  let lesson = null;
  for (const line of archive.split("\n")) {
    const head = /^## (L-\d+) · /.exec(line);
    if (head) { lesson = head[1]; continue; }
    if (/^## /.test(line)) { lesson = null; continue; }
    const m = /^ {2}- (\d{4}-\d\d-\d\d) \| ([\w-]+) \|/.exec(line);
    if (m && lesson) out.push({ lesson, date: m[1], category: m[2] });
  }
  return out;
}

/** Live rules: `[{ id, lesson, folded: [L-…], split, reevaluate, gate }]`. */
export function liveRules(standards, lessons) {
  const rows = new Map();
  for (const m of standards.matchAll(/^\| (CS-\d+) [^|]*\|[^|]*\| (\d{4}-\d\d-\d\d) \| (\[[^\]]*\]) \|$/gm)) rows.set(m[1], { reevaluate: m[2], gate: m[3].includes("premerge-check.test.ts") });
  const folded = new Map();
  for (const block of lessons.split(/^(?=## L-\d+ · )/m)) {
    const m = /^## (L-\d+) · [\s\S]*?^- Status: folded → (CS-\d+)/m.exec(block);
    if (m) folded.set(m[2], [...(folded.get(m[2]) ?? []), m[1]]);
  }
  const rules = [];
  for (const m of standards.matchAll(/^## (CS-\d+) · (?!→)(?!<one-line rule>).*\(from (L-\d+), (?:promoted|proposed) (\d{4}-\d\d-\d\d)([^\n]*)\)$/gm)) {
    const held = /held by a script (\d{4}-\d\d-\d\d)/.exec(m[4]);
    const row = rows.get(m[1]) ?? { reevaluate: null, gate: false };
    rules.push({ id: m[1], lesson: m[2], folded: folded.get(m[1]) ?? [], split: held ? held[1] : m[3], ...row });
  }
  return rules;
}

/** Share ratio with its 95% interval: a / A after, b / B before. */
export function shareRatio(a, A, b, B) {
  if (!A || !B) return null;
  const a1 = a || 0.5;
  const b1 = b || 0.5;
  const ratio = (a1 / A) / (b1 / B);
  const se = Math.sqrt(Math.max(0, 1 / a1 - 1 / A + 1 / b1 - 1 / B));
  const round = (x) => Math.round(x * 100) / 100;
  return { ratio: round(ratio), low: round(ratio * Math.exp(-1.96 * se)), high: round(ratio * Math.exp(1.96 * se)) };
}

export function evaluate(rule, lines, date) {
  const own = new Set([rule.lesson, ...rule.folded]);
  const pool = rule.gate ? lines.filter((l) => l.category === "bad-merge") : lines;
  const inRange = (l) => l.date <= date;
  const before = pool.filter((l) => inRange(l) && l.date <= rule.split);
  const after = pool.filter((l) => inRange(l) && l.date > rule.split);
  const b = before.filter((l) => own.has(l.lesson)).length;
  const a = after.filter((l) => own.has(l.lesson)).length;
  const share = shareRatio(a, after.length, b, before.length);
  let verdict;
  if (days(rule.split, date) < 14) verdict = "too early";
  else if (!share || a + b < 3) verdict = "inconclusive";
  else if (share.high < 1) verdict = "effect";
  else if (a > 0 && share.ratio >= 1) verdict = "no effect";
  else verdict = "inconclusive";
  return { ...rule, counted: rule.gate ? "bad-merge" : "all", before: `${b}/${before.length}`, after: `${a}/${after.length}`, ...share, verdict, due: rule.reevaluate !== null && rule.reevaluate <= date };
}

export function lessonsShare(root, date) {
  const read = (rel) => readFileSync(join(root, rel), "utf8");
  const lines = evidenceLines(read("docs/lessons-evidence.md"));
  return liveRules(read("docs/code-standards.md"), read("docs/LESSONS.md")).map((rule) => evaluate(rule, lines, date));
}

function main(argv) {
  let date = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10); // Asia/Taipei
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") json = true;
    else if (argv[i] === "--date" && /^\d{4}-\d\d-\d\d$/.test(argv[i + 1] ?? "")) date = argv[++i];
    else { process.stderr.write("usage: node desktop/scripts/lessons-share.mjs [--date YYYY-MM-DD] [--json]\n"); return 2; }
  }
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const rows = lessonsShare(root, date);
  if (json) { process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`); return 0; }
  const out = [`lessons-share on ${date} (before/after = the rule's lines / all lines counted; split day counts as before)`];
  for (const r of rows) {
    const share = r.ratio === undefined ? "-" : `${r.ratio} [${r.low}–${r.high}]`;
    out.push(`${r.id} ${[r.lesson, ...r.folded].join("+").padEnd(13)} split ${r.split} ${r.counted.padEnd(9)} before ${r.before.padEnd(7)} after ${r.after.padEnd(7)} ratio ${share.padEnd(18)} ${r.verdict}${r.due ? "  (due)" : ""}`);
  }
  process.stdout.write(`${out.join("\n")}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
