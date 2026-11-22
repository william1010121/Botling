// TEMPORARY review harness (L-010, CS-09) for bot/at-name-space: one run, one connection. The related tests once with no mutant (the
// baseline: a failure voids the batch), then each mutant in turn (patch, npm run build, related tests with --bail, restore): the
// cheapest file first, the rest only when the mutant is still alive. Removed again before the merge.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const FIRST = ["test/unit/at-name-match.test.ts"];
const RELATED = [
  ...FIRST,
  "test/unit/callin-remote-members.test.ts",
  "test/unit/sub-bot-sibling-at.test.ts",
  "test/unit/at-path.test.ts",
  "test/unit/at-receipt.test.ts",
  "test/unit/at-call-errors.test.ts",
  "test/unit/call-in-status.test.ts",
  "test/unit/sub-bots.test.ts",
  "../spec/tests/callin.spec.test.ts",
];

const CV = "src/core/conversations.ts";
const CLOSE = "lower.startsWith(key) || lower.split(/[-_ /.]+/).includes(key) || ([...joined].length >= 2 && bare(lower) === joined);";

/** [name, file, from, to] */
const MUTANTS: Array<[string, string, string, string]> = [
  ["E1 no whole-name rule", CV, CLOSE, "lower.startsWith(key) || lower.split(/[-_ /.]+/).includes(key);"],
  ["E2 no 2-character floor", CV, CLOSE, CLOSE.replace("[...joined].length >= 2 && ", "")],
  ["E3 floor 3", CV, CLOSE, CLOSE.replace("[...joined].length >= 2", "[...joined].length >= 3")],
  ["E4 floor in UTF-16 units", CV, CLOSE, CLOSE.replace("[...joined].length >= 2", "joined.length >= 2")],
  ["E5 whole-name rule is a prefix", CV, CLOSE, CLOSE.replace("bare(lower) === joined", "bare(lower).startsWith(joined)")],
  ["B1 bare keeps '.'", CV, 'replace(/[-_ /.]+/g, "")', 'replace(/[-_ /]+/g, "")'],
  ["B2 bare keeps '/'", CV, 'replace(/[-_ /.]+/g, "")', 'replace(/[-_ .]+/g, "")'],
  ["B3 bare keeps '_'", CV, 'replace(/[-_ /.]+/g, "")', 'replace(/[- /.]+/g, "")'],
  ["B4 bare keeps '-'", CV, 'replace(/[-_ /.]+/g, "")', 'replace(/[_ /.]+/g, "")'],
  ["B5 bare keeps ' '", CV, 'replace(/[-_ /.]+/g, "")', 'replace(/[-_/.]+/g, "")'],
  ["B6 bare keeps case", CV, 'const bare = (name: string) => name.toLowerCase().replace(', 'const bare = (name: string) => name.replace('],
  ["L1 unknown list capped at 8", CV, "listNames(callable, LISTED_ALL_NAMES)", "listNames(callable)"],
  ["L2 cap 81", CV, "const LISTED_ALL_NAMES = 80;", "const LISTED_ALL_NAMES = 81;"],
  ["L3 cap < not <=", CV, "return names.length <= cap ?", "return names.length < cap ?"],
  ["L4 no 'more' count", CV, "${names.slice(0, cap).join(\", \")} and ${names.length - cap} more", "${names.slice(0, cap).join(\", \")}"],
  ["L5 peer names raw", CV, "`@${isRemoteMember(member) ? botName(member.name) : member.name}`", "`@${member.name}`"],
  ["L6 every name botName", CV, "`@${isRemoteMember(member) ? botName(member.name) : member.name}`", "`@${botName(member.name)}`"],
  ["P1 no local-wins filter", CV, "\n      .filter((member) => !isRemoteMember(member) || !localNames.has(member.name.toLowerCase()));", ";"],
  ["P2 local-wins drops every peer", CV, "!isRemoteMember(member) || !localNames.has(member.name.toLowerCase()));", "!isRemoteMember(member));"],
  ["P3 local names without kin", CV, "const localNames = new Set([...this.deps.members(), ...this.kinOf(chatId)].map(", "const localNames = new Set([...this.deps.members()].map("],
  ["P4 local names without members", CV, "const localNames = new Set([...this.deps.members(), ...this.kinOf(chatId)].map(", "const localNames = new Set([...this.kinOf(chatId)].map("],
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
const count = (text: string, part: string) => text.split(part).length - 1;

describe("mutation batch", () => {
  it("baseline, then each mutant", () => {
    build();
    const base = run(RELATED, false);
    console.log(`MUTATION baseline: ${base.code === 0 ? "PASS" : "FAIL"}\n${base.tail}`);
    expect(base.code, "baseline fails: the batch is void").toBe(0);

    const survived: string[] = [];
    const notApplied: string[] = [];
    for (const [name, file, from, to] of MUTANTS) {
      const original = readFileSync(file, "utf8");
      if (count(original, from) !== 1) { notApplied.push(name); console.log(`MUTATION ${name}: NOT APPLIED (${count(original, from)} matches)`); continue; }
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
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no", "--", "desktop/src"], { cwd: "..", encoding: "utf8" }).trim();
    console.log(`MUTATION tree after the batch: ${dirty ? `DIRTY\n${dirty}` : "clean"}`);
    console.log(`MUTATION summary: ${MUTANTS.length} mutants, ${survived.length} survived ${JSON.stringify(survived)}, ${notApplied.length} not applied ${JSON.stringify(notApplied)}`);
    expect(notApplied).toEqual([]);
    expect(dirty).toBe("");
  }, 7_000_000);
});
