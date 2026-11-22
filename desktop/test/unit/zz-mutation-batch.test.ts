// TEMPORARY review harness (L-010, CS-09) for bot/at-receipt: one run, one connection. The related tests once with no mutant
// (the baseline: a failure voids the batch), the new tests against main's product code (2e5794e69: the receipt tests should be red),
// then each mutant in turn (patch, npm run build, related tests with --bail, restore): the cheapest files first, the rest only when
// the mutant is still alive. Removed again before the merge.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";

const FIRST = ["test/unit/at-receipt.test.ts"];
const SPEC = ["../spec/tests/callin.spec.test.ts", "../spec/tests/relayed-card.spec.test.ts"];
const RELATED = [
  ...FIRST, ...SPEC,
  "test/unit/at-name-match.test.ts", "test/unit/at-call-errors.test.ts", "test/unit/at-path.test.ts", "test/unit/call-in-status.test.ts",
  "test/unit/sub-bot-sibling-at.test.ts", "test/unit/at-call-followup.test.ts", "test/unit/at-call-followup-choices.test.ts",
  "test/unit/relayed-card-answer.test.ts", "test/unit/callin-remote-members.test.ts", "test/unit/conversations.test.ts",
  "test/unit/callin-late.test.ts", "test/unit/callin-host.test.ts",
];
const CV = "src/core/conversations.ts";
const AD = "spec-adapters/callin-adapter.ts";

/** [name, file, from, to] */
const MUTANTS: Array<[string, string, string, string]> = [
  ["C1 a short-written name gets a receipt too", CV, "depth: depth + 1, receipt: !written }", "depth: depth + 1, receipt: true }"],
  ["C2 no once-guard", CV, "if (first && caller?.receipt && !remote)", "if (caller?.receipt && !remote)"],
  ["C3 a remote bot gets a receipt", CV, "if (first && caller?.receipt && !remote)", "if (first && caller?.receipt)"],
  ["C4 a user's @ gets a receipt", CV, "if (first && caller?.receipt && !remote)", "if (first && !remote)"],
  ["C5 any bot @ gets a receipt (receipt flag ignored)", CV, "if (first && caller?.receipt && !remote)", "if (first && caller && !remote)"],
  ["C6 the receipt is posted when queued, not when begun", CV,
    "    this.startCallIn(chat, [recipient], record.id, null, { message: record.id, recipient: recipient.id, body, depth: depth + 1, receipt: !written });",
    "    if (!written) chat.appNotice(`Sent to @${recipient.name}.`);\n    this.startCallIn(chat, [recipient], record.id, null, { message: record.id, recipient: recipient.id, body, depth: depth + 1 });"],
  ["C7 the receipt wakes the sender (appMessage)", CV, "chat.appNotice(`Sent to @${member.name}.`);", "chat.appMessage(`Sent to @${member.name}.`);"],
  ["C8 the receipt's wording", CV, "chat.appNotice(`Sent to @${member.name}.`);", "chat.appNotice(`Sent to ${member.name}.`);"],
  ["C9 the local turn is not given onBegin", CV,
    "{ asked: asked || `@${member.name}`, by: \"user\" as const }), onBegin,",
    "{ asked: asked || `@${member.name}`, by: \"user\" as const }), onBegin: () => { began = true; delivery?.began(); },"],
  ["A1 adapter counts the receipt as a model notice", AD, ' && !String(args[0]).startsWith("Sent to @")', ""],
];

const summary = (text: string) => text.split("\n").filter((line) => /FAIL|✗|×|Tests |Test Files|AssertionError|Error:/.test(line)).slice(0, 12).join("\n");
const run = (files: string[], bail = true) => {
  const out = spawnSync("npx", ["vitest", "run", ...files, ...(bail ? ["--bail", "1"] : []), "--reporter=dot"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: out.status ?? 1, tail: summary(`${out.stdout}\n${out.stderr}`) };
};
const build = () => execFileSync("npm", ["run", "build"], { encoding: "utf8", stdio: "pipe" });
const judge = () => {
  for (const [stage, files] of [["first", FIRST], ["spec", SPEC], ["related", RELATED]] as const) {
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

    // The new tests against main's product code (2e5794e69): the receipt tests should be red there.
    const PRODUCT = ["desktop/src/core/conversations.ts"];
    try {
      execFileSync("git", ["checkout", "2e5794e69", "--", ...PRODUCT], { cwd: "..", stdio: "pipe" });
      build();
      for (const file of [...FIRST, SPEC[0]!]) {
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
