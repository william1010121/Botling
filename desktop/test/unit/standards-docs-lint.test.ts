// The standards-docs lint rule (docs/code-standards.md "Mechanical checks"): the pasted summary lists every live hard
// rule and stays small, and LESSONS.md keeps rules only while its evidence lives in lessons-evidence.md.
import { describe, expect, it } from "vitest";
import rule, { checkStandardsDocs, SUMMARY_MAX_BYTES } from "../../scripts/lint/rules/standards-docs.mjs";
import { evaluate, evidenceLines, liveRules, shareRatio, type EvidenceLine } from "../../scripts/lessons-share.mjs";

const standards = [
  "## CS-01 · Keys from data use Object.hasOwn   (from L-003, promoted 2026-11-18)",
  "## CS-09 · → CS-03: merged 2026-12-15 (was: a baseline first)",
  "## CS-03 · A boundary diff merges with a clean mutation log   (from L-010, promoted 2026-11-18)",
  "```markdown",
  "## CS-01 · <one-line rule>   (from L-NNN, promoted YYYY-MM-DD)",
  "```",
].join("\n");
const summary = "# Summary\n- **CS-01** [wire] keys.\n- **CS-03** [machine] mutation log.\nGone: CS-09 → CS-03.\n";
const lessons = "# Lessons\n## L-001 · Paths\n- Rule: x\n- Evidence: 1 line(s) on 1 day(s), last 2026-11-15\n";
const evidence = "# Archive\n## L-001 · Paths\n- Evidence:\n  - 2026-11-15 | rework | x | fix `abc1234`\n";
const keys = (texts: Partial<Parameters<typeof checkStandardsDocs>[0]>) =>
  checkStandardsDocs({ standards, summary, lessons, evidence, ...texts }).map((f) => f.key);

describe("standards-docs lint rule", () => {
  it("passes when the summary lists exactly the live rules and the evidence is archived", () => {
    expect(keys({})).toEqual([]);
  });

  it("fails on a live rule missing from the summary and on a tombstoned or unknown id listed there", () => {
    expect(keys({ summary: "- **CS-01** keys.\n" })).toEqual(["summary-missing|CS-03"]);
    expect(keys({ summary: `${summary}- **CS-09** baseline.\n- **CS-42** nothing.\n` })).toEqual(["summary-stale|CS-09", "summary-stale|CS-42"]);
  });

  it("fails when the summary grows past its byte cap", () => {
    expect(keys({ summary: `${summary}${"x".repeat(SUMMARY_MAX_BYTES)}\n` })).toEqual(["summary-size"]);
  });

  it("fails on an evidence line written into LESSONS.md and on a lesson the archive does not have", () => {
    expect(keys({ lessons: `${lessons}  - 2026-12-16 | rework | y | fix \`def5678\`\n## L-002 · New\n` })).toEqual(["lessons-evidence-inline", "lessons-archive-heading|L-002"]);
  });

  it("fails when a lesson's Evidence count line does not match a recount of its archive lines", () => {
    expect(keys({ lessons: lessons.replace("1 line(s) on 1 day(s)", "2 line(s) on 1 day(s)") })).toEqual(["lessons-count|L-001"]);
    expect(keys({ evidence: `${evidence}  - 2026-11-20 | rework | z | fix \`fed4321\`\n` })).toEqual(["lessons-count|L-001"]);
    expect(keys({ lessons: lessons.replace(/- Evidence: .*\n/, "") })).toEqual(["lessons-count|L-001"]);
  });

  it("holds on the repository's own documents", () => {
    expect(rule.run([], {}).violations).toEqual([]);
  });
});

