// TEMPORARY review harness (L-010, CS-09) for bot/agy-worker-full: one run, one connection. The related test files once with no
// mutant (the baseline: a failure voids the batch), then each mutant in turn (patch src, run the src-only files, restore). Each
// mutant is judged twice from one run: by the implementer's tests (every test whose name lacks "review probe") and by the
// review probes. agy-permission-settings-core reads the built core (out/): it is in the baseline only, never a mutant's judge
// (no rebuild per mutant), so no mutant is judged by it. Removed again in the next commit.
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const SRC_FILES = ["agy-worker-full", "agy-worker-full-review", "agy-acp", "agy-core", "agy-delegation-policy", "agy-worker-bridge", "agy-worker-choice", "engine-permissions"].map((f) => `test/unit/${f}.test.ts`);
const BASELINE_FILES = [...SRC_FILES, "test/unit/agy-permission-settings-core.test.ts"];
const PROBE = "review probe";
const POLICY = "src/core/agent/agy-worker-policy.ts", SETTINGS = "src/core/settings.ts", ACP = "src/core/agent/agy-acp.ts", WORKERS = "src/core/agent/agy-workers.ts", HEAD = "src/core/bot/head.ts";
const add = (name: string) => [`"generate_image"];`, `"generate_image", "${name}"];`] as [string, string];
const HEAD_FN = "workerBypassPermissions: () => { const now = this.options.launch?.(); return now?.agyWorkerBypassPermissions ?? now?.agyBypassPermissions === true; },";

