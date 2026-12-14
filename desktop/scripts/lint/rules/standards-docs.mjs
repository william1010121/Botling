// The pasted standards summary and the slim lessons file stay in step with the full rules (docs/code-standards.md
// "Hard rules"). A finding fails at once (no baseline):
//  1. every live `## CS-nn · <rule>` heading in code-standards.md has a `- **CS-nn**` line in standards-summary.md;
//  2. a summary line names no id that is a tombstone (`## CS-nn · → <survivor>: …`) or not in code-standards.md;
//  3. standards-summary.md stays at most SUMMARY_MAX_BYTES (about 2k tokens at 3.9 bytes per token): it is pasted
//     into every handoff;
//  4. LESSONS.md holds no evidence line (`  - YYYY-MM-DD | …`): evidence goes in lessons-evidence.md;
//  5. every `## L-NNN · …` heading in LESSONS.md has the same heading in lessons-evidence.md (the archive keeps up).
// It runs in `npm run lint`, and on its own without the dependency install (for the nightly retro):
//   node desktop/scripts/lint/rules/standards-docs.mjs      prints the findings; exit 1 when there is one
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { makeResult, repoRoot } from "../lib.mjs";

export const DOCS = {
  standards: "docs/code-standards.md",
  summary: "docs/standards-summary.md",
  lessons: "docs/LESSONS.md",
  evidence: "docs/lessons-evidence.md",
};
export const SUMMARY_MAX_BYTES = 8000;

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/** Findings `{ key, file, line, message }` for the four documents' texts. */
export function checkStandardsDocs({ standards, summary, lessons, evidence }) {
  const out = [];
  const live = new Map();
  const gone = new Set();
  for (const m of standards.matchAll(/^## (CS-\d+) · (.*)$/gm)) {
    if (/^<one-line rule>/.test(m[2])) continue; // the format example
    if (m[2].startsWith("→")) gone.add(m[1]);
    else live.set(m[1], lineOf(standards, m.index));
  }
  const listed = new Map();
  for (const m of summary.matchAll(/^- \*\*(CS-\d+)\*\*/gm)) listed.set(m[1], lineOf(summary, m.index));
  for (const [id, line] of live) {
    if (!listed.has(id)) out.push({ key: `summary-missing|${id}`, file: DOCS.standards, line, message: `${id} is a hard rule but has no "- **${id}**" line in ${DOCS.summary}` });
  }
  for (const [id, line] of listed) {
    if (gone.has(id)) out.push({ key: `summary-stale|${id}`, file: DOCS.summary, line, message: `${id} is merged, demoted or retired in ${DOCS.standards}; move it to the "Gone" line` });
    else if (!live.has(id)) out.push({ key: `summary-stale|${id}`, file: DOCS.summary, line, message: `${id} has no rule heading in ${DOCS.standards}` });
  }
  const bytes = Buffer.byteLength(summary, "utf8");
  if (bytes > SUMMARY_MAX_BYTES) out.push({ key: "summary-size", file: DOCS.summary, line: 1, message: `${bytes} bytes, more than ${SUMMARY_MAX_BYTES} (about 2k tokens): shorten a line; full text belongs in ${DOCS.standards}` });
  for (const m of lessons.matchAll(/^\s+- \d{4}-\d\d-\d\d \|/gm)) {
    out.push({ key: "lessons-evidence-inline", file: DOCS.lessons, line: lineOf(lessons, m.index), message: `an evidence line in ${DOCS.lessons}: append it under the lesson in ${DOCS.evidence} and update the lesson's "Evidence:" count` });
  }
  const archived = new Set(evidence.match(/^## L-\d+ · .*$/gm) ?? []);
  for (const m of lessons.matchAll(/^## L-\d+ · .*$/gm)) {
    if (!archived.has(m[0])) out.push({ key: `lessons-archive-heading|${m[0].slice(3, 8)}`, file: DOCS.lessons, line: lineOf(lessons, m.index), message: `no "${m[0]}" heading in ${DOCS.evidence} (the same heading, word for word)` });
  }
  return out;
}

const rule = {
  id: "standards-docs",
  description: "the handoff summary lists every live hard rule and stays small; LESSONS.md holds rules only, its evidence is in the archive",
  granular: true,
  run(_files, { root = repoRoot() } = {}) {
    const r = makeResult();
    const texts = {};
    for (const [name, rel] of Object.entries(DOCS)) {
      try {
        texts[name] = readFileSync(path.join(root, rel), "utf8");
      } catch {
        r.add(`missing-doc|${rel}`, rel, 1, `${rel} is not readable: update DOCS in rules/standards-docs.mjs to where the doc lives`);
      }
    }
    if (Object.keys(texts).length === Object.keys(DOCS).length) {
      for (const f of checkStandardsDocs(texts)) r.add(f.key, f.file, f.line, f.message);
    }
    return r.done();
  },
};
export default rule;

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { violations } = rule.run([], {});
  for (const v of violations) console.log(`${v.file}:${v.line} standards-docs ${v.message}`);
  console.log(`standards-docs: ${violations.length} finding(s)`);
  process.exitCode = violations.length ? 1 : 0;
}
