#!/usr/bin/env node
// Pre-merge evidence check for a branch (docs/code-standards.md CS-03, CS-04, CS-06; advice for CS-02).
//
//   node scripts/premerge-check.mjs [--base main] [--head HEAD] [evidence...] [--gate] [--json]
//   evidence: --tested <remote-test log>        a passing test run on the merged tree (CS-04)
//             --typecheck <remote-test log>     a passing --typecheck-only (or --typecheck) run (CS-06)
//             --mutation-log <path>             (repeatable) scripts/mutation/run.mjs output: its result dir,
//                                               result.json, summary.md, or the remote-test log that printed it (CS-03)
//             --waive <check>=<reason>          (repeatable) a reviewer's reason a needed check does not apply
//
// Without --gate it tells a reviewer what the diff needs and checks any evidence passed (exit 1 only on bad evidence).
// With --gate (the coordinator, right before merging) a needed check without evidence fails too.
// Exit: 0 ok · 1 a check failed (or, with --gate, is still needed) · 2 usage error. Reads git only; runs no tests.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export class UsageError extends Error {}

// ---- what a diff touches ----

/** Files that never make a diff a boundary or a type change (docs, styles, tests, prompts, assets). */
const EXEMPT = [
  /\.(md|css|scss|html|svg|png|jpe?g|gif|webp|ico|txt|snap)$/i,
  /(^|\/)(docs|bench|spec)\//,
  /(^|\/)test\/|\.test\.[cm]?[jt]sx?$|(^|\/)__tests__\//,
  /(^|\/)prompt-arch\//,
  /(^|\/)prompts?\//,
];
const isCode = (path) => /\.([cm]?[jt]sx?)$/.test(path);
export const isExempt = (path) => EXEMPT.some((re) => re.test(path));