/** [name, file, [from, to][]] */
const MUTANTS: Array<[string, string, Array<[string, string]>]> = [
  ["A1 Full default off", POLICY, [["AGY_WORKERS_FULL_BY_DEFAULT = true;", "AGY_WORKERS_FULL_BY_DEFAULT = false;"]]],
  ["A2 native tools off", POLICY, [["AGY_WORKER_NATIVE_TOOLS_ENABLED = true;", "AGY_WORKER_NATIVE_TOOLS_ENABLED = false;"]]],
  ["A3 + create_file", POLICY, [add("create_file")]],
  ["A4 + edit_file", POLICY, [add("edit_file")]],
  ["A5 + run_command", POLICY, [add("run_command")]],
  ["A6 + start_subagent", POLICY, [add("start_subagent")]],
  ["A7 + invoke_subagent", POLICY, [add("invoke_subagent")]],
  ["A8 + ask_question", POLICY, [add("ask_question")]],
  ["A9 maySpecWrite gate dropped (policy)", POLICY, [["...(options.specLocked ? [] : AGY_WORKER_NATIVE_WRITE_TOOLS)", "...AGY_WORKER_NATIVE_WRITE_TOOLS"]]],
  ["A10 maySpecWrite gate inverted", POLICY, [["options.specLocked ? [] : AGY_WORKER_NATIVE_WRITE_TOOLS", "options.specLocked ? AGY_WORKER_NATIVE_WRITE_TOOLS : []"]]],
  ["A11 approval mode gets native tools", POLICY, [["if (!AGY_WORKER_NATIVE_TOOLS_ENABLED || !options.full) return base;", "if (!AGY_WORKER_NATIVE_TOOLS_ENABLED) return base;"]]],
  ["A12 native switch not read (equivalent while true)", POLICY, [["if (!AGY_WORKER_NATIVE_TOOLS_ENABLED || !options.full) return base;", "if (!options.full) return base;"]]],
  ["A13 finish dropped", POLICY, [['const base = ["finish"];', "const base: string[] = [];"]]],
  ["A14 unreadable answer -> Full", POLICY, [["catch { return false; }", "catch { return true; }"]]],
  ["A15 truthy answer -> Full", POLICY, [["return config.workerBypassPermissions() === true;", "return !!config.workerBypassPermissions();"]]],
  ["A16 no app answer -> always Full", POLICY, [["if (!config.workerBypassPermissions) return config.bypassPermissions === true;", "if (!config.workerBypassPermissions) return true;"]]],
  ["A17 no app answer -> never Full", POLICY, [["if (!config.workerBypassPermissions) return config.bypassPermissions === true;", "if (!config.workerBypassPermissions) return false;"]]],
  ["A18 mode read once at module level", POLICY, [["export function agyWorkerBypass(", "let memo: boolean | undefined;\nexport function agyWorkerBypass("], ["try { return config.workerBypassPermissions() === true; }", "try { return memo ??= config.workerBypassPermissions() === true; }"]]],
  ["A19 app answer ignored (head's mode)", POLICY, [["if (!config.workerBypassPermissions) return", "if (true) return"]]],
  ["S1 non-boolean truthy", SETTINGS, [[": raw.agyBypassPermissions === true,", ": !!raw.agyBypassPermissions,"]]],
  ["S2 non-boolean -> default", SETTINGS, [[": raw.agyBypassPermissions === true,", ": raw.agyBypassPermissions === false ? false : AGY_WORKERS_FULL_BY_DEFAULT,"]]],
  ["S3 explicit false loses to default", SETTINGS, [["raw.agyBypassPermissions === undefined || raw.agyBypassPermissions === null ? AGY_WORKERS_FULL_BY_DEFAULT : raw.agyBypassPermissions === true", "AGY_WORKERS_FULL_BY_DEFAULT || raw.agyBypassPermissions === true"]]],
  ["S4 workers follow head setting", SETTINGS, [["raw.agyBypassPermissions === undefined || raw.agyBypassPermissions === null ? AGY_WORKERS_FULL_BY_DEFAULT : raw.agyBypassPermissions === true", "bool(raw.agyBypassPermissions, false)"]]],
  ["S5 null is not unset", SETTINGS, [["raw.agyBypassPermissions === undefined || raw.agyBypassPermissions === null ?", "raw.agyBypassPermissions === undefined ?"]]],
  ["S6 head default flipped", SETTINGS, [["agyBypassPermissions: bool(raw.agyBypassPermissions, false),\n    // Antigravity's", "agyBypassPermissions: bool(raw.agyBypassPermissions, true),\n    // Antigravity's"]]],
  ["C1 head exclusion dropped", ACP, [["    if (this.config.worker !== true) return ACP_TOOLS;\n", ""]]],
  ["C2 head exclusion only for worker:false", ACP, [["if (this.config.worker !== true) return ACP_TOOLS;", "if (this.config.worker === false) return ACP_TOOLS;"]]],
  ["C3 worker always full list", ACP, [['full: this.mode === "yolo"', "full: true"]]],
  ["C4 sessionTools specLocked always false", ACP, [["specLocked: !maySpecWrite(", "specLocked: false && !maySpecWrite("]]],
  ["C5 sessionTools specLocked always true", ACP, [["specLocked: !maySpecWrite(", "specLocked: true || !maySpecWrite("]]],
  ["C6 sessionTools default writers changed", ACP, [["this.config.specWriters ?? DEFAULT_SPEC_WRITERS) });", 'this.config.specWriters ?? ["gemini"]) });']]],
  ["C7 RED: session/new sends ACP_TOOLS (old code)", ACP, [["enabledTools: this.sessionTools()", "enabledTools: ACP_TOOLS"]]],
  ["C8 sessionTools widened to head", ACP, [["if (this.config.worker !== true) return ACP_TOOLS;", 'if (this.config.worker !== true) return agyWorkerEnabledTools({ full: this.mode === "yolo", specLocked: true });']]],
  ["W1 RED: worker inherits head mode (old code)", WORKERS, [["bypassPermissions:agyWorkerBypass(this.config),", ""]]],
  ["W2 mode read at coordinator start", WORKERS, [["if(!config.acpHome)throw new Error('Worker profile required.');", "if(!config.acpHome)throw new Error('Worker profile required.');(this as any).startMode=agyWorkerBypass(config);"], ["bypassPermissions:agyWorkerBypass(this.config),", "bypassPermissions:(this as any).startMode,"]]],
  ["W3 worker always Full", WORKERS, [["bypassPermissions:agyWorkerBypass(this.config),", "bypassPermissions:true,"]]],
  ["W4 head mode wins over the read (spread order)", WORKERS, [["const config:AgyConfig={...this.config,worker:true,workerEngine,model:chosen.model,effort:chosen.effort,bypassPermissions:agyWorkerBypass(this.config),", "const config:AgyConfig={bypassPermissions:agyWorkerBypass(this.config),...this.config,worker:true,workerEngine,model:chosen.model,effort:chosen.effort,"]]],
  ["H1 worker mode from launch at head start", HEAD, [["workerBypassPermissions: () => { const now = this.options.launch?.(); return", "workerBypassPermissions: () => { const now = launch; return"]]],
  ["H2 worker mode always Full", HEAD, [[HEAD_FN, "workerBypassPermissions: () => true,"]]],
  ["H3 old launch answer -> Full", HEAD, [["?? now?.agyBypassPermissions === true; }", "?? true; }"]]],
  ["H4 head takes the worker setting", HEAD, [["bypassPermissions: launch.agyBypassPermissions === true, workerBypass", "bypassPermissions: launch.agyWorkerBypassPermissions === true, workerBypass"]]],
  ["H5 no live worker answer", HEAD, [[HEAD_FN, ""]]],
  ["H6 explicit false loses at head", HEAD, [["return now?.agyWorkerBypassPermissions ?? now?.agyBypassPermissions === true;", "return now?.agyWorkerBypassPermissions || true;"]]],
];

