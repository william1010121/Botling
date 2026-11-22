// TEMPORARY review harness (L-010, CS-09) for bot/checkpoint-msg: one run, one connection. The related test file once with no
// mutant (the baseline: a failure voids the batch), then each mutant in turn (patch src, run the file, restore). Each mutant is
// judged twice from one run: by the implementer's tests (every test in the file except "review probe") and by the review probe.
// worker-core-core.test.ts imports src directly (no out/), so no rebuild is needed per mutant. Removed again before the merge.
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const FILE = "test/unit/worker-core-core.test.ts";
const CORE = "src/core/worker-core/core.ts";
const PROBE = "review probe";

/** [name, from, to] — all in CORE */
const MUTANTS: Array<[string, string, string]> = [
  ["R0 RED: old message", "throw new Error(checkpointRefusal(args, outcome));", 'throw new Error("Checkpoint outcome and concrete evidence required.");'],
  ["Q1 no truncation", "return text.length > 40 ? `${text.slice(0, 40)}…` : text;", "return text;"],
  ["Q2 cut at 41", "return text.length > 40 ? `${text.slice(0, 40)}…` : text;", "return text.length > 41 ? `${text.slice(0, 41)}…` : text;"],
  ["Q3 cut at 200", "return text.length > 40 ? `${text.slice(0, 40)}…` : text;", "return text.length > 200 ? `${text.slice(0, 200)}…` : text;"],
  ["Q4 String, not JSON.stringify", "try { text = JSON.stringify(value) ?? String(value); } catch { text = String(value); }", "text = String(value);"],
  ["Q5 no ?? String", "try { text = JSON.stringify(value) ?? String(value); } catch { text = String(value); }", "try { text = JSON.stringify(value) as string; } catch { text = String(value); }"],
  ["Q6 no try/catch", "try { text = JSON.stringify(value) ?? String(value); } catch { text = String(value); }", "text = JSON.stringify(value) ?? String(value);"],
  ["Q7 quoteShort no undefined case", '  if (value === undefined) return "nothing";\n  let text', "  let text"],
  ["K1 receivedKind no undefined case", '  if (value === undefined) return "nothing";\n  if (value === null)', "  if (value === null)"],
  ["K2 receivedKind no null case", '  if (value === null) return "null";\n', ""],
  ["K3 receivedKind no array case", '  if (Array.isArray(value)) return "a list";\n', ""],
  ["K4 receivedKind every kind 'an object'", 'return typeof value === "object" ? "an object" : `a ${typeof value}`;', 'return "an object";'],
  ["C1 no old sentence", 'const parts = ["Checkpoint outcome and concrete evidence required."];', "const parts: string[] = [];"],
  ["C2 outcome condition inverted", "  if (!(CHECKPOINT_OUTCOMES as readonly string[]).includes(outcome))\n    parts.push(", "  if ((CHECKPOINT_OUTCOMES as readonly string[]).includes(outcome))\n    parts.push("],
  ["C3 outcome part always", "  if (!(CHECKPOINT_OUTCOMES as readonly string[]).includes(outcome))\n    parts.push(", "  if (true)\n    parts.push("],
  ["C4 quote String(outcome)", "(received ${quoteShort(args.outcome)})", "(received ${quoteShort(outcome)})"],
  ["C5 evidence type check inverted", 'if (typeof evidence !== "string") parts.push(', 'if (typeof evidence === "string") parts.push('],
  ["C6 no empty-evidence part", '  else if (!evidence.trim()) parts.push("evidence must not be empty: state the concrete check you made.");\n', ""],
  ["C7 no too-long part", "  else if (evidence.length > MAX_EVIDENCE) parts.push(`evidence is ${evidence.length} characters; the limit is ${MAX_EVIDENCE}. Shorten it.`);\n", ""],
  ["C8 evidence echoed", "parts.push(`evidence is ${evidence.length} characters;", "parts.push(`evidence is ${evidence} characters;"],
  ["C9 outcomes unquoted", "CHECKPOINT_OUTCOMES.map((o) => JSON.stringify(o)).join", "CHECKPOINT_OUTCOMES.map((o) => o).join"],
  ["C10 parts joined by newline", 'return parts.join(" ");', 'return parts.join("\\n");'],
  ["M1 limit 15999", "const MAX_EVIDENCE = 16_000;", "const MAX_EVIDENCE = 15_999;"],
  ["M2 limit 16001", "const MAX_EVIDENCE = 16_000;", "const MAX_EVIDENCE = 16_001;"],
  ["N1 hint for null arguments", 'if (typeof nested === "object" && nested !== null) parts.push', 'if (typeof nested === "object") parts.push'],
  ["N2 hint for any arguments", 'if (typeof nested === "object" && nested !== null) parts.push', "if (nested !== undefined && nested !== null) parts.push"],
  ["N3 hint always", 'if (typeof nested === "object" && nested !== null) parts.push', "if (true) parts.push"],
  ["N4 hint never", 'if (typeof nested === "object" && nested !== null) parts.push', "if (false) parts.push"],
  ["N5 no hint for a list", 'if (typeof nested === "object" && nested !== null) parts.push', 'if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) parts.push'],
];

type Res = { code: number; failed: string[]; ran: number };
const run = (): Res => {
  const out = join(mkdtempSync(join(tmpdir(), "ckmut-")), "r.json");
  const p = spawnSync("npx", ["vitest", "run", FILE, "--reporter=json", `--outputFile=${out}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let failed: string[] = []; let ran = 0;
  try {
    const json = JSON.parse(readFileSync(out, "utf8")) as { testResults: Array<{ message?: string; assertionResults: Array<{ status: string; fullName: string }> }> };
    for (const file of json.testResults) {
      for (const a of file.assertionResults) { ran++; if (a.status === "failed") failed.push(a.fullName); }
      if (file.assertionResults.length === 0 && file.message) failed.push(`FILE ERROR: ${file.message.split("\n")[0]}`);
    }
  } catch (error) { failed = [`NO RESULT: ${(error as Error).message} ${p.stderr.slice(-400)}`]; }
  return { code: p.status ?? 1, failed, ran };
};
const count = (text: string, part: string) => text.split(part).length - 1;

describe("checkpoint-msg mutation batch", () => {
  it("baseline, then each mutant", () => {
    const base = run();
    console.log(`MUTATION baseline: ${base.code === 0 && base.failed.length === 0 ? "PASS" : "FAIL"} (${base.ran} tests) ${base.failed.join(" | ")}`);
    expect(base.code, "baseline fails: the batch is void").toBe(0);
    expect(base.failed).toEqual([]);
    const original = readFileSync(CORE, "utf8");
    const lines: string[] = [];
    try {
      for (const [name, from, to] of MUTANTS) {
        if (count(original, from) !== 1) { lines.push(`MUTATION ${name}: NOT APPLIED (${count(original, from)} matches)`); continue; }
        writeFileSync(CORE, original.replace(from, to));
        const r = run();
        writeFileSync(CORE, original);
        const impl = r.failed.filter((n) => !n.includes(PROBE));
        const probe = r.failed.filter((n) => n.includes(PROBE));
        const verdict = impl.length ? "KILLED by implementer tests" : probe.length ? "SURVIVED implementer tests, KILLED by review probe" : "SURVIVED";
        lines.push(`MUTATION ${name}: ${verdict} [impl ${impl.length}, probe ${probe.length}] ${impl.concat(probe).slice(0, 3).join(" | ").slice(0, 300)}`);
      }
    } finally { writeFileSync(CORE, original); }
    console.log(lines.join("\n"));
  }, 1_800_000);
});