/** Boundary kinds (CS-03 scope). A file is a boundary when its path or one of its changed lines matches. */
export const BOUNDARY = [
  { kind: "authorization", path: /(grant|permission|policy|safety|sandbox|consent|approv|auth)/i,
    line: /\b(grant(ed|s)?|revoke[ds]?|permission|authori[sz]|isAllowed|allowed\s*[:=(]|codeHash|trust(ed)?|consent|capabilit(y|ies)\s*\.)/i },
  { kind: "security", path: /(secret|keychain|token|crypto|sign(ing|ature)|credential|password)/i,
    line: /\b(secret|keychain|password|credential|createHmac|createHash|randomBytes|timingSafeEqual|signature)\b/i },
  { kind: "file-write/path", path: /(fs-safe|atomic-write|symlink|realpath|upload|download|install|import\/|extract|unpack)/i,
    line: /\b(O_NOFOLLOW|O_EXCL|realpathSync|lstat(Sync)?|fstat(Sync)?|symlink|readlink|renameSync|rename\(|writeFileSync|writeFile\(|openSync|createWriteStream|chmod|unlink(Sync)?|rmSync|rm\(|mkdtemp|copyFile|cpSync)\b/ },
  { kind: "persistence", path: /(store|sqlite|persist|outbox|migrat|state-file|backup|restore|journal|durable)/i,
    line: /\b(sqlite|\.prepare\(|INSERT\s|UPDATE\s|DELETE\s+FROM|transaction|outbox|readStateFile|writeStateFile)\b/ },
  { kind: "network/RPC protocol", path: /(protocol|wire|rpc|ipc|socket|relay|fe-link|botlingd|(^|\/)remote\/)/i,
    line: /\b(MAX_\w*(BYTES|FRAME)|envelope|ipcMain\.(handle|on)|WebSocket|createServer|\.listen\(|readFrame|writeFrame)/ },
];

/** Lines that change a TypeScript contract (CS-06): exports, declarations, return types, unions, nullables, optionals. */
const TS_SIGNATURE = [
  /^\s*export\s/,
  /^\s*(declare\s+)?(interface|type|enum|namespace|abstract\s+class)\s+\w/,
  /\)\s*:\s*[\w<{[(]/,
  /^\s*\|\s*\S/,
  /\|\s*(null|undefined)\b/,
  /^\s*(readonly\s+)?\w+\?\s*:/,
];
const isTs = (path) => /\.(tsx?|[cm]ts)$/.test(path);

/** Parse `git diff -U0` output into files with their changed lines: `{ path, status, lines: [{ sign, line, text }] }`. */
export function parseDiff(text) {
  const files = [];
  let file = null;
  let oldLine = 0;
  let newLine = 0;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      file = { path: "", status: "M", lines: [] };
      files.push(file);
      continue;
    }
    if (!file) continue;
    if (raw.startsWith("new file mode")) file.status = "A";
    else if (raw.startsWith("deleted file mode")) file.status = "D";
    else if (raw.startsWith("rename to ")) { file.status = "R"; file.path = raw.slice(10); }
    else if (raw.startsWith("+++ ")) { if (raw !== "+++ /dev/null") file.path = raw.slice(6); }
    else if (raw.startsWith("--- ")) { if (raw !== "--- /dev/null" && !file.path) file.path = raw.slice(6); }
    else if (raw.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (m) { oldLine = Number(m[1]); newLine = Number(m[2]); }
    } else if (raw.startsWith("+")) file.lines.push({ sign: "+", line: newLine++, text: raw.slice(1) });
    else if (raw.startsWith("-")) file.lines.push({ sign: "-", line: oldLine++, text: raw.slice(1) });
  }
  return files.filter((f) => f.path);
}

/** Page and chat UI code: CS-03 exempts general UI, so only a path that names authorization or security counts there. */
const UI = /^(desktop\/src\/(renderer|chat-visual)\/|Web\/src\/|desktop\/builtin-plugins\/[^/]+\/(ui|web)\/)/;

/** A changed line without comments, string contents or regex literals (a sentence or a pattern is not a guard). */
export function codeOf(text) {
  const t = text.trim();
  if (/^(\/\/|\/\*|\*)/.test(t)) return "";
  return t
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""')
    .replace(/(^|[(,=:[!&|?{};]\s*)\/(?![/*])(?:[^/\\\n[]|\\.|\[(?:[^\]\\]|\\.)*\])+\/[a-z]*/g, "$1/re/")
    .replace(/\/\/.*$/, "")
    .replace(/\/\*.*?\*\//g, "");
}

/** An import or export-from line, or a bare list of names (the inside of a multi-line import): it names, never guards. */
const namesOnly = (code) => /^(import\b|export\s+(\*|\{[^}]*\})\s+from\b|\}\s*from\b)/.test(code) || /^[\w$\s,{}]+,?$/.test(code);

/** Boundary hits of one changed file: `[{ kind, why }]` (empty when exempt or not code). */
export function boundaryHits(file) {
  if (isExempt(file.path) || !isCode(file.path)) return [];
  const ui = UI.test(file.path);
  const hits = [];
  for (const rule of BOUNDARY) {
    if (ui && rule.kind !== "authorization" && rule.kind !== "security") continue;
    if (rule.path.test(file.path)) { hits.push({ kind: rule.kind, why: `path ${file.path}` }); continue; }
    if (ui) continue;
    const line = file.lines.find((l) => { const code = codeOf(l.text); return !namesOnly(code) && rule.line.test(code); });
    if (line) hits.push({ kind: rule.kind, why: `${file.path}:${line.line} ${line.text.trim().slice(0, 80)}` });
  }
  return hits;
}

/** TypeScript contract lines of one changed file (CS-06). A renamed or deleted TS file counts as one. */
export function signatureLines(file) {
  if (!isTs(file.path) || /\.(css|md)$/.test(file.path)) return [];
  if (file.status === "R" || file.status === "D") return [{ path: file.path, line: 0, text: file.status === "R" ? "(renamed)" : "(deleted)" }];
  return file.lines.filter((l) => { const code = codeOf(l.text); return code && TS_SIGNATURE.some((re) => re.test(code)); }).map((l) => ({ path: file.path, line: l.line, text: l.text.trim() }));
}

/** CS-02 advice: awaits added in a file with an authorization hit, to list for the reviewer (never fails). */
export function authorityAwaits(file) {
  if (!boundaryHits(file).some((h) => h.kind === "authorization")) return [];
  return file.lines.filter((l) => l.sign === "+" && /\bawait\b/.test(codeOf(l.text))).map((l) => ({ path: file.path, line: l.line, text: l.text.trim() }));
}

// ---- evidence ----

/**
 * Read a mutation result (run.mjs `result.json` / `summary.md`, or a log with its `<id>: <status>` and `mutation:` lines).
 * Returns `{ baseline, statuses: Map<id, status>, counts, commit }`; `baseline` is "passed" or the reason it is not;
 * `commit` is the commit the batch ran on (run.mjs records it since 2026-12-15), or null.
 */
export function parseMutationLog(text, name = "") {
  const statuses = new Map();
  let baseline = "unknown";
  let counts = null;
  let commit = null;
  if (/\.json$/.test(name) || text.trimStart().startsWith("{")) {
    const data = JSON.parse(text);
    baseline = String(data.baseline ?? "unknown");
    for (const r of data.results ?? []) if (typeof r?.id === "string") statuses.set(r.id, String(r.status));
    counts = data.counts ?? null;
    commit = typeof data.commit === "string" && /^[0-9a-f]{7,40}$/.test(data.commit) ? data.commit : null;
    return { baseline, statuses, counts, commit };
  }
  for (const raw of text.split("\n")) {
    const line = raw.replace(/^\[[^\]]*\]\s*/, "").trim();
    let m;
    if ((m = /^- commit: ([0-9a-f]{7,40})$/.exec(line)) || (m = /^baseline passed;.*; commit ([0-9a-f]{7,40})$/.exec(line))) commit = m[1];
    if ((m = /^- baseline: (.+)$/.exec(line))) baseline = m[1].trim();
    else if ((m = /^mutation: (\d+) killed, (\d+) survived, (\d+) invalid, (\d+) not evaluated; baseline (.+)$/.exec(line))) {
      counts = { killed: +m[1], survived: +m[2], invalid: +m[3], notEvaluated: +m[4] };
      baseline = m[5].trim();
    } else if (/^baseline passed;/.test(line)) baseline = "passed";
    else if ((m = /^\| ([^|\s][^|]*?) \| (killed|survived|invalid|not-evaluated)(?: \(build\))? \|/.exec(line))) statuses.set(m[1], m[2]);
    else if ((m = /^([\w.-]+): (killed|survived|invalid|not-evaluated)\b/.exec(line))) statuses.set(m[1], m[2]);
  }
  return { baseline, statuses, counts, commit };
}

/** Combine mutation results in the order given (a later `--only-survivors` re-run overrides earlier statuses). */
export function judgeMutation(results) {
  const problems = [];
  const final = new Map();
  results.forEach((r, i) => {
    if (r.baseline !== "passed") problems.push(`log ${i + 1}: baseline ${r.baseline} (a failing or missing baseline voids the batch)`);
    for (const [id, status] of r.statuses) final.set(id, status);
    if (!r.statuses.size && r.counts) {
      const bad = r.counts.survived + r.counts.invalid + r.counts.notEvaluated;
      if (bad) problems.push(`log ${i + 1}: ${r.counts.survived} survived, ${r.counts.invalid} invalid, ${r.counts.notEvaluated} not evaluated`);
      if (r.counts.killed + bad === 0) problems.push(`log ${i + 1}: no mutants`);
    }
  });
  const left = [...final].filter(([, s]) => s !== "killed");
  if (left.length) problems.push(`not killed: ${left.map(([id, s]) => `${id} (${s})`).join(", ")}`);
  if (!final.size && !results.some((r) => r.counts)) problems.push("no mutant results found");
  return { ok: problems.length === 0, problems, mutants: final.size };
}

/** A remote-test log: its commit (the 8-hex name suffix), whether it passed, and whether tests / a typecheck ran. */
export function parseRemoteLog(text, name) {
  const m = /-([0-9a-f]{8,40})\.log$/.exec(basename(name));
  return {
    sha: m ? m[1] : null,
    passed: /^remote-test: PASS\b/m.test(text),
    ranTests: /^remote-test: files \d+ passed/m.test(text),
    typecheckPassed: /^remote-test: typecheck PASS\b/m.test(text),
  };
}

// ---- git ----

const gitIn = (root) => (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).trim();
const tryGit = (git, ...args) => { try { return git(...args); } catch { return null; } };

/** Files changed between `from` and `to` that are not docs (what "code changed since the evidence" means). */
function codeChangedSince(git, from, to) {
  return git("diff", "--name-only", from, to).split("\n").filter((p) => p && !/\.md$/.test(p) && !/^docs\//.test(p));
}

function readEvidence(path) {
  if (!existsSync(path)) throw new UsageError(`no such file: ${path}`);
  if (statSync(path).isDirectory()) {
    for (const name of ["result.json", "summary.md"]) if (existsSync(join(path, name))) return { name, text: readFileSync(join(path, name), "utf8") };
    throw new UsageError(`${path}: no result.json or summary.md in it`);
  }
  return { name: basename(path), text: readFileSync(path, "utf8") };
}

/** Check one remote-test log as evidence for `head`: passed, of the right kind, contains `baseSha`, no code changed since. */
function checkRemoteLog(git, path, { head, baseSha, kind }) {
  const { name, text } = readEvidence(path);
  const log = parseRemoteLog(text, name);
  const problems = [];
  if (!log.passed) problems.push(`${name} is not a PASS`);
  if (kind === "tests" && !log.ranTests) problems.push(`${name} ran no tests (a --typecheck-only log is not a test run)`);
  if (kind === "typecheck" && !log.typecheckPassed) problems.push(`${name} has no "typecheck PASS" line`);
  const sha = log.sha && tryGit(git, "rev-parse", "--verify", "--quiet", `${log.sha}^{commit}`);
  if (!sha) problems.push(`${name}: its commit ${log.sha ?? "(no sha in the name)"} is not in this repository`);
  else {
    if (tryGit(git, "merge-base", "--is-ancestor", sha, head) === null) problems.push(`${sha.slice(0, 9)} is not in ${head.slice(0, 9)}'s history`);
    else {
      const changed = codeChangedSince(git, sha, head);
      if (changed.length) problems.push(`code changed after the run (${changed.length} file(s), e.g. ${changed.slice(0, 3).join(", ")})`);
    }
    if (kind === "tests" && tryGit(git, "merge-base", "--is-ancestor", baseSha, sha) === null) problems.push(`the tested commit ${sha.slice(0, 9)} does not contain the base (${baseSha.slice(0, 9)}): merge it first, then test`);
  }
  return { ok: problems.length === 0, problems, sha };
}

/**
 * Bind mutation results to the code they judged: each ran on a commit in `head`'s history, and no branch commit after
 * the last run changed a boundary file (a commit brought in from `base` does not count; merges are skipped).
 */
function bindMutation(git, results, { head, baseSha, paths }) {
  const problems = [];
  let lastSha = null;
  results.forEach((r, i) => {
    if (!r.commit) { problems.push(`log ${i + 1}: no commit recorded (run.mjs writes one since 2026-12-15; re-run the batch)`); return; }
    const sha = tryGit(git, "rev-parse", "--verify", "--quiet", `${r.commit}^{commit}`);
    if (!sha) problems.push(`log ${i + 1}: its commit ${r.commit} is not in this repository`);
    else if (tryGit(git, "merge-base", "--is-ancestor", sha, head) === null) problems.push(`log ${i + 1}: ${sha.slice(0, 9)} is not in ${head.slice(0, 9)}'s history`);
    else if (i === results.length - 1) lastSha = sha;
  });
  if (lastSha && paths.length) {
    const after = git("log", "--no-merges", "--format=%h", `${lastSha}..${head}`, `^${baseSha}`, "--", ...paths).split("\n").filter(Boolean);
    if (after.length) problems.push(`boundary code changed after the last mutation run on ${lastSha.slice(0, 9)} (${after.slice(0, 3).join(", ")}): re-run the batch on the new code`);
  }
  return problems;
}

// ---- the check ----

/**
 * Run the pre-merge check. Returns `{ base, head, files, checks: [{ id, rule, status, detail, items? }] }`;
 * `status` is "ok", "needed", "fail", "n/a", "waived" or "advice".
 */
export function premergeCheck({ root, base = "main", head = "HEAD", tested, typecheck, mutationLogs = [], waive = {} }) {
  const git = gitIn(root);
  const baseSha = tryGit(git, "rev-parse", "--verify", "--quiet", `${base}^{commit}`);
  const headSha = tryGit(git, "rev-parse", "--verify", "--quiet", `${head}^{commit}`);
  if (!baseSha) throw new UsageError(`unknown base: ${base}`);
  if (!headSha) throw new UsageError(`unknown head: ${head}`);
  const mergeBase = git("merge-base", baseSha, headSha);
  const files = parseDiff(git("diff", "-U0", "--no-color", "-M", mergeBase, headSha));
  const checks = [];
  const add = (id, rule, status, detail, items) => {
    // Only a missing piece of evidence can be waived (a reviewer's reason it does not apply); bad evidence cannot.
    const waived = status === "needed" && Object.hasOwn(waive, id);
    checks.push({ id, rule, status: waived ? "waived" : status, detail: waived ? `waived: ${waive[id]} (was: ${detail})` : detail, ...(items ? { items } : {}) });
  };

  // CS-04: the branch holds the base, and the related tests passed on that merged tree.
  const merged = tryGit(git, "merge-base", "--is-ancestor", baseSha, headSha) !== null;
  add("merged", "CS-04", merged ? "ok" : "needed", merged ? `the branch contains ${base} (${baseSha.slice(0, 9)})` : `merge ${base} (${baseSha.slice(0, 9)}) into the branch first, then run the related tests on that merge`);
  const codeFiles = files.filter((f) => !/\.md$/.test(f.path) && !/^docs\//.test(f.path));
  if (!codeFiles.length) add("tested", "CS-04", "n/a", "no code changed (docs only)");
  else if (tested) {
    const r = checkRemoteLog(git, tested, { head: headSha, baseSha, kind: "tests" });
    add("tested", "CS-04", r.ok ? "ok" : "fail", r.ok ? `tests passed on ${r.sha.slice(0, 9)}, which contains ${base}` : r.problems.join("; "));
  } else add("tested", "CS-04", "needed", `run the related tests (both sides) on a commit that contains ${base}: desktop/scripts/remote-test.sh <sha> <test files>; pass the log with --tested`);

  // CS-06: a TypeScript contract change has a passing --typecheck-only run.
  const sig = files.flatMap(signatureLines);
  if (!sig.length) add("typecheck", "CS-06", "n/a", "no TypeScript contract lines changed");
  else if (typecheck) {
    const r = checkRemoteLog(git, typecheck, { head: headSha, baseSha, kind: "typecheck" });
    add("typecheck", "CS-06", r.ok ? "ok" : "fail", r.ok ? `typecheck passed on ${r.sha.slice(0, 9)}` : r.problems.join("; "), sig.slice(0, 10));
  } else add("typecheck", "CS-06", "needed", `${sig.length} contract line(s) in ${new Set(sig.map((s) => s.path)).size} TS file(s): desktop/scripts/remote-test.sh <sha> --typecheck-only; pass the log with --typecheck`, sig.slice(0, 10));

  // CS-03: a boundary diff has a mutation log with nothing left alive.
  const boundary = files.map((f) => ({ path: f.path, hits: boundaryHits(f) })).filter((f) => f.hits.length);
  const kinds = [...new Set(boundary.flatMap((f) => f.hits.map((h) => h.kind)))];
  if (!boundary.length) add("mutation", "CS-03", "n/a", "no boundary file changed (non-boundary: no mutation batch)");
  else {
    const items = boundary.flatMap((f) => f.hits.map((h) => ({ kind: h.kind, why: h.why }))).slice(0, 12);
    if (mutationLogs.length) {
      const results = mutationLogs.map((p) => { const { name, text } = readEvidence(p); return parseMutationLog(text, name); });
      const judged = judgeMutation(results);
      const problems = [...judged.problems, ...bindMutation(git, results, { head: headSha, baseSha, paths: boundary.map((f) => f.path) })];
      add("mutation", "CS-03", problems.length ? "fail" : "ok", problems.length ? problems.join("; ") : `${judged.mutants || "all"} mutant(s) killed, baseline passed (${kinds.join(", ")})`, items);
    } else add("mutation", "CS-03", "needed", `boundary (${kinds.join(", ")}) in ${boundary.length} file(s): run scripts/mutation/run.mjs on the test host; pass the result with --mutation-log`, items);
  }

  // CS-02 (advice only): awaits added in authority code; the reviewer reads whether the check is made again after each.
  const awaits = files.flatMap(authorityAwaits);
  add("awaits", "CS-02", awaits.length ? "advice" : "n/a", awaits.length ? `${awaits.length} await(s) added in authority code: read that each check is made again after it` : "no await added in authority code", awaits.length ? awaits.slice(0, 15) : undefined);

  return { base: { ref: base, sha: baseSha }, head: { ref: head, sha: headSha }, files: files.length, checks };
}

export function exitCode(result, gate) {
  if (result.checks.some((c) => c.status === "fail")) return 1;
  if (gate && result.checks.some((c) => c.status === "needed")) return 1;
  return 0;
}

export function format(result) {
  const out = [`premerge: ${result.head.ref} ${result.head.sha.slice(0, 9)} against ${result.base.ref} ${result.base.sha.slice(0, 9)}; ${result.files} file(s) changed`];
  for (const c of result.checks) {
    out.push(`${c.rule.padEnd(6)} ${c.id.padEnd(10)} ${c.status.padEnd(7)} ${c.detail}`);
    for (const item of c.items ?? []) out.push(`         - ${item.kind ? `${item.kind}: ${item.why}` : `${item.path}:${item.line} ${String(item.text).slice(0, 100)}`}`);
  }
  return `${out.join("\n")}\n`;
}

export function parseArgs(argv) {
  const opts = { base: "main", head: "HEAD", mutationLogs: [], waive: {}, gate: false, json: false };
  const value = (i, flag) => { if (i + 1 >= argv.length) throw new UsageError(`${flag} needs a value`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--gate") opts.gate = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--base") opts.base = value(i++, a);
    else if (a === "--head") opts.head = value(i++, a);
    else if (a === "--tested") opts.tested = resolve(value(i++, a));
    else if (a === "--typecheck") opts.typecheck = resolve(value(i++, a));
    else if (a === "--mutation-log") opts.mutationLogs.push(resolve(value(i++, a)));
    else if (a === "--waive") {
      const m = /^(tested|typecheck|mutation)=(.+)$/.exec(value(i++, a));
      if (!m || !m[2].trim()) throw new UsageError("--waive takes <tested|typecheck|mutation>=<reason>");
      opts.waive[m[1]] = m[2].trim();
    } else if (a === "-h" || a === "--help") throw new UsageError("help");
    else throw new UsageError(`unknown argument: ${a}`);
  }
  return opts;
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
    const result = premergeCheck({ root, ...opts });
    process.stdout.write(opts.json ? `${JSON.stringify(result, null, 2)}\n` : format(result));
    return exitCode(result, opts.gate);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    const head = readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 13).map((l) => l.replace(/^\/\/ ?/, "")).join("\n");
    process.stderr.write(`${error.message === "help" ? "" : `premerge-check: ${error.message}\n`}${head}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