type Res = { code: number; failed: string[]; ran: number };
const run = (files: string[]): Res => {
  const out = join(mkdtempSync(join(tmpdir(), "agymut-")), "r.json");
  const p = spawnSync("npx", ["vitest", "run", ...files, "--reporter=json", `--outputFile=${out}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let failed: string[] = []; let ran = 0;
  try {
    const json = JSON.parse(readFileSync(out, "utf8")) as { testResults: Array<{ name?: string; message?: string; assertionResults: Array<{ status: string; fullName: string }> }> };
    for (const file of json.testResults) {
      for (const a of file.assertionResults) { ran++; if (a.status === "failed") failed.push(a.fullName); }
      if (file.assertionResults.length === 0 && file.message) failed.push(`FILE ERROR ${file.name ?? ""}: ${file.message.split("\n")[0]}`);
    }
  } catch (error) { failed = [`NO RESULT: ${(error as Error).message} ${p.stderr.slice(-400)}`]; }
  return { code: p.status ?? 1, failed, ran };
};
const count = (text: string, part: string) => text.split(part).length - 1;

describe("agy-worker-full mutation batch", () => {
  it("baseline, then each mutant", () => {
    const base = run(BASELINE_FILES);
    console.log(`MUTATION baseline: ${base.code === 0 && base.failed.length === 0 ? "PASS" : "FAIL"} (${base.ran} tests) ${base.failed.join(" | ")}`);
    expect(base.code, "baseline fails: the batch is void").toBe(0);
    expect(base.failed).toEqual([]);
    const lines: string[] = [];
    for (const [name, file, edits] of MUTANTS) {
      const original = readFileSync(file, "utf8");
      try {
        let text = original, bad = "";
        for (const [from, to] of edits) { const n = count(text, from); if (n !== 1) { bad = `${n} matches of ${JSON.stringify(from.slice(0, 60))}`; break; } text = text.replace(from, to); }
        if (bad) { lines.push(`MUTATION ${name}: NOT APPLIED (${bad})`); continue; }
        writeFileSync(file, text);
        const r = run(SRC_FILES);
        const impl = r.failed.filter((n) => !n.includes(PROBE));
        const probe = r.failed.filter((n) => n.includes(PROBE));
        const verdict = impl.length ? "KILLED by implementer tests" : probe.length ? "SURVIVED implementer tests, KILLED by review probe" : "SURVIVED";
        lines.push(`MUTATION ${name}: ${verdict} [impl ${impl.length}, probe ${probe.length}] ${impl.concat(probe).slice(0, 3).join(" | ").slice(0, 300)}`);
      } finally { writeFileSync(file, original); }
    }
    console.log(lines.join("\n"));
  }, 3_000_000);
});
