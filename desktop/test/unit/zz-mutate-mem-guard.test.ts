// Throw-away review harness (L-010 batch): one connection, baseline first, then each mutant in turn (out/ rebuilt after
// each change and each restore, L-017), then the main comparison for the failures seen on the branch. Not part of the branch.
import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const desktop = path.resolve(__dirname, "../..");
const MAIN_SHA = "45a6bd66a";
const SENT = "src/server/memory-sentinel.ts";
const BOTD = "src/server/botlingd.ts";
const SMAIN = "src/server/main.ts";
const RUN = "src/core/agent/runner.ts";
const HEAD = "src/core/agent/head.ts";
const REG = "src/core/agent-registry.ts";
const STORE = "src/core/store/agent-store.ts";
const COMP = "src/server/store/compaction.ts";
const T_SENT = ["test/unit/memory-sentinel.test.ts"];
const T_BLD = ["test/unit/botlingd-memory-limit.test.ts", "test/unit/botlingd-start-order.test.ts"];
const T_CAP = ["test/unit/claude-line-cap.test.ts"];
const T_AGT = ["test/unit/agent-registry.test.ts", "test/unit/agent-store-slim.test.ts"];
const T_CMP = ["test/unit/server-store-compaction.test.ts"];
const RELATED = [...T_SENT, ...T_BLD, ...T_CAP, ...T_AGT, ...T_CMP,
  "test/unit/head.test.ts", "test/unit/server-botlingd.test.ts", "test/unit/worker-core-e2e.test.ts", "test/unit/agent-move-server.test.ts", "test/unit/agent-registry-status.test.ts"];
