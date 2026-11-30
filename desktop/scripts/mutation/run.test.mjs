// Tests for the mutation harness. They use only temp git repos and a fake test command (no vitest, no product code):
//   node --test scripts/mutation/run.test.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseBatch, countMatches, InputError } from "./run.mjs";

const RUN = join(dirname(fileURLToPath(import.meta.url)), "run.mjs");
const GUARD = "if (!allowed) throw new Error('denied');";

// A tiny repo: src/guard.js holds a guard; fake-test.mjs "passes" unless the guard is gone or `BROKEN` is in the file.
const scratch = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

function makeRepo() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "mutation-test-")));
  scratch.push(parent);
  const root = join(parent, "repo");
  mkdirSync(root);
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "src", "guard.js"), `export function check(allowed) {\n  ${GUARD}\n  return 'ok'; // tail\n}\n`);
  writeFileSync(join(root, "src", "other.js"), "export const unguarded = 1;\n");
  writeFileSync(join(root, "test", "a.test.js"), "// placeholder\n");
  writeFileSync(join(root, "fake-test.mjs"), [
    "import { readFileSync, existsSync, appendFileSync } from 'node:fs';",
    "if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, process.argv.slice(2).join(' ') + '\\n');",
    "const guard = readFileSync('src/guard.js', 'utf8');",
    "if (existsSync('.baseline-broken')) process.exit(1);",
    "if (!guard.includes('denied') || guard.includes('BROKEN')) process.exit(1);",
    "process.exit(0);",
  ].join("\n"));
  writeFileSync(join(root, ".gitignore"), "out/\n");
  const run = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  run("init", "-q");
  run("add", "-A");
  run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  return { root, git: run };
}

function batch(mutants, extra = {}) {
  return { tests: ["test/a.test.js"], build: false, mutants, ...extra };
}

function harness(root, input, args = [], env = {}) {
  const inputFile = join(root, "..", `${root.split("/").pop()}-input.json`);
  writeFileSync(inputFile, JSON.stringify(input));
  const out = join(root, "..", `${root.split("/").pop()}-out`);
  const result = spawnSync(process.execPath, [RUN, inputFile, "--out", out, "--test-cmd", "node fake-test.mjs", ...args], {
    cwd: root, encoding: "utf8", env: { ...process.env, ...env },
  });
  return { ...result, out, report: existsSync(join(out, "result.json")) ? JSON.parse(readFileSync(join(out, "result.json"), "utf8")) : undefined };
}

const byId = (report, id) => report.results.find((result) => result.id === id);
const clean = (repo) => repo.git("status", "--porcelain", "--untracked-files=no").stdout.trim() === "";

test("parseBatch accepts a well-formed batch and defaults build to true", () => {
  const parsed = parseBatch({ tests: ["t.test.ts"], mutants: [{ id: "a", file: "f.ts", find: "x", replace: "y", why: "w" }] });
  assert.equal(parsed.build, true);
  assert.deepEqual(parsed.mutants, [{ id: "a", file: "f.ts", find: "x", replace: "y", why: "w" }]);
});

test("parseBatch rejects malformed input", () => {
  const ok = { id: "a", file: "f", find: "x", replace: "y" };
  for (const bad of [
    null, [], { tests: [], mutants: [ok] }, { tests: ["-x"], mutants: [ok] }, { tests: ["t"], mutants: [] },
    { tests: ["t"], mutants: [{ ...ok, find: "" }] }, { tests: ["t"], mutants: [{ ...ok, replace: 1 }] },
    { tests: ["t"], mutants: [ok, ok] }, { tests: ["t"], build: "yes", mutants: [ok] },
  ]) assert.throws(() => parseBatch(bad), InputError);
});

test("countMatches counts exact non-overlapping occurrences", () => {
  assert.equal(countMatches("abcabc", "abc"), 2);
  assert.equal(countMatches("aaa", "aa"), 1);
  assert.equal(countMatches("abc", ""), 0);
});

test("dry-run: a find that matches once is ok; zero or many matches and bad files are invalid; nothing is run", () => {
  const repo = makeRepo();
  const mutants = [
    { id: "once", file: "src/guard.js", find: GUARD, replace: "" },
    { id: "none", file: "src/guard.js", find: "not there", replace: "x" },
    { id: "twice", file: "src/guard.js", find: "e", replace: "E" },
    { id: "escape", file: "../outside.js", find: "x", replace: "y" },
    { id: "missing", file: "src/nope.js", find: "x", replace: "y" },
    { id: "same", file: "src/other.js", find: "unguarded", replace: "unguarded" },
  ];
  const result = harness(repo.root, batch(mutants), ["--dry-run"], { FAKE_LOG: join(repo.root, "..", "dry.log") });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /ok\s+once/);
  for (const id of ["none", "twice", "escape", "missing", "same"]) assert.match(result.stdout, new RegExp(`INVALID ${id}`));
  assert.match(result.stdout, /matched 0 times/);
  assert.match(result.stdout, /matched \d+ times/);
  assert.equal(result.report, undefined, "dry-run writes no result");
  assert.ok(clean(repo));
  assert.equal(existsSync(join(repo.root, "..", "dry.log")), false, "dry-run ran no test");
});

