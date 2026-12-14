// scripts/premerge-check.mjs (docs/code-standards.md CS-03, CS-04, CS-06): what a branch needs before it merges,
// and whether the evidence passed for it holds. Temp git repositories only; no product code runs.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  boundaryHits, exitCode, judgeMutation, parseDiff, parseMutationLog, premergeCheck, signatureLines,
  type Check, type PremergeResult,
} from "../../scripts/premerge-check.mjs";

const script = resolve(dirname(fileURLToPath(import.meta.url)), "../../scripts/premerge-check.mjs");
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

const git = (repo: string, ...args: string[]) =>
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();

function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "premerge-")));
  dirs.push(dir);
  return dir;
}

function write(repo: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
}

function commit(repo: string, files: Record<string, string>, message: string): string {
  write(repo, files);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

/** main with one file, a branch `b` off it; main moves on by one commit after the branch starts. */
function repoWithBranch(branchFiles: Record<string, string>): { repo: string; main: string } {
  const repo = temp();
  git(repo, "init", "-q", "-b", "main");
  commit(repo, { "desktop/src/core/a.ts": "const a = 1;\n" }, "start");
  git(repo, "checkout", "-q", "-b", "b");
  commit(repo, branchFiles, "branch work");
  git(repo, "checkout", "-q", "main");
  const main = commit(repo, { "desktop/src/core/other.ts": "const o = 2;\n" }, "main moves");
  git(repo, "checkout", "-q", "b");
  return { repo, main };
}

const merge = (repo: string) => { git(repo, "merge", "-q", "--no-edit", "main"); return git(repo, "rev-parse", "HEAD"); };
const check = (result: PremergeResult, id: Check["id"]) => result.checks.find((c) => c.id === id)!;

let logCount = 0;
/** A remote-test log named like the real ones (`<date>-<time>-<run>-<sha8>.log`); every call gets its own file. */
function log(dir: string, sha: string, lines: string[]): string {
  const path = join(dir, `20261215-000000-${++logCount}-${sha.slice(0, 8)}.log`);
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}
const TESTS_PASS = ["remote-test: PASS (exit 0) in 40s", "remote-test: files 2 passed, 0 failed; tests 9 passed, 0 failed, 0 skipped"];
const TYPECHECK_PASS = ["remote-test: typecheck: npm run typecheck", "remote-test: typecheck PASS in 28s", "remote-test: PASS (exit 0) in 30s"];

const GRANT = "export function allow(grants: Map<string, boolean>, id: string): boolean {\n  if (!grants.get(id)) throw new Error(\"revoked\");\n  return true;\n}\n";

describe("premerge-check: CS-04 the merged tree", () => {
  it("asks for main to be merged in first, and the gate fails until it is", () => {
    const { repo } = repoWithBranch({ "desktop/src/core/b.ts": "const b = 1;\n" });
    const before = premergeCheck({ root: repo });
    expect(check(before, "merged").status).toBe("needed");
    expect(exitCode(before, false)).toBe(0);
    expect(exitCode(before, true)).toBe(1);
    merge(repo);
    expect(check(premergeCheck({ root: repo }), "merged").status).toBe("ok");
  });

  it("accepts a passing test log of the merged commit and refuses one from before the merge, a typecheck-only log, or code changed after it", () => {
    const { repo } = repoWithBranch({ "desktop/src/core/b.ts": "const b = 1;\n" });
    const logs = temp();
    const unmerged = git(repo, "rev-parse", "HEAD");
    const merged = merge(repo);
    expect(check(premergeCheck({ root: repo, tested: log(logs, merged, TESTS_PASS) }), "tested").status).toBe("ok");

    const early = check(premergeCheck({ root: repo, tested: log(logs, unmerged, TESTS_PASS) }), "tested");
    expect(early.status).toBe("fail");
    expect(early.detail).toMatch(/does not contain the base/);
    expect(early.detail).toMatch(/code changed after the run/);

    const typecheckOnly = check(premergeCheck({ root: repo, tested: log(logs, merged, TYPECHECK_PASS) }), "tested");
    expect(typecheckOnly.status).toBe("fail");
    expect(typecheckOnly.detail).toMatch(/ran no tests/);

    const failed = check(premergeCheck({ root: repo, tested: log(logs, merged, ["remote-test: FAIL (exit 1) in 9s", "remote-test: files 1 passed, 1 failed"]) }), "tested");
    expect(failed.detail).toMatch(/not a PASS/);

    commit(repo, { "docs/note.md": "a note\n" }, "docs after the run");
    expect(check(premergeCheck({ root: repo, tested: log(logs, merged, TESTS_PASS) }), "tested").status).toBe("ok");
    commit(repo, { "desktop/src/core/b.ts": "const b = 2;\n" }, "code after the run");
    expect(check(premergeCheck({ root: repo, tested: log(logs, merged, TESTS_PASS) }), "tested").status).toBe("fail");
  });
});

describe("premerge-check: CS-03 boundary diffs and their mutation log", () => {
  it("names a boundary by path or by a changed line, and leaves UI, tests, docs, prompts and comments out", () => {
    const parsed = parseDiff("diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -3 +3,2 @@\n-old\n+new\n+more\n");
    expect(parsed).toEqual([{ path: "x.ts", status: "M", lines: [{ sign: "-", line: 3, text: "old" }, { sign: "+", line: 3, text: "new" }, { sign: "+", line: 4, text: "more" }] }]);
    const file = (path: string, ...texts: string[]) => ({ path, status: "M" as const, lines: texts.map((text, i) => ({ sign: "+" as const, line: i + 1, text })) });
    expect(boundaryHits(file("desktop/src/core/grants.ts", "const x = 1;")).map((h) => h.kind)).toContain("authorization");
    expect(boundaryHits(file("desktop/src/core/x.ts", "  fd = openSync(p, O_NOFOLLOW);")).map((h) => h.kind)).toEqual(["file-write/path"]);
    expect(boundaryHits(file("desktop/src/core/x.ts", "  // the grant is checked again here", "  const s = \"no permission\";"))).toEqual([]);
    expect(boundaryHits(file("desktop/src/core/x.ts", "import { lstatSync, openSync } from \"node:fs\";", "  closeSync, constants, fstatSync,", "} from \"node:fs\";"))).toEqual([]);
    expect(boundaryHits(file("desktop/src/renderer/Panel.tsx", "writeFileSync(p, s);"))).toEqual([]);
    expect(boundaryHits(file("desktop/test/unit/grants.test.ts", "revoke(grant);"))).toEqual([]);
    expect(boundaryHits(file("desktop/src/core/prompt-arch/brief.ts", "revoke(grant);"))).toEqual([]);
    expect(boundaryHits(file("docs/grants.md", "revoke(grant);"))).toEqual([]);
  });

  it("needs a mutation log on a boundary diff; survivors, a failed baseline or no log fail; a re-run of the survivors that kills them passes", () => {
    const { repo } = repoWithBranch({ "desktop/src/core/grants.ts": GRANT });
    const sha = merge(repo);
    const needed = check(premergeCheck({ root: repo }), "mutation");
    expect(needed.status).toBe("needed");
    expect(needed.detail).toMatch(/authorization/);

    const logs = temp();
    const first = join(logs, "summary.md");
    writeFileSync(first, `# Mutation run x\n\n- baseline: passed\n- commit: ${sha}\n- 2 mutants: 1 killed (1 by tests, 0 by build failure), 1 survived, 0 invalid, 0 not evaluated\n\n| id | status | file | note |\n|---|---|---|---|\n| m1 | killed | src/core/grants.ts | no throw |\n| m2 | survived | src/core/grants.ts | always true |\n`);
    const failing = check(premergeCheck({ root: repo, mutationLogs: [first] }), "mutation");
    expect(failing.status).toBe("fail");
    expect(failing.detail).toMatch(/m2 \(survived\)/);

    const rerun = join(logs, "rerun.log");
    writeFileSync(rerun, `baseline passed; 1 mutants; commit ${sha}\nm2: killed (tests)\nmutation: 1 killed, 0 survived, 0 invalid, 0 not evaluated; baseline passed\n`);
    expect(check(premergeCheck({ root: repo, mutationLogs: [first, rerun] }), "mutation").status).toBe("ok");

    const voided = join(logs, "void.json");
    writeFileSync(voided, JSON.stringify({ baseline: "FAILED (exit 1)", commit: sha, counts: { killed: 0, survived: 0, invalid: 0, notEvaluated: 2 }, results: [{ id: "m1", status: "not-evaluated" }, { id: "m2", status: "not-evaluated" }] }));
    expect(check(premergeCheck({ root: repo, mutationLogs: [voided] }), "mutation").detail).toMatch(/baseline FAILED/);
  });

  it("binds a mutation log to its commit: none recorded, not in the history, or boundary code changed after it fails; a merge of main or other code after it does not", () => {
    const { repo } = repoWithBranch({ "desktop/src/core/grants.ts": GRANT });
    const logs = temp();
    const clean = (sha: string) => { const path = join(logs, `r-${sha.slice(0, 8)}-${++logCount}.json`); writeFileSync(path, JSON.stringify({ baseline: "passed", commit: sha, results: [{ id: "m1", status: "killed" }] })); return path; };
    const ran = git(repo, "rev-parse", "HEAD");
    merge(repo);
    expect(check(premergeCheck({ root: repo, mutationLogs: [clean(ran)] }), "mutation").status).toBe("ok");

    const unbound = join(logs, "unbound.json");
    writeFileSync(unbound, JSON.stringify({ baseline: "passed", results: [{ id: "m1", status: "killed" }] }));
    expect(check(premergeCheck({ root: repo, mutationLogs: [unbound] }), "mutation").detail).toMatch(/no commit recorded/);
    expect(check(premergeCheck({ root: repo, mutationLogs: [clean("0123456789abcdef0123456789abcdef01234567")] }), "mutation").detail).toMatch(/not in this repository/);

    commit(repo, { "desktop/src/core/notes.ts": "const n = 1;\n" }, "non-boundary work after the run");
    expect(check(premergeCheck({ root: repo, mutationLogs: [clean(ran)] }), "mutation").status).toBe("ok");
    const fixed = commit(repo, { "desktop/src/core/grants.ts": GRANT.replace("revoked", "gone") }, "the guard changes after the run");
    const stale = check(premergeCheck({ root: repo, mutationLogs: [clean(ran)] }), "mutation");
    expect(stale.status).toBe("fail");
    expect(stale.detail).toMatch(/boundary code changed after the last mutation run/);
    expect(check(premergeCheck({ root: repo, mutationLogs: [clean(ran), clean(fixed)] }), "mutation").status).toBe("ok");
  });

  it("reads all three output forms of run.mjs alike", () => {
    expect(judgeMutation([parseMutationLog("mutation: 3 killed, 0 survived, 0 invalid, 0 not evaluated; baseline passed\n", "x.log")]).ok).toBe(true);
    expect(judgeMutation([parseMutationLog("mutation: 2 killed, 1 survived, 0 invalid, 0 not evaluated; baseline passed\n", "x.log")]).ok).toBe(false);
    expect(judgeMutation([parseMutationLog(JSON.stringify({ baseline: "passed", results: [{ id: "a", status: "killed" }] }), "result.json")]).ok).toBe(true);
    expect(judgeMutation([parseMutationLog("nothing here\n", "x.log")]).ok).toBe(false);
  });

  it("a waived mutation check passes the gate with the reason shown; bad evidence cannot be waived", () => {
    const { repo } = repoWithBranch({ "desktop/src/core/grants.ts": GRANT });
    const merged = merge(repo);
    const logs = temp();
    const result = premergeCheck({ root: repo, tested: log(logs, merged, TESTS_PASS), typecheck: log(logs, merged, TYPECHECK_PASS), waive: { mutation: "only a log message changed" } });
    expect(check(result, "mutation")).toMatchObject({ status: "waived", detail: expect.stringContaining("only a log message changed") });
    expect(exitCode(result, true)).toBe(0);
    const bad = join(logs, "bad.log");
    writeFileSync(bad, "mutation: 0 killed, 1 survived, 0 invalid, 0 not evaluated; baseline passed\n");
    expect(check(premergeCheck({ root: repo, mutationLogs: [bad], waive: { mutation: "x" } }), "mutation").status).toBe("fail");
  });
});

describe("premerge-check: CS-06 TypeScript contract changes and CS-02 advice", () => {
  it("asks for --typecheck-only when an export or a signature changes, not for a comment", () => {
    const file = (path: string, ...texts: string[]) => ({ path, status: "M" as const, lines: texts.map((text, i) => ({ sign: "+" as const, line: i + 1, text })) });
    expect(signatureLines(file("desktop/src/core/x.ts", "export interface X { a?: string | null }"))).toHaveLength(1);
    expect(signatureLines(file("desktop/src/core/x.ts", "// export interface X", "const y = 1;"))).toEqual([]);
    expect(signatureLines(file("desktop/src/core/x.css", "export interface X"))).toEqual([]);
    const { repo } = repoWithBranch({ "desktop/src/core/b.ts": "export function b(): number { return 1; }\n" });
    const merged = merge(repo);
    expect(check(premergeCheck({ root: repo }), "typecheck").status).toBe("needed");
    const logs = temp();
    expect(check(premergeCheck({ root: repo, typecheck: log(logs, merged, TYPECHECK_PASS) }), "typecheck").status).toBe("ok");
    expect(check(premergeCheck({ root: repo, typecheck: log(logs, merged, TESTS_PASS) }), "typecheck").detail).toMatch(/no "typecheck PASS"/);
  });

  it("lists awaits added in authority code as advice that never fails", () => {
    const { repo } = repoWithBranch({ "desktop/src/core/grants.ts": `${GRANT}export async function run(grants: Map<string, boolean>, id: string) {\n  allow(grants, id);\n  await download();\n  install();\n}\n` });
    merge(repo);
    const result = premergeCheck({ root: repo });
    expect(check(result, "awaits")).toMatchObject({ status: "advice", items: [expect.objectContaining({ text: "await download();" })] });
    expect(result.checks.filter((c) => c.status === "fail")).toEqual([]);
  });

  it("the CLI exits 1 under --gate while evidence is missing and 2 on a bad argument", () => {
    const { repo } = repoWithBranch({ "desktop/src/core/grants.ts": GRANT });
    merge(repo);
    const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: "utf8" });
    const plain = run();
    expect(plain.status).toBe(0);
    expect(plain.stdout).toMatch(/CS-03\s+mutation\s+needed/);
    expect(run("--gate").status).toBe(1);
    expect(run("--waive", "merged=x").status).toBe(2);
  });
});
