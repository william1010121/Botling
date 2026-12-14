#!/usr/bin/env node
// The fixed mutation harness (CS-03, which took in CS-09; LESSONS L-010 and L-017). See README.md.
//
//   node scripts/mutation/run.mjs <mutants.json> [--out <dir>] [--dry-run] [--only id,id]
//   node scripts/mutation/run.mjs --only-survivors <result dir> [--out <dir>]
//   options: --test-cmd "<cmd>" (default "npx vitest run"; the test files are appended)
//            --build-cmd "<cmd>" (default "npm run build")  --timeout <seconds per run, default 900>
//
// Exit codes: 0 every mutant killed · 1 a survivor, invalid or not-evaluated mutant (or, with --dry-run, an invalid one)
//             2 refused: bad input, dirty tree, failing baseline, tree not restored · 130 interrupted.
// It edits one tracked file at a time, always restores it with `git checkout -- <file>`, never commits, never pushes.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_TEST_CMD = "npx vitest run";
export const DEFAULT_BUILD_CMD = "npm run build";
const DEFAULT_TIMEOUT_S = 900;

export class InputError extends Error {}

const own = (object, key) => Object.hasOwn(object, key);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const quote = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;

// ---- parsing and validation ----

/** Check the shape of a batch; returns `{ tests, build, cwd, mutants }` or throws InputError. */
export function parseBatch(raw) {
  if (!isObject(raw)) throw new InputError("the mutants file must be a JSON object");
  const { tests, mutants } = raw;
  if (!Array.isArray(tests) || tests.length === 0 || tests.some((test) => typeof test !== "string" || !test || test.startsWith("-"))) {
    throw new InputError('"tests" must be a non-empty array of test file paths (not starting with "-")');
  }
  if (own(raw, "build") && typeof raw.build !== "boolean") throw new InputError('"build" must be true or false');
  if (own(raw, "cwd") && (typeof raw.cwd !== "string" || !raw.cwd)) throw new InputError('"cwd" must be a path relative to the git root');
  if (!Array.isArray(mutants) || mutants.length === 0) throw new InputError('"mutants" must be a non-empty array');
  const ids = new Set();
  const clean = mutants.map((mutant, index) => {
    if (!isObject(mutant)) throw new InputError(`mutants[${index}] must be an object`);
    for (const key of ["id", "file", "find", "replace"]) {
      if (typeof mutant[key] !== "string") throw new InputError(`mutants[${index}].${key} must be a string`);
    }
    if (!mutant.id || !mutant.file || !mutant.find) throw new InputError(`mutants[${index}]: id, file and find must not be empty`);
    if (ids.has(mutant.id)) throw new InputError(`duplicate mutant id "${mutant.id}"`);
    ids.add(mutant.id);
    if (own(mutant, "why") && typeof mutant.why !== "string") throw new InputError(`mutants[${index}].why must be a string`);
    return { id: mutant.id, file: mutant.file, find: mutant.find, replace: mutant.replace, ...(own(mutant, "why") ? { why: mutant.why } : {}) };
  });
  return { tests: [...tests], build: raw.build ?? true, ...(own(raw, "cwd") ? { cwd: raw.cwd } : {}), mutants: clean };
}

/** How many times `find` occurs in `text` (exact, non-overlapping). */
export function countMatches(text, find) {
  return find ? text.split(find).length - 1 : 0;
}

function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return { code: result.status ?? 1, out: (result.stdout ?? "").trim(), err: (result.stderr ?? "").trim() };
}

function gitRoot(from) {
  const result = git(from, ["rev-parse", "--show-toplevel"]);
  if (result.code !== 0) throw new InputError(`not inside a git repository: ${from}`);
  return realpathSync(result.out);
}

/** The work directory (where build/test commands run and where `file` / `tests` paths start). */
export function resolveWorkdir(root, batch) {
  if (batch.cwd) {
    const dir = resolve(root, batch.cwd);
    if (!insideDir(root, dir) || !existsSync(dir)) throw new InputError(`"cwd" must be an existing directory inside the repository: ${batch.cwd}`);
    return dir;
  }
  const desktop = join(root, "desktop");
  return existsSync(join(desktop, "package.json")) ? desktop : root;
}

function insideDir(dir, path) {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes(".."));
}

/** The tracked files changed in the tree (untracked files do not count: the harness only restores tracked ones). */
function dirtyFiles(root) {
  const status = git(root, ["status", "--porcelain", "--untracked-files=no"]);
  return status.out ? status.out.split("\n") : [];
}