describe("lessons-share (the retro's before/after share method)", () => {
  it("reproduces the impact analysis of 2026-12-15 (CS-02 0.28 [0.12–0.66], CS-13 3.78 [1.29–11.08])", () => {
    expect(shareRatio(8, 250, 12, 104)).toEqual({ ratio: 0.28, low: 0.12, high: 0.66 });
    expect(shareRatio(16, 182, 4, 172)).toEqual({ ratio: 3.78, low: 1.29, high: 11.08 });
  });

  it("reads live rules, folded lessons, the split date and the gate rows; skips tombstones and the format example", () => {
    const standards = [
      "## CS-03 · A boundary diff merges with a clean log   (from L-010, promoted 2026-11-18; held by a script 2026-12-15)",
      "## CS-09 · → CS-03: merged 2026-12-15 (was: x)",
      "## CS-12 · Refuse when input is missing   (from L-009, promoted 2026-11-27; heading said \"proposed\" until 2026-12-15)",
      "## CS-01 · <one-line rule>   (from L-NNN, promoted YYYY-MM-DD)",
      "| CS-03 boundary log | `lint:premerge` | 2026-12-29 | [check: desktop/test/unit/premerge-check.test.ts] |",
      "| CS-12 refuse | reviewer reads the test | 2026-12-29 | [review] |",
    ].join("\n");
    const lessons = "## L-010 · Guards\n- Status: promoted → CS-03\n## L-012 · Fix probes\n- Status: folded → CS-03 (x)\n## L-017 · Baseline\n- Rule: r\n- Status: folded → CS-03\n";
    expect(liveRules(standards, lessons)).toEqual([
      { id: "CS-03", lesson: "L-010", folded: ["L-012", "L-017"], split: "2026-12-15", reevaluate: "2026-12-29", gate: true },
      { id: "CS-12", lesson: "L-009", folded: [], split: "2026-11-27", reevaluate: "2026-12-29", gate: false },
    ]);
  });

  it("gives each verdict, counts only bad merges for a gate rule, and never calls zero recurrences 'no effect'", () => {
    const archive = "## L-001 · A\n- Evidence:\n  - 2026-11-01 | rework | x | fix `a`\n## L-002 · B\n- Evidence:\n  - 2026-11-02 | bad-merge | y | fix `b`\n## Watch list\n  - 2026-11-03 | rework | not a lesson |\n";
    expect(evidenceLines(archive)).toEqual([{ lesson: "L-001", date: "2026-11-01", category: "rework" }, { lesson: "L-002", date: "2026-11-02", category: "bad-merge" }]);
    const rule = { id: "CS-99", lesson: "L-001", folded: [], split: "2026-11-10", reevaluate: "2026-11-24", gate: false };
    const lines = (own: [string, number][], other: [string, number][]): EvidenceLine[] => [
      ...own.flatMap(([date, n]) => Array.from({ length: n }, () => ({ lesson: "L-001", date, category: "rework" }))),
      ...other.flatMap(([date, n]) => Array.from({ length: n }, () => ({ lesson: "L-002", date, category: "rework" }))),
    ];
    expect(evaluate(rule, lines([["2026-11-05", 3]], [["2026-11-05", 10]]), "2026-11-20").verdict).toBe("too early");
    const none = evaluate(rule, lines([["2026-11-05", 5], ["2026-11-20", 6]], [["2026-11-05", 10], ["2026-11-20", 10]]), "2026-11-24");
    expect(none).toMatchObject({ verdict: "no effect", due: true, before: "5/15", after: "6/16" });
    expect(evaluate(rule, lines([["2026-11-05", 12], ["2026-11-20", 1]], [["2026-11-05", 10], ["2026-11-20", 60]]), "2026-11-24").verdict).toBe("effect");
    expect(evaluate(rule, lines([["2026-11-05", 1]], [["2026-11-05", 2], ["2026-11-20", 3]]), "2026-11-24").verdict).toBe("inconclusive");
    const gate = evaluate({ ...rule, gate: true }, [...lines([["2026-11-05", 4]], [["2026-11-05", 4]]), { lesson: "L-001", date: "2026-11-05", category: "bad-merge" }], "2026-11-24");
    expect(gate).toMatchObject({ counted: "bad-merge", before: "1/1", after: "0/0" });
  });
});
