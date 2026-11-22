// TEMPORARY review harness (L-010, CS-09) for bot/worker-bgwake: one run, one connection. The related tests once with no mutant
// (the baseline: a failure voids the batch), the new tests against main's product code (b5243b2b5: they should be red), then each
// mutant in turn (patch, npm run build, related tests with --bail, restore): the cheapest files first, the rest only when the mutant is
// still alive. Removed again before the merge.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";

const FIRST = ["test/unit/claude-workers.test.ts", "test/unit/worker-waiting-view.test.ts"];
const RELATED = [...FIRST, "../spec/tests/worker-process.spec.test.ts", "test/unit/background-tasks.test.ts", "test/unit/rail-workers-render.test.ts"];
const CW = "src/core/agent/claude-workers.ts";
const SUB = "../Web/src/subagent.ts";
const AD = "spec-adapters/worker-process-adapter.ts";

/** [name, file, from, to] */
const MUTANTS: Array<[string, string, string, string]> = [
  ["C1 a command holds no report", CW, '(task.kind === "monitor" || task.kind === "command") && now', 'task.kind === "monitor" && now'],
  ["C2 a command's start does not re-aim the hold", CW, '      this.monitorChanged(proc);\n    }\n    else if (item.kind === "subagentStarted"', '      if (monitor) this.monitorChanged(proc);\n    }\n    else if (item.kind === "subagentStarted"'],
  ["C3 a command's end does not re-aim the hold", CW, 'if (gone?.kind === "monitor" || gone?.kind === "command") this.monitorChanged(proc);', 'if (gone?.kind === "monitor") this.monitorChanged(proc);'],
  ["C4 the row always says Monitor running", CW, 'kind: live.kind === "monitor" ? "monitorRunning" : "command"', 'kind: "monitorRunning" as const'],
  ["C5 the row's kinds swapped", CW, 'kind: live.kind === "monitor" ? "monitorRunning" : "command"', 'kind: live.kind === "monitor" ? "command" : "monitorRunning"'],
  ["C6 no cap on what holds", CW, '&& now - task.since < MONITOR_HOLD_MS).sort', ').sort'],
  ["C7 an agent holds the report too", CW, '(task.kind === "monitor" || task.kind === "command") && now', 'now'],
  ["W1 a held command says not delivered", SUB, 'if (on.kind === "command" && on.queued === 0) return', 'if (false) return'],
  ["W2 any command wait says it reports when it ends", SUB, 'if (on.kind === "command" && on.queued === 0) return', 'if (on.kind === "command") return'],
  ["A1 adapter: a held report's command wait counts as a held run", AD, '&& on.kind !== "apiRetry" && on.queued > 0 ? on : null', '&& on.kind !== "apiRetry" ? on : null'],
];

const summary = (text: string) => text.split("\n").filter((line) => /FAIL|✗|×|Tests |Test Files|AssertionError|Error:/.test(line)).slice(0, 12).join("\n");
const run = (files: string[], bail = true) => {
  const out = spawnSync("npx", ["vitest", "run", ...files, ...(bail ? ["--bail", "1"] : []), "--reporter=dot"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: out.status ?? 1, tail: summary(`${out.stdout}\n${out.stderr}`) };
};
const build = () => execFileSync("npm", ["run", "build"], { encoding: "utf8", stdio: "pipe" });
const judge = () => {
  for (const [stage, files] of [["first", FIRST], ["related", RELATED]] as const) {
    const result = run([...files]);
    if (result.code !== 0) return { killed: true, by: `${stage}: ${result.tail.split("\n").find((line) => /FAIL|×/.test(line)) ?? result.tail.split("\n")[0]}` };
  }
  return { killed: false, by: "" };
};

describe("mutation batch", () => {
  it("baseline, old code, then each mutant", () => {
    if (!existsSync("../Web/node_modules")) symlinkSync("../desktop/node_modules", "../Web/node_modules");
    build();
    const base = run(RELATED, false);
    console.log(`MUTATION baseline: ${base.code === 0 ? "PASS" : "FAIL"}\n${base.tail}`);
    expect(base.code, "baseline fails: the batch is void").toBe(0);

    // The new tests against main's product code (b5243b2b5): they should be red there.
    const PRODUCT = ["desktop/src/core/agent/claude-workers.ts", "Web/src/subagent.ts", "Web/src/locales/en.ts", "Web/src/locales/zh-Hant.ts"];
    try {
      execFileSync("git", ["checkout", "b5243b2b5", "--", ...PRODUCT], { cwd: "..", stdio: "pipe" });
      build();
      for (const file of FIRST) {
        const out = spawnSync("npx", ["vitest", "run", file, "--reporter=verbose"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
        const failed = `${out.stdout}`.split("\n").filter((line) => /^\s*(×|✗)/.test(line)).map((line) => line.trim()).join("\n");
        console.log(`MUTATION old-code ${file}: ${out.status === 0 ? "PASSES (not red)" : "fails (red)"}\n${failed}`);
      }
    } finally {
      execFileSync("git", ["checkout", "HEAD", "--", ...PRODUCT], { cwd: "..", stdio: "pipe" });
    }
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no", "--", "Web", "desktop/src", "desktop/test", "desktop/spec-adapters", "spec"], { cwd: "..", encoding: "utf8" }).trim();
    console.log(`MUTATION tree after old-code run: ${dirty ? `DIRTY\n${dirty}` : "clean"}`);
    expect(dirty).toBe("");

    const survived: string[] = [];
    const notApplied: string[] = [];
    for (const [name, file, from, to] of MUTANTS) {
      const original = readFileSync(file, "utf8");
      if (!original.includes(from)) { notApplied.push(name); console.log(`MUTATION ${name}: NOT APPLIED`); continue; }
      try {
        writeFileSync(file, original.replace(from, to));
        build();
        const verdict = judge();
        console.log(`MUTATION ${name}: ${verdict.killed ? "killed" : "SURVIVED"}${verdict.killed ? ` | ${verdict.by}` : ""}`);
        if (!verdict.killed) survived.push(name);
      } finally {
        writeFileSync(file, original);
      }
    }
    build();
    console.log(`MUTATION summary: ${MUTANTS.length} mutants, ${survived.length} survived ${JSON.stringify(survived)}, ${notApplied.length} not applied ${JSON.stringify(notApplied)}`);
    expect(notApplied).toEqual([]);
  }, 7_000_000);
});