test("dry-run of only valid mutants exits 0", () => {
  const repo = makeRepo();
  const result = harness(repo.root, batch([{ id: "once", file: "src/guard.js", find: GUARD, replace: "" }]), ["--dry-run"]);
  assert.equal(result.status, 0, result.stdout);
});

test("bad input exits 2 and a missing test file is refused", () => {
  const repo = makeRepo();
  assert.equal(harness(repo.root, { tests: [], mutants: [] }).status, 2);
  assert.equal(harness(repo.root, batch([{ id: "a", file: "src/guard.js", find: GUARD, replace: "" }], { tests: ["test/missing.test.js"] })).status, 2);
});

test("a killed mutant, a survivor and an invalid mutant are told apart; files are restored; survivors.json re-runs exactly the survivors", () => {
  const repo = makeRepo();
  const mutants = [
    { id: "drop-guard", file: "src/guard.js", find: GUARD, replace: "", why: "the guard" },
    { id: "tail", file: "src/guard.js", find: "// tail", replace: "// changed", why: "equivalent: a comment" },
    { id: "bad", file: "src/other.js", find: "absent", replace: "x" },
  ];
  const result = harness(repo.root, batch(mutants));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.report.baseline, "passed");
  assert.deepEqual(result.report.counts, { total: 3, killed: 1, killedByTests: 1, killedByBuild: 0, survived: 1, invalid: 1, notEvaluated: 0 });
  assert.equal(byId(result.report, "drop-guard").status, "killed");
  assert.equal(byId(result.report, "tail").status, "survived");
  assert.equal(byId(result.report, "bad").status, "invalid");
  assert.ok(clean(repo), "every mutated file is restored");
  assert.ok(readFileSync(join(repo.root, "src/guard.js"), "utf8").includes(GUARD));
  assert.match(readFileSync(join(result.out, "summary.md"), "utf8"), /survived/);
  const survivors = JSON.parse(readFileSync(join(result.out, "survivors.json"), "utf8"));
  assert.deepEqual(survivors.mutants.map((mutant) => mutant.id), ["tail"]);
  assert.deepEqual(survivors.tests, ["test/a.test.js"]);

  const again = spawnSync(process.execPath, [RUN, "--only-survivors", result.out, "--out", `${result.out}-2`, "--test-cmd", "node fake-test.mjs"], { cwd: repo.root, encoding: "utf8" });
  assert.equal(again.status, 1, again.stdout);
  const second = JSON.parse(readFileSync(join(`${result.out}-2`, "result.json"), "utf8"));
  assert.deepEqual(second.results.map((entry) => [entry.id, entry.status]), [["tail", "survived"]]);
});

test("all mutants killed exits 0", () => {
  const repo = makeRepo();
  const result = harness(repo.root, batch([{ id: "drop-guard", file: "src/guard.js", find: GUARD, replace: "" }]));
  assert.equal(result.status, 0, result.stdout);
});

test("a failing baseline stops the batch with exit 2 and judges nothing", () => {
  const repo = makeRepo();
  // The fake test fails on a no-mutant run when .baseline-broken exists; it is untracked, so the tree still counts as clean.
  writeFileSync(join(repo.root, ".baseline-broken"), "");
  const result = harness(repo.root, batch([{ id: "drop-guard", file: "src/guard.js", find: GUARD, replace: "" }]), [], { FAKE_LOG: join(repo.root, "..", "base.log") });
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.report.baseline, /FAILED/);
  assert.equal(byId(result.report, "drop-guard").status, "not-evaluated", "a mutant is never 'killed' by a broken baseline");
  assert.equal(readFileSync(join(repo.root, "..", "base.log"), "utf8").trim().split("\n").length, 1, "only the baseline ran");
  assert.ok(clean(repo));
});

test("a dirty tree is refused before anything runs", () => {
  const repo = makeRepo();
  writeFileSync(join(repo.root, "src/other.js"), "export const unguarded = 2;\n");
  const result = harness(repo.root, batch([{ id: "m", file: "src/guard.js", find: GUARD, replace: "" }]));
  assert.equal(result.status, 2);
  assert.match(result.stdout, /dirty git tree/);
  assert.equal(result.report, undefined);
});

test("the test files are passed to the test command", () => {
  const repo = makeRepo();
  const log = join(repo.root, "..", "args.log");
  harness(repo.root, batch([{ id: "m", file: "src/guard.js", find: GUARD, replace: "" }]), [], { FAKE_LOG: log });
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["test/a.test.js", "test/a.test.js"]);
});

