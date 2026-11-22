// TEMPORARY mutation batch (L-010, CS-09) of the review of bot/board-manual-summary's stale-summary increment: the 15 survivors of run 20261122-232447-70478-b54b1986, the review fixes' mutants, and RED (the source of 86aedd830 put back: the new tests must fail on it). One run, one connection. The related tests once with no mutant (the
// baseline: a failure voids the batch), the Web/test files this change touches (they are not in this vitest's include: run with Web's own
// config, reported, not part of the verdicts), then each mutant in turn (patch, npm run build, related tests with --bail, restore): the
// cheapest files first, the rest only when the mutant is still alive. Removed again before the merge.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";

const FIRST = [
  "test/unit/board-summary.test.ts",
  "builtin-plugins/botling.catchup/test/board-summary.test.ts",
  "builtin-plugins/botling.catchup/test/board-host.test.ts",
];
const RELATED = [
  ...FIRST,
  "builtin-plugins/botling.catchup/test/host.test.ts",
  "builtin-plugins/botling.catchup/test/core.test.ts",
  "builtin-plugins/botling.catchup/test/catchup.test.ts",
  "builtin-plugins/botling.catchup/test/group.test.ts",
  "builtin-plugins/botling.catchup/test/flicker.test.ts",
  "builtin-plugins/botling.catchup/test/fold.test.ts",
  "builtin-plugins/botling.catchup/test/no-jump.test.ts",
  "builtin-plugins/botling.catchup/test/shelf-view.test.ts",
  "builtin-plugins/botling.catchup/test/shelf.test.ts",
  "builtin-plugins/botling.catchup/test/compact.test.ts",
  "builtin-plugins/botling.catchup/test/full-components.test.ts",
  "builtin-plugins/botling.catchup/test/viewer.test.ts",
  "builtin-plugins/botling.catchup/test/decision-sync-viewer.test.ts",
  "builtin-plugins/botling.catchup/test/web-component.test.ts",
  "test/unit/notes-board.test.ts",
  "test/unit/compact-chat.test.ts",
  "test/unit/subagent-rendering.test.ts",
  "test/unit/settings-dropdowns.test.ts",
  "test/unit/plugin-kernel-goldens.test.ts",
  "test/unit/agy-subagent-header.test.ts",
  "test/unit/engine-avatar.test.ts",
  "test/unit/subagent-view-media.test.ts",
  "test/unit/worker-waiting-view.test.ts",
];
const WEB = [
  "test/chat-css-split.test.ts", "test/tokens.test.ts", "test/decorations.test.ts", "test/notes-board.test.ts",
  "test/history-paging.test.ts", "test/history-window.test.ts", "test/i18n.test.ts", "test/chat.test.ts",
];

const DEC = "../Web/src/decorations.ts";
const BS = "../Web/src/board-summary.ts";
const TU = "../Web/src/turns.ts";
const MA = "../Web/src/main.ts";
const GR = "builtin-plugins/botling.catchup/src/group.ts";
const CA = "builtin-plugins/botling.catchup/src/catchup.ts";
const CSS = "../Web/src/chat/07-notes-board.css";

/** [name, file, from, to] */
const MUTANTS: Array<[string, string, string, string]> = [
  ["B1 double press asks twice", BS, '  if (asking.has(head)) return false;\n', ''],
  ["B2 old start failure kept", BS, '  failedAsks.delete(head);\n  asking.set(head', '  asking.set(head'],
  ["B3 failAsk marks without an ask", BS, '  if (asking.delete(head)) failedAsks.add(head);', '  asking.delete(head); failedAsks.add(head);'],
  ["B12 press while busy", BS, '  if (mode === "busy") return;\n', ''],
  ["T2 notice not a reply", TU, '(row.classList.contains("bot") || row.classList.contains("notice"))', 'row.classList.contains("bot")'],
  ["T8 rejection not shown", TU, '(started) => { if (!started) failed(); }, failed);', '(started) => { if (!started) failed(); }, () => {});'],
  ["T11 canAsk default false", TU, 'askers.get(list)?.() ?? true', 'askers.get(list)?.() ?? false'],
  ["D4 headOf any role", DEC, 'if (state.messages[i]!.role === "user") return state.messages[i]!.id;', 'return state.messages[i]!.id;'],
  ["D9 ask rejection throws", DEC, '.then((started) => started === true, () => false)', '.then((started) => started === true)'],
  ["G3 any answer started", GR, '?.started === true);', '?.started !== false);'],
  ["C1 settle any board", CA, '      if (state.open === undefined || state.messageIds[0] !== source[0]!.id) continue;', '      if (state.open === undefined) continue;'],
  ["C14 restore skips reply check", CA, '      if (!replyCount(source)) continue;\n', ''],
  ["N6 automatic keeps the old one", CA, 'if (!automatic && !replaces && old.phase', 'if (!replaces && old.phase'],
  ["N8 adopt without the in-book check", CA, 'if (book?.get(state.key) === state) book.delete(replaced);', 'book?.delete(replaced);'],
  ["N17 kept one that is itself replaced", CA, '&& old.phase === "ready" && !old.replaces) replaces', '&& old.phase === "ready") replaces'],
  ["F1a stale new summary does not answer", BS, "(seen === \"ready\" || (seen.status === \"stale\" && key !== \"\" && key !== entry.key))", "(seen === \"ready\")"],
  ["F1b the stale one it replaces answers", BS, "(seen.status === \"stale\" && key !== \"\" && key !== entry.key)", "(seen.status === \"stale\" && key !== \"\")"],
  ["F1c second button keeps no key", BS, "    if (redo.dataset.key !== info.key) redo.dataset.key = info.key;\n", ""],
  ["F1d page passes no key", DEC, "summary === true ? id : \"\")) setBoardMode", "\"\")) setBoardMode"],
  ["F1e press keeps no key", BS, "startAsk(head, Number(button.dataset.run ?? -1), button.dataset.key ?? \"\")", "startAsk(head, Number(button.dataset.run ?? -1), \"\")"],
  ["F2a stale counts a reply between its lines (the old rule)", CA, "function grown(records: ChatRecord[], position: Map<string, number>, state: CatchUpState): boolean {\n  if (position.get(state.messageIds[0] ?? \"\") === undefined) return false;\n  let last = -1;\n  for (const id of state.messageIds) last = Math.max(last, position.get(id) ?? -1);\n  for (let i = last + 1; i < records.length && records[i]!.role !== \"user\"; i++) {\n    const record = records[i]!;\n    if (isSummaryReply(record) && !isOpenQuestion(record)) return true;\n  }\n  return false;\n}", "function grown(records: ChatRecord[], position: Map<string, number>, state: CatchUpState): boolean {\n  const first = position.get(state.messageIds[0] ?? \"\");\n  if (first === undefined) return false;\n  const covered = new Set(state.messageIds);\n  for (let i = first; i < records.length && records[i]!.role !== \"user\"; i++) {\n    const record = records[i]!;\n    if (isSummaryReply(record) && !isOpenQuestion(record) && !covered.has(record.id)) return true;\n  }\n  return false;\n}"],
  ["F2b first line gone not checked", CA, "  if (position.get(state.messageIds[0] ?? \"\") === undefined) return false;\n  let last", "  let last"],
];