type M = { id: string; file: string; tests: string[]; why: string; find: string; to: string };
export const MUTANTS: M[] = [
  { id: "S1", file: SENT, tests: T_SENT, why: "acts again after it fired", find: "    if (this.fired) return;\n", to: "" },
  { id: "S2", file: SENT, tests: T_SENT, why: "fired never set", find: "{ this.fired = true; this.overLimit(usage); return; }", to: "{ this.overLimit(usage); return; }" },
  { id: "S3", file: SENT, tests: T_SENT, why: "a limit of 0 acts", find: "if (limitBytes > 0 && usage.rss >= limitBytes)", to: "if (usage.rss >= limitBytes)" },
  { id: "S4", file: SENT, tests: T_SENT, why: "a heap over 1 GB is snapshotted", find: "if (usage.heapUsed > SNAPSHOT_MAX_HEAP_BYTES)", to: "if (false as boolean)" },
  { id: "S5", file: SENT, tests: T_SENT, why: "unknown free space allows a snapshot", find: "if (free === null || free < need)", to: "if (free !== null && free < need)" },
  { id: "S6", file: SENT, tests: T_SENT, why: "a nearly full disk allows a snapshot", find: "if (free === null || free < need)", to: "if (free === null)" },
  { id: "S7", file: SENT, tests: T_SENT, why: "no hour between snapshots (restart loop)", find: "if (newest && now - newest.at < SNAPSHOT_MIN_GAP_MS)", to: "if (false as boolean)" },
  { id: "S8", file: SENT, tests: T_SENT, why: "old snapshots never pruned", find: "      pruneSnapshots(snapshotDir, KEEP_SNAPSHOTS - 1);\n", to: "" },
  { id: "S9", file: SENT, tests: T_SENT, why: "no log on a big move of rss", find: "|| Math.abs(usage.rss - this.lastLogRss) >= LOG_ON_CHANGE_BYTES", to: "" },
  { id: "S10", file: SENT, tests: T_SENT, why: "'off' is the default limit", find: "  if (text === \"off\") return 0;\n", to: "" },
  { id: "S11", file: SENT, tests: T_SENT, why: "a negative limit is taken", find: "if (!Number.isFinite(value) || value < 0)", to: "if (!Number.isFinite(value))" },
  { id: "S12", file: SENT, tests: T_SENT, why: "stop() leaves the timer", find: "    if (this.timer) clearInterval(this.timer);\n    this.timer = null;", to: "    this.timer = null;" },
  { id: "S13", file: SENT, tests: T_SENT, why: "a failing onLimit throws out of tick (caught by tick's own catch: expected equivalent)", find: "try { this.options.onLimit({ rss: usage.rss, snapshot }); } catch (error) { log(`memory: restart request failed: ${String((error as Error)?.message ?? error)}`); }", to: "this.options.onLimit({ rss: usage.rss, snapshot });" },
  { id: "B1", file: BOTD, tests: T_BLD, why: "stop does not stop the sentinel", find: "    this.sentinel?.stop();\n", to: "" },
  { id: "B2", file: BOTD, tests: T_BLD, why: "memory: false still starts it", find: "    if (options.memory !== false) {", to: "    if (true as boolean) {" },
  { id: "B3", file: BOTD, tests: T_BLD, why: "limit not from the environment", find: "limitBytes: memoryLimitBytes(env),", to: "limitBytes: 3072 * 1024 * 1024," },
  { id: "M1", file: SMAIN, tests: ["test/unit/botlingd-memory-limit.test.ts"], why: "memory stop exits 0", find: "(stopFor ?? ((code: number) => process.exit(code)))(MEMORY_LIMIT_EXIT_CODE);", to: "(stopFor ?? ((code: number) => process.exit(code)))(0);" },
  { id: "M2", file: SMAIN, tests: ["test/unit/botlingd-memory-limit.test.ts"], why: "no graceful stop (exits at once)", find: "  stopFor = stop;\n", to: "" },
  { id: "L1", file: RUN, tests: T_CAP, why: "a finished line over the cap is taken", find: "    if (head.length + newline > MAX_CLI_LINE_CHARS) return { rest: \"\", overflow: true };\n", to: "" },
  { id: "L2", file: RUN, tests: T_CAP, why: "an unfinished line grows without bound", find: "return next.length > MAX_CLI_LINE_CHARS ?", to: "return false ?" },
  { id: "L3", file: HEAD, tests: T_CAP, why: "head reads on after overflow", find: "  private read(chunk: string) {\n    if (this.overflowed) return;\n", to: "  private read(chunk: string) {\n" },
  { id: "L4", file: HEAD, tests: T_CAP, why: "the CLI is not ended", find: "slice(-4_000);\n    void this.process?.terminate({ graceMs: 0 });\n  }", to: "slice(-4_000);\n  }" },
  { id: "L5", file: HEAD, tests: T_CAP, why: "no reason in stderr", find: "    this.stderrTail = `${this.stderrTail}\\n${CLI_LINE_TOO_LONG}`.slice(-4_000);\n", to: "" },
  { id: "L6", file: RUN, tests: T_CAP, why: "reader reads on after overflow", find: "  push(chunk: string) {\n    if (this.overflowed) return;\n", to: "  push(chunk: string) {\n" },
  { id: "L7", file: RUN, tests: T_CAP, why: "a finished turn is finished again", find: "    this.overflowed = true;\n    if (this.finished) return;\n", to: "    this.overflowed = true;\n" },
  { id: "L8", file: HEAD, tests: T_CAP, why: "overflowed never set in head", find: "    this.overflowed = true;\n    this.queuedMessages = [];", to: "    this.queuedMessages = [];" },
  { id: "A1", file: REG, tests: T_AGT, why: "no count cap", find: "if (at >= FINISHED_KEEP || (TERMINAL_STATES", to: "if (false || (TERMINAL_STATES" },
  { id: "A2", file: REG, tests: T_AGT, why: "no age rule", find: "(TERMINAL_STATES.has(record.state) && now - ended(record) > FINISHED_KEEP_MS)) this.remove", to: "(false as boolean)) this.remove" },
  { id: "A3", file: REG, tests: T_AGT, why: "idle retired by age", find: "(TERMINAL_STATES.has(record.state) && now - ended(record) > FINISHED_KEEP_MS)) this.remove", to: "(now - ended(record) > FINISHED_KEEP_MS)) this.remove" },
  { id: "A4", file: REG, tests: T_AGT, why: "a move under way is dropped", find: "finishedState(record.state) && !pending.has(record.id)).sort", to: "finishedState(record.state)).sort" },
  { id: "A5", file: REG, tests: T_AGT, why: "owned elsewhere is counted", find: "filter((record) => !isDetached(record) && finishedState(record.state)", to: "filter((record) => finishedState(record.state)" },
  { id: "A6", file: REG, tests: T_AGT, why: "a running one is counted", find: "&& finishedState(record.state) && !pending", to: "&& !pending" },
  { id: "A7", file: REG, tests: T_AGT, why: "reconcile takes long-finished rows in (prune drops them: expected equivalent)", find: "        if (TERMINAL_STATES.has(made.state) && now - (made.endedAt ?? now) > FINISHED_KEEP_MS) continue;", to: "" },
  { id: "A8", file: REG, tests: T_AGT, why: "added lists dropped ids", find: "    report.added = report.added.filter((id) => this.records.has(id));\n", to: "" },
  { id: "A9", file: REG, tests: T_AGT, why: "host book's endedAt ignored", find: "endedAt: rec.status === \"running\" ? null : endedAtOf(rec, now),", to: "endedAt: rec.status === \"running\" ? null : now," },
  { id: "A10", file: REG, tests: T_AGT, why: "future endedAt not clamped", find: "Math.min(fromSwiftDate(rec.endedAt), now)", to: "fromSwiftDate(rec.endedAt)" },
  { id: "A11", file: REG, tests: T_AGT, why: "a state save does not count finished ones", find: "this.records.size > (sync ? FINISHED_KEEP : AGENTS_CAP)", to: "this.records.size > AGENTS_CAP" },
  { id: "A12", file: REG, tests: T_AGT, why: "ties keep the older (no reverse)", find: "const own = this.all.reverse().filter(", to: "const own = this.all.filter(" },
  { id: "P1", file: STORE, tests: T_AGT, why: "everything clipped", find: "if (isDetached(record) || !(record.state === \"idle\" || TERMINAL_STATES.has(record.state))) return record;", to: "" },
  { id: "P2", file: STORE, tests: T_AGT, why: "running ones clipped", find: "if (isDetached(record) || !(record.state === \"idle\" || TERMINAL_STATES.has(record.state))) return record;", to: "if (isDetached(record)) return record;" },
  { id: "P3", file: STORE, tests: T_AGT, why: "owned elsewhere clipped", find: "if (isDetached(record) || !(record.state", to: "if (!(record.state" },
  { id: "P4", file: STORE, tests: T_AGT, why: "texts limit 3000", find: "export const PERSISTED_TEXT_LIMIT = 300;", to: "export const PERSISTED_TEXT_LIMIT = 3000;" },
  { id: "P5", file: STORE, tests: T_AGT, why: "progress debounce 250 ms", find: "    }, PROGRESS_SAVE_MS);", to: "    }, 250);" },
  { id: "P6", file: STORE, tests: T_AGT, why: "flush writes whole texts", find: "if (take) writeFileAtomic(this.file, JSON.stringify(persisted(take())));", to: "if (take) writeFileAtomic(this.file, JSON.stringify(take()));" },
  { id: "P7", file: STORE, tests: T_AGT, why: "save writes whole texts", find: "    writeFileAtomic(this.file, JSON.stringify(persisted(file)));", to: "    writeFileAtomic(this.file, JSON.stringify(file));" },
  { id: "C1", file: COMP, tests: T_CMP, why: "no run after the first", find: "if (!first && !deps.recurring) return", to: "if (!first) return" },
  { id: "C2", file: COMP, tests: T_CMP, why: "marker rewritten each run", find: "if (!report.stopped && !report.failed.length && gate.first) {", to: "if (!report.stopped && !report.failed.length) {" },
  { id: "C3", file: COMP, tests: T_CMP, why: "no reclaim", find: "if (deps.recurring && evicted > 0 && !stopped()) reclaimed", to: "if (false as boolean) reclaimed" },
  { id: "C4", file: COMP, tests: T_CMP, why: "reclaim on a plain file", find: "        if (Number(db.pragma(\"auto_vacuum\")) !== 2) return 0;\n", to: "" },
  { id: "C5", file: COMP, tests: T_CMP, why: "no per-run budget", find: "const n = Math.min(step, free, budget - given);", to: "const n = Math.min(step, free);" },
  { id: "C6", file: COMP, tests: T_CMP, why: "no repeat", find: ".then(() => { if (!stopping && every > 0) schedule(every); });", to: ".then(() => {});" },
  { id: "C7", file: COMP, tests: T_CMP, why: "everyMs 0 repeats", find: ".then(() => { if (!stopping && every > 0) schedule(every); });", to: ".then(() => { if (!stopping) schedule(every); });" },
  { id: "C8", file: COMP, tests: T_CMP, why: "repeats after stop", find: ".then(() => { if (!stopping && every > 0) schedule(every); });", to: ".then(() => { if (every > 0) schedule(every); });" },
  { id: "C9", file: COMP, tests: T_CMP, why: "a quiet run logs", find: "      if (evicted > 0 || report.failed.length) {\n        log(`compaction: periodic prune", to: "      if (true as boolean) {\n        log(`compaction: periodic prune" },
  { id: "C10", file: COMP, tests: T_CMP, why: "recurring runs not quiet", find: "const quiet = deps.recurring === true && !gate.first;", to: "const quiet = false;" },
  { id: "C11", file: COMP, tests: T_CMP, why: "not recurring from startBackgroundPrune", find: "pruneInBackground({ ...deps, recurring: true, stopped:", to: "pruneInBackground({ ...deps, stopped:" },
];