/** Resolve a mutant's file; returns `{ path }` or `{ invalid: reason }`. Never leaves the repository, only tracked files. */
function locateFile(root, workdir, file) {
  if (isAbsolute(file) || file.split(/[\\/]/).includes("..")) return { invalid: "file must be a relative path without .." };
  const path = resolve(workdir, file);
  if (!existsSync(path) || !statSync(path).isFile()) return { invalid: `file not found: ${file}` };
  if (!insideDir(root, realpathSync(path))) return { invalid: "file resolves outside the repository" };
  const rel = relative(root, path);
  if (git(root, ["ls-files", "--error-unmatch", "--", rel]).code !== 0) return { invalid: `file is not tracked by git: ${file}` };
  return { path, rel };
}

/** Per mutant: its file and a verdict on `find` (exactly once). */
export function checkMutants(root, workdir, batch) {
  return batch.mutants.map((mutant) => {
    const located = locateFile(root, workdir, mutant.file);
    if (located.invalid) return { mutant, invalid: located.invalid };
    if (mutant.find === mutant.replace) return { mutant, invalid: "find and replace are identical" };
    const matches = countMatches(readFileSync(located.path, "utf8"), mutant.find);
    if (matches !== 1) return { mutant, invalid: `find must match exactly once, matched ${matches} times` };
    return { mutant, path: located.path, rel: located.rel };
  });
}

// ---- running commands ----

let interrupted = false;
let currentChild;

function killCurrent() {
  if (!currentChild?.pid) return;
  try { process.kill(-currentChild.pid, "SIGKILL"); } catch { try { currentChild.kill("SIGKILL"); } catch { /* gone already */ } }
}

/** Run a shell command in `cwd`, output to `logFile`. `code` is null for a signal or timeout (`error` says which). */
function runCommand(command, cwd, logFile, timeoutMs) {
  return new Promise((done) => {
    const fd = openSync(logFile, "a");
    writeFileSync(fd, `$ ${command}\n`);
    let timedOut = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      currentChild = undefined;
      closeSync(fd);
      done(result);
    };
    const child = spawn(command, { cwd, shell: true, detached: true, stdio: ["ignore", fd, fd] });
    currentChild = child;
    const timer = setTimeout(() => { timedOut = true; killCurrent(); }, timeoutMs);
    child.on("error", (error) => finish({ code: null, error: `spawn failed: ${error.message}` }));
    child.on("close", (code, signal) => {
      if (timedOut) return finish({ code: null, error: `timed out after ${Math.round(timeoutMs / 1000)} s` });
      if (signal) return finish({ code: null, error: `killed by ${signal}` });
      finish({ code });
    });
    if (interrupted) killCurrent();
  });
}

// A shell reports a missing command as 126/127; that is a broken setup, not a test result.
const isHarnessFailure = (result) => result.code === null || result.code === 126 || result.code === 127;

// ---- reporting ----

export function summarize(results) {
  const count = (status) => results.filter((result) => result.status === status).length;
  return {
    total: results.length,
    killed: count("killed"),
    killedByTests: results.filter((result) => result.status === "killed" && result.killedBy === "tests").length,
    killedByBuild: results.filter((result) => result.status === "killed" && result.killedBy === "build").length,
    survived: count("survived"),
    invalid: count("invalid"),
    notEvaluated: count("not-evaluated"),
  };
}

function markdown(report) {
  const { counts } = report;
  const lines = [
    `# Mutation run ${report.startedAt}`,
    "",
    `- baseline: ${report.baseline}`,
    `- commit: ${report.commit}`,
    `- tests: ${report.tests.join(", ")}`,
    `- build after each mutant: ${report.build ? "yes" : "no"}`,
    `- ${counts.total} mutants: ${counts.killed} killed (${counts.killedByTests} by tests, ${counts.killedByBuild} by build failure), ` +
      `${counts.survived} survived, ${counts.invalid} invalid, ${counts.notEvaluated} not evaluated`,
    "",
    "| id | status | file | note |",
    "|---|---|---|---|",
    ...report.results.map((result) => `| ${result.id} | ${result.status}${result.killedBy === "build" ? " (build)" : ""} | ${result.file} | ${(result.reason ?? result.why ?? "").replaceAll("|", "\\|")} |`),
  ];
  if (counts.survived) lines.push("", `Survivors are in survivors.json (same input format): re-run exactly them with \`--only-survivors <this dir>\`. A survivor on a boundary guard blocks the merge (CS-03): kill it in the fix round, or take an equivalent mutant out of the batch and name it in the review.`);
  if (counts.notEvaluated) lines.push("", "Not-evaluated mutants were never judged: re-run them with `--only <ids>` (never count them as killed or survived).");
  return `${lines.join("\n")}\n`;
}

// ---- main ----