/** RED: the source of 86aedd830 (before the stale summary) put back; the new tests must fail on it. */
const RED_FILES = [
  "Web/src/board-summary.ts", "Web/src/decorations.ts", "Web/src/turns.ts", "Web/src/chat/07-notes-board.css", "Web/src/locales/en.ts", "Web/src/locales/zh-Hant.ts",
  "desktop/builtin-plugins/botling.catchup/src/catchup.ts", "desktop/builtin-plugins/botling.catchup/src/group.ts", "desktop/builtin-plugins/botling.catchup/src/types.ts",
];

const summary = (text: string) => text.split("\n").filter((line) => /FAIL|✗|×|Tests |Test Files|AssertionError|Error:/.test(line)).slice(0, 40).join("\n");
const run = (files: string[], bail = true, cwd = ".") => {
  const out = spawnSync("npx", ["vitest", "run", ...files, ...(bail ? ["--bail", "1"] : []), "--reporter=dot"], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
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
  it("baseline, Web tests, then each mutant", () => {
    if (!existsSync("../Web/node_modules")) symlinkSync("../desktop/node_modules", "../Web/node_modules");
    build();
    const base = run(RELATED, false);
    console.log(`MUTATION baseline: ${base.code === 0 ? "PASS" : "FAIL"}\n${base.tail}`);
    expect(base.code, "baseline fails: the batch is void").toBe(0);

    const web = spawnSync("npx", ["vitest", "run", ...WEB, "--reporter=verbose"], { cwd: "../Web", encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const webFailed = `${web.stdout}`.split("\n").filter((line) => /^\s*(×|✗)|FAIL/.test(line)).map((line) => line.trim()).slice(0, 30).join("\n");
    console.log(`MUTATION web tests (Web config): ${web.status === 0 ? "PASS" : "FAIL"}\n${summary(`${web.stdout}\n${web.stderr}`)}\n${webFailed}`);

    // RED: the old source with the new tests.
    {
      const saved = RED_FILES.map((path) => [path, readFileSync(`../${path}`, "utf8")] as const);
      try {
        for (const path of RED_FILES) writeFileSync(`../${path}`, execFileSync("git", ["show", `86aedd830:${path}`], { cwd: "..", encoding: "utf8" }));
        build();
        const out = spawnSync("npx", ["vitest", "run", ...FIRST, "--reporter=verbose"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
        const text = `${out.stdout}\n${out.stderr}`;
        const failed = text.split("\n").filter((line) => /^\s*(×|✗)/.test(line)).map((line) => line.trim());
        console.log(`MUTATION RED old source (86aedd830) with the new tests: ${out.status === 0 ? "ALL PASS (not red!)" : "red"}\n${summary(text).split("\n").filter((line) => /Tests |Test Files/.test(line)).join("\n")}\n${failed.join("\n")}`);
      } finally {
        for (const [path, text] of saved) writeFileSync(`../${path}`, text);
      }
    }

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
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no", "--", "Web", "desktop/src", "desktop/builtin-plugins"], { cwd: "..", encoding: "utf8" }).trim();
    console.log(`MUTATION tree after the batch: ${dirty ? `DIRTY\n${dirty}` : "clean"}`);
    console.log(`MUTATION summary: ${MUTANTS.length} mutants, ${survived.length} survived ${JSON.stringify(survived)}, ${notApplied.length} not applied ${JSON.stringify(notApplied)}`);
    expect(notApplied).toEqual([]);
    expect(dirty).toBe("");
  }, 7_000_000);
});