function sh(cmd: string, args: string[]): { code: number | null; out: string } {
  const r = spawnSync(cmd, args, { cwd: desktop, encoding: "utf8", timeout: 300_000 });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
const build = () => { const b = sh("npm", ["run", "build"]); if (b.code !== 0) throw new Error(`build failed: ${b.out.slice(-800)}`); };

function run(tag: string, files: string[]): { failed: Set<string>; total: number; passed: number; err: string } {
  const out = path.join(os.tmpdir(), `mut-${tag}-${process.pid}.json`);
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("VITEST") || k.startsWith("BOTLING_") || k === "NODE_OPTIONS") delete env[k];
  const r = spawnSync("npx", ["vitest", "run", ...files, "--reporter=json", `--outputFile.json=${out}`], { cwd: desktop, env, encoding: "utf8", timeout: 420_000 });
  const failed = new Set<string>();
  let total = 0, passed = 0, err = "";
  try {
    const j = JSON.parse(fs.readFileSync(out, "utf8"));
    for (const f of j.testResults ?? []) {
      if (f.status === "failed" && !(f.assertionResults ?? []).length) failed.add(`${path.basename(f.name)} :: (file failed) ${String(f.message ?? "").slice(0, 300)}`);
      for (const a of f.assertionResults ?? []) {
        total++;
        if (a.status === "failed") failed.add(`${path.basename(f.name)} :: ${a.fullName} :: ${String((a.failureMessages ?? [])[0] ?? "").split("\n")[0]!.slice(0, 200)}`);
        else if (a.status === "passed") passed++;
      }
    }
  } catch {
    err = `no json (exit ${r.status}): ${String(r.stderr).slice(-400)} ${String(r.stdout).slice(-400)}`;
  }
  try { fs.unlinkSync(out); } catch { /* gone */ }
  return { failed, total, passed, err };
}