function parseArgs(argv) {
  const options = { dryRun: false, testCmd: DEFAULT_TEST_CMD, buildCmd: DEFAULT_BUILD_CMD, timeout: DEFAULT_TIMEOUT_S };
  const valueOf = (index, flag) => {
    if (index + 1 >= argv.length) throw new InputError(`${flag} needs a value`);
    return argv[index + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--out") options.out = valueOf(i++, arg);
    else if (arg === "--only") options.only = valueOf(i++, arg).split(",").filter(Boolean);
    else if (arg === "--only-survivors") options.onlySurvivors = valueOf(i++, arg);
    else if (arg === "--test-cmd") options.testCmd = valueOf(i++, arg);
    else if (arg === "--build-cmd") options.buildCmd = valueOf(i++, arg);
    else if (arg === "--timeout") {
      options.timeout = Number(valueOf(i++, arg));
      if (!Number.isFinite(options.timeout) || options.timeout <= 0) throw new InputError("--timeout must be a positive number of seconds");
    } else if (arg.startsWith("--")) throw new InputError(`unknown option ${arg}`);
    else if (options.input) throw new InputError(`unexpected argument ${arg}`);
    else options.input = arg;
  }
  if (options.onlySurvivors && options.input) throw new InputError("give either <mutants.json> or --only-survivors <dir>, not both");
  if (!options.onlySurvivors && !options.input) throw new InputError("usage: run.mjs <mutants.json> [--out <dir>] [--dry-run] [--only id,id] | --only-survivors <result dir>");
  return options;
}

function readBatch(options) {
  const file = options.onlySurvivors ? join(resolve(options.onlySurvivors), "survivors.json") : resolve(options.input);
  let raw;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch (error) { throw new InputError(`cannot read ${file}: ${error.message}`); }
  const batch = parseBatch(raw);
  if (options.only) {
    const unknown = options.only.filter((id) => !batch.mutants.some((mutant) => mutant.id === id));
    if (unknown.length) throw new InputError(`--only: no such mutant id: ${unknown.join(", ")}`);
    batch.mutants = batch.mutants.filter((mutant) => options.only.includes(mutant.id));
  }
  return batch;
}

export async function main(argv, log = (line) => process.stdout.write(`${line}\n`)) {
  let options;
  let batch;
  let root;
  let workdir;
  try {
    options = parseArgs(argv);
    batch = readBatch(options);
    root = gitRoot(process.cwd());
    workdir = resolveWorkdir(root, batch);
    for (const test of batch.tests) if (!existsSync(resolve(workdir, test))) throw new InputError(`test file not found: ${test}`);
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    log(`mutation: ${error.message}`);
    return 2;
  }

  const checked = checkMutants(root, workdir, batch);
  const invalidCount = checked.filter((entry) => entry.invalid).length;
  if (options.dryRun) {
    for (const entry of checked) log(`${entry.invalid ? "INVALID" : "ok     "} ${entry.mutant.id}  ${entry.mutant.file}${entry.invalid ? `  (${entry.invalid})` : ""}`);
    log(`mutation dry-run: ${checked.length - invalidCount} valid, ${invalidCount} invalid; nothing was run`);
    return invalidCount ? 1 : 0;
  }

  const dirty = dirtyFiles(root);
  if (dirty.length) {
    log(`mutation: refusing a dirty git tree (commit or restore first):\n${dirty.join("\n")}`);
    return 2;
  }

  // The commit the batch judges (the tree is clean, so HEAD is exactly what runs); `lint:premerge` binds the result to it.
  const commit = git(root, ["rev-parse", "HEAD"]).out;
  const startedAt = new Date().toISOString();
  const out = resolve(options.out ?? join(tmpdir(), "botling-mutation", startedAt.replace(/[:.]/g, "-")));
  mkdirSync(join(out, "logs"), { recursive: true });
  const timeoutMs = options.timeout * 1000;
  const testCommand = `${options.testCmd} ${batch.tests.map(quote).join(" ")}`;
  const logOf = (name) => join(out, "logs", `${name}.log`);
  const onSignal = () => { interrupted = true; killCurrent(); };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const results = [];
  let baseline = "not run";
  let exitCode = 0;

  const write = () => {
    const report = { startedAt, commit, root, workdir, tests: batch.tests, build: batch.build, baseline, counts: summarize(results), results };
    writeFileSync(join(out, "result.json"), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(out, "summary.md"), markdown(report));
    const survivors = results.filter((result) => result.status === "survived").map((result) => batch.mutants.find((mutant) => mutant.id === result.id));
    writeFileSync(join(out, "survivors.json"), `${JSON.stringify({ tests: batch.tests, build: batch.build, ...(batch.cwd ? { cwd: batch.cwd } : {}), mutants: survivors }, null, 2)}\n`);
    return report;
  };

  try {
    // (2) baseline: build, then the tests with no mutant. A failing baseline voids the batch (CS-03, formerly CS-09).
    if (batch.build) {
      const built = await runCommand(options.buildCmd, workdir, logOf("baseline-build"), timeoutMs);
      if (interrupted) throw new BatchStop(130);
      if (built.code !== 0) { baseline = `build failed (${built.error ?? `exit ${built.code}`}), see logs/baseline-build.log`; throw new BatchStop(2); }
    }
    const base = await runCommand(testCommand, workdir, logOf("baseline"), timeoutMs);
    if (interrupted) throw new BatchStop(130);
    if (base.code !== 0) { baseline = `FAILED (${base.error ?? `exit ${base.code}`}), see logs/baseline.log; the batch is void, nothing was judged`; throw new BatchStop(2); }
    baseline = "passed";
    log(`baseline passed; ${checked.length} mutants; commit ${commit}`);

    // (3) per mutant
    for (const entry of checked) {
      const { mutant } = entry;
      const base = { id: mutant.id, file: mutant.file, ...(mutant.why ? { why: mutant.why } : {}) };
      if (entry.invalid) { results.push({ ...base, status: "invalid", reason: entry.invalid }); log(`${mutant.id}: invalid (${entry.invalid})`); continue; }
      if (interrupted || exitCode === 2) { results.push({ ...base, status: "not-evaluated", reason: interrupted ? "interrupted" : "tree not restored" }); continue; }
      const began = Date.now();
      const original = readFileSync(entry.path, "utf8");
      if (countMatches(original, mutant.find) !== 1) { results.push({ ...base, status: "invalid", reason: "find no longer matches exactly once" }); continue; }
      let verdict;
      try {
        writeFileSync(entry.path, original.replace(mutant.find, () => mutant.replace));
        verdict = await judge(mutant.id);
      } finally {
        git(root, ["checkout", "--", entry.rel]);
      }
      const left = dirtyFiles(root);
      if (left.length) {
        verdict = { status: "not-evaluated", reason: `tree not clean after restoring ${mutant.file}: ${left.join("; ")}` };
        exitCode = 2;
        log(`mutation: stopping, ${verdict.reason}`);
      } else if (batch.build) {
        // Rebuild with the restored file so out/ never keeps a mutant (CS-03, formerly CS-09).
        const rebuilt = await runCommand(options.buildCmd, workdir, logOf(`${mutant.id}.restore-build`), timeoutMs);
        if (rebuilt.code !== 0 && !interrupted) { exitCode = 2; log(`mutation: stopping, the rebuild after restoring ${mutant.file} failed`); }
      }
      results.push({ ...base, ...verdict, durationMs: Date.now() - began });
      log(`${mutant.id}: ${verdict.status}${verdict.killedBy ? ` (${verdict.killedBy})` : ""}${verdict.reason ? ` - ${verdict.reason}` : ""}`);
    }
  } catch (error) {
    if (error instanceof BatchStop) exitCode = error.code;
    else { exitCode = 2; log(`mutation: error: ${error?.stack ?? error}`); }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  async function judge(id) {
    if (batch.build) {
      const built = await runCommand(options.buildCmd, workdir, logOf(`${id}.build`), timeoutMs);
      if (interrupted) return { status: "not-evaluated", reason: "interrupted" };
      if (isHarnessFailure(built)) return { status: "not-evaluated", reason: `build command could not be judged: ${built.error ?? `exit ${built.code}`}` };
      if (built.code !== 0) return { status: "killed", killedBy: "build", reason: "the mutant does not build" };
    }
    const tested = await runCommand(testCommand, workdir, logOf(id), timeoutMs);
    if (interrupted) return { status: "not-evaluated", reason: "interrupted" };
    if (isHarnessFailure(tested)) return { status: "not-evaluated", reason: `test command could not be judged: ${tested.error ?? `exit ${tested.code}`}` };
    return tested.code === 0 ? { status: "survived" } : { status: "killed", killedBy: "tests" };
  }

  // Anything not reached (a stop) is reported, never silently dropped.
  for (const entry of checked) {
    if (!results.some((result) => result.id === entry.mutant.id)) {
      results.push({ id: entry.mutant.id, file: entry.mutant.file, status: entry.invalid ? "invalid" : "not-evaluated",
        reason: entry.invalid ?? (baseline === "passed" ? "batch stopped" : "baseline did not pass") });
    }
  }
  const report = write();
  const { counts } = report;
  log(`mutation: ${counts.killed} killed, ${counts.survived} survived, ${counts.invalid} invalid, ${counts.notEvaluated} not evaluated; baseline ${baseline}`);
  log(`mutation: results in ${out}`);
  if (interrupted) return 130;
  if (exitCode) return exitCode;
  return counts.survived || counts.invalid || counts.notEvaluated ? 1 : 0;
}

class BatchStop extends Error {
  constructor(code) { super(`batch stopped with ${code}`); this.code = code; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { process.stderr.write(`${error?.stack ?? error}\n`); process.exitCode = 2; });
}
