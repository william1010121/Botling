// node --test scripts/lint/check-report.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkReport } from "./check-report.mjs";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-report.mjs");

const STRUCTURE = "S1 done, S2 n/a, S3 done, S4 done, S5 n/a, S6 n/a, S7 done, S8 done, S9 n/a, S10 done";
const REUSE = "- **Reuse** — searched `where.mjs ndjsonLines` and grep for `split(\"\\n\")`; used `ndjsonLines` from `core/agent/ndjson.ts`.";
const ADDS = "- **Adds / Removes** — Adds: one re-export in `server.ts` (temporary, removal card C14). Removes: the `bridge.ts` mirror.";
const EXIT = "- **Exit** — `host.` uses 42 → 0 **and** forwarding members in `server.ts` 12 → 12.";
const DOCS = "- **Docs** — `docs/engine-contract.md` table row updated; nothing else made wrong.";

function report({ reuse = REUSE, adds = ADDS, exit = EXIT, docs = DOCS, structure = STRUCTURE } = {}) {
  return ["# Card X report", "", reuse, adds, exit, docs, "", "## Structure check", structure, "", "## Files touched", "- a.ts"].filter((l) => l !== null).join("\n");
}

const problems = (text) => checkReport(text).problems;

test("a complete report passes", () => {
  assert.deepEqual(problems(report()), []);
});

test("headings as section labels pass too", () => {
  const text = ["## Reuse", "searched where.mjs; used it", "## Adds / Removes", "- none", "## Exit", "lines 944 → 480, forwarding lines 3 → 3", "## Docs", "n/a", "## Structure check", STRUCTURE].join("\n");
  assert.deepEqual(problems(text), []);
});

test("a report missing Reuse fails", () => {
  const p = problems(report({ reuse: null }));
  assert.equal(p.length, 1);
  assert.match(p[0], /Reuse: section is missing/);
});

test("each of the four sections is required and may not be empty", () => {
  for (const [name, key] of [["Adds / Removes", "adds"], ["Exit", "exit"], ["Docs", "docs"]]) {
    assert.match(problems(report({ [key]: null })).join("\n"), new RegExp(`${name}: section is missing`));
  }
  const empty = ["## Reuse", "", "## Adds / Removes", "- none", "## Exit", "1 → 0 and 2 → 2", "## Docs", "n/a", "## Structure check", STRUCTURE].join("\n");
  assert.match(problems(empty).join("\n"), /Reuse is empty/);
  const todo = empty.replace("## Reuse\n", "## Reuse\nTODO\n");
  assert.match(problems(todo).join("\n"), /Reuse is empty/);
});

test("Structure check must answer S1 to S10 with done / n/a", () => {
  assert.match(problems(report({ structure: "S1 done, S2 n/a" })).join("\n"), /does not answer S3, S4, S5, S6, S7, S8, S9, S10/);
  assert.match(problems(report({ structure: STRUCTURE.replace("S7 done", "S7 maybe") })).join("\n"), /answer S7 with/);
  assert.deepEqual(problems(report({ structure: "S1–S10 done" })), []);
  const list = Array.from({ length: 10 }, (_, i) => `S${i + 1}. Rule text here. ${i % 2 ? "n/a" : "done"}`).join("\n");
  assert.deepEqual(problems(report({ structure: list })), []);
  assert.match(problems(report({ structure: null }).replace("## Structure check", "## Notes")).join("\n"), /Structure check: section is missing/);
});

test('"a later card removes this" without an id fails; with an id or a permanent reason it passes', () => {
  const bad = report({ adds: "- **Adds / Removes** — Adds: a shim in `x.ts`; a later card removes this." });
  assert.match(problems(bad).join("\n"), /temporary item \(shim\) names no removal card id/);
  const ok = report({ adds: "- **Adds / Removes** — Adds: a shim in `x.ts`; removal card C14, trigger: Core no longer calls it." });
  assert.deepEqual(problems(ok), []);
  const perm = report({ adds: "- **Adds / Removes** — Adds: a compat branch for old settings files. permanent: files on users' disks stay readable." });
  assert.deepEqual(problems(perm), []);
});

test("each marker word is caught per item and negations are not", () => {
  for (const word of ["temporary", "shim", "re-export", "compat branch", "mirror", "characterization test"]) {
    const text = report({ adds: `## Adds / Removes\n- a ${word} in x.ts` });
    assert.match(problems(text).join("\n"), /temporary item/, word);
  }
  const negated = report({ adds: "## Adds / Removes\n- No shims, no re-exports, without a mirror.\n- Removed the old compat branch." });
  assert.deepEqual(problems(negated), []);
});

test("Exit needs a before → after pair for both outcome and counter-metric", () => {
  assert.match(problems(report({ exit: "- **Exit** — host. uses 42 → 0, forwarding members not higher." })).join("\n"), /found 1/);
  assert.match(problems(report({ exit: "- **Exit** — done, fewer lines." })).join("\n"), /found 0/);
  assert.deepEqual(problems(report({ exit: "- **Exit** — lines 1,244 -> 480; forwarding lines 3 -> 3." })), []);
});

test("fenced code does not open a field and a prose 'Exit code' line is not a label", () => {
  const text = report().replace("## Files touched", "Exit code 1 on failure.\n```\n## Docs\n```\n## Files touched");
  assert.deepEqual(problems(text), []);
});

test("garbage, empty and binary input fail with a message, never a crash", () => {
  for (const input of ["", "   \n\n", "\0\0\0 binary", "###", "**", "S1 S2 S3", "→ → ->", "\u0000", "\r\n\r\n", "x".repeat(50_000)]) {
    const res = checkReport(input);
    assert.ok(res.problems.length > 0, JSON.stringify(input.slice(0, 20)));
  }
  for (const input of [undefined, null, 42, {}]) assert.ok(checkReport(input).problems.length > 0);
});

test("CLI: exit codes, --json, --ledger, bad files", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "check-report-"));
  try {
    const good = path.join(dir, "good.md");
    const bad = path.join(dir, "bad.md");
    const empty = path.join(dir, "empty.md");
    writeFileSync(good, report({ adds: "- **Adds / Removes** — Adds: a shim (removal card C14)." }));
    writeFileSync(bad, report({ reuse: null }));
    writeFileSync(empty, "");
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(run(good).status, 0);
    const failing = run(bad, good);
    assert.equal(failing.status, 1);
    assert.match(failing.stderr, /bad\.md: Reuse: section is missing/);
    assert.equal(run(empty).status, 1);
    assert.match(run(empty).stderr, /empty input/);
    assert.equal(run(path.join(dir, "missing.md")).status, 1);
    assert.match(run(dir).stderr, /not a file/);
    assert.equal(run().status, 1);
    assert.equal(run("--bogus", good).status, 1);
    const json = JSON.parse(run("--json", good).stdout);
    assert.deepEqual(Object.keys(json.fields).sort(), ["adds", "docs", "exit", "reuse", "structure"]);
    assert.equal(json.structure.S1, "done");
    assert.equal(json.exitPairs.length, 2);
    const rows = JSON.parse(run("--ledger", good).stdout);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].cardId, "C14");
    assert.equal(rows[0].file, good);
    assert.deepEqual(rows[0].markers, ["shim"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs in under one second", () => {
  const start = performance.now();
  checkReport(report().repeat(200));
  assert.ok(performance.now() - start < 1000);
});