it("mutation batch", () => {
  const lines: string[] = [];
  const say = (line: string) => { lines.push(line); console.log(line); };
  build();
  const base = run("base", RELATED);
  say(`BASELINE: ${base.passed}/${base.total} passed; failing: ${base.failed.size}${base.err ? " ERR " + base.err : ""}`);
  for (const f of base.failed) say(`  baseline FAIL ${f}`);
  const survivors: string[] = [];
  if (!base.failed.size && !base.err) {
    for (const m of MUTANTS) {
      const file = path.join(desktop, m.file);
      const orig = fs.readFileSync(file, "utf8");
      const n = orig.split(m.find).length - 1;
      if (n !== 1) { say(`${m.id}: NOT APPLIED (found ${n}x) ${m.why}`); survivors.push(`${m.id} not applied`); continue; }
      fs.writeFileSync(file, orig.replace(m.find, () => m.to));
      let r;
      try { build(); r = run(m.id, m.tests); } finally { fs.writeFileSync(file, orig); build(); }
      const verdict = r.err ? `ERROR ${r.err}` : r.failed.size ? `killed by ${r.failed.size}: ${[...r.failed][0]}` : "SURVIVED";
      if (!r.failed.size) survivors.push(`${m.id} (${m.why})`);
      say(`${m.id}: ${verdict} — ${m.why}`);
    }
  }
  // Main comparison: the branch's three earlier failures on main's source.
  try {
    let g = sh("git", ["checkout", MAIN_SHA, "--", "src", "test/botlingd-harness.ts", "test/unit/head.test.ts"]);
    say(`MAIN: checkout ${g.code} ${g.out.trim().slice(0, 200)}`);
    build();
    const onMain = run("main", ["test/unit/server-botlingd.test.ts", "test/unit/head.test.ts"]);
    say(`MAIN (main src, main harness, main head.test): ${onMain.passed}/${onMain.total} passed${onMain.err ? " ERR " + onMain.err : ""}`);
    for (const f of onMain.failed) say(`  main FAIL ${f}`);
    g = sh("git", ["checkout", "HEAD", "--", "test/botlingd-harness.ts", "test/unit/head.test.ts"]);
    build();
    const fixed = run("main-fixed", ["test/unit/server-botlingd.test.ts", "test/unit/head.test.ts"]);
    say(`MAIN + this review's test fixes (main src, new harness, new head.test): ${fixed.passed}/${fixed.total} passed${fixed.err ? " ERR " + fixed.err : ""}`);
    for (const f of fixed.failed) say(`  main+fix FAIL ${f}`);
  } finally {
    sh("git", ["checkout", "HEAD", "--", "src", "test"]);
    build();
  }
  say(`SURVIVORS: ${survivors.length ? survivors.join("; ") : "none"}`);
  expect(base.failed.size === 0 && !base.err, lines.join("\n")).toBe(true);
}, 7_200_000);