test("build: a mutant that does not build is killed by the build (reported separately); the build reruns after each restore", () => {
  const repo = makeRepo();
  writeFileSync(join(repo.root, "build.mjs"), [
    "import { readFileSync, appendFileSync } from 'node:fs';",
    "appendFileSync(process.env.BUILD_LOG, readFileSync('src/other.js', 'utf8').includes('SYNTAX') ? 'mutant\\n' : 'clean\\n');",
    "process.exit(readFileSync('src/other.js', 'utf8').includes('SYNTAX') ? 1 : 0);",
  ].join("\n"));
  repo.git("add", "-A");
  repo.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "build");
  const buildLog = join(repo.root, "..", "build.log");
  const result = harness(repo.root, batch([{ id: "syntax", file: "src/other.js", find: "unguarded", replace: "SYNTAX" }], { build: true }),
    ["--build-cmd", "node build.mjs"], { BUILD_LOG: buildLog });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(byId(result.report, "syntax").killedBy, "build");
  assert.equal(result.report.counts.killedByBuild, 1);
  // baseline build, the mutant build (fails), the rebuild after restoring
  assert.deepEqual(readFileSync(buildLog, "utf8").trim().split("\n"), ["clean", "mutant", "clean"]);
});

test("a test command that cannot run is not-evaluated, never killed or survived", () => {
  const repo = makeRepo();
  // Baseline must pass, so the command breaks only while a mutant is applied.
  writeFileSync(join(repo.root, "flaky.mjs"), "import { readFileSync } from 'node:fs';\nprocess.exit(readFileSync('src/guard.js', 'utf8').includes('denied') ? 0 : 127);\n");
  repo.git("add", "-A");
  repo.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "flaky");
  const result = harness(repo.root, batch([{ id: "drop-guard", file: "src/guard.js", find: GUARD, replace: "" }]), ["--test-cmd", "node flaky.mjs"]);
  assert.equal(result.status, 1, result.stdout);
  assert.equal(byId(result.report, "drop-guard").status, "not-evaluated");
});

test("a timeout is not-evaluated and the file is restored", () => {
  const repo = makeRepo();
  writeFileSync(join(repo.root, "slow.mjs"), "import { readFileSync } from 'node:fs';\nif (!readFileSync('src/guard.js', 'utf8').includes('denied')) setTimeout(() => {}, 60000); else process.exit(0);\n");
  repo.git("add", "-A");
  repo.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "slow");
  const result = harness(repo.root, batch([{ id: "drop-guard", file: "src/guard.js", find: GUARD, replace: "" }]), ["--test-cmd", "node slow.mjs", "--timeout", "1"]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(byId(result.report, "drop-guard").reason, /timed out/);
  assert.ok(clean(repo));
});

test("SIGINT while a mutant is applied restores the file, reports the rest as not-evaluated and exits 130", async () => {
  const repo = makeRepo();
  const marker = join(repo.root, "..", "started.marker");
  writeFileSync(join(repo.root, "hang.mjs"), [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "if (readFileSync('src/guard.js', 'utf8').includes('denied')) process.exit(0);",
    "writeFileSync(process.env.MARKER, 'mutant applied');",
    "setTimeout(() => {}, 60000);",
  ].join("\n"));
  repo.git("add", "-A");
  repo.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "hang");
  const input = join(repo.root, "..", "sigint-input.json");
  writeFileSync(input, JSON.stringify(batch([
    { id: "first", file: "src/guard.js", find: GUARD, replace: "" },
    { id: "second", file: "src/other.js", find: "unguarded", replace: "renamed" },
  ])));
  const out = join(repo.root, "..", "sigint-out");
  const child = spawn(process.execPath, [RUN, input, "--out", out, "--test-cmd", "node hang.mjs"], { cwd: repo.root, env: { ...process.env, MARKER: marker } });
  const exited = new Promise((done) => child.on("close", (code) => done(code)));
  const deadline = Date.now() + 20_000;
  while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50)); // wait for the event: the mutant is running
  assert.ok(existsSync(marker), "the mutant's test run started");
  assert.ok(!readFileSync(join(repo.root, "src/guard.js"), "utf8").includes("denied"), "the mutant is applied while the test runs");
  child.kill("SIGINT");
  assert.equal(await exited, 130);
  assert.ok(clean(repo), "the mutated file is restored");
  const report = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
  assert.deepEqual(report.results.map((entry) => [entry.id, entry.status]), [["first", "not-evaluated"], ["second", "not-evaluated"]]);
});

test("a test run that leaves another tracked file modified stops the batch with 2 (the mutated file is still restored)", () => {
  const repo = makeRepo();
  
  writeFileSync(join(repo.root, "dirtier.mjs"), [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "if (!readFileSync('src/guard.js', 'utf8').includes('denied')) writeFileSync('src/other.js', 'export const unguarded = 99;\\n');",
    "process.exit(0);",
  ].join("\n"));
  repo.git("add", "-A");
  repo.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "dirtier");
  const result = harness(repo.root, batch([
    { id: "first", file: "src/guard.js", find: GUARD, replace: "" },
    { id: "second", file: "src/guard.js", find: "// tail", replace: "// x" },
  ]), ["--test-cmd", "node dirtier.mjs"]);
  assert.equal(result.status, 2, result.stdout);
  assert.match(byId(result.report, "first").reason, /tree not clean/);
  assert.equal(byId(result.report, "second").status, "not-evaluated");
  assert.ok(readFileSync(join(repo.root, "src/guard.js"), "utf8").includes(GUARD), "the mutated file itself is restored");
});
