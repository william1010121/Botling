// TEMPORARY (L-010 batch mutation check for the bot/reaction-float review; removed in the next commit).
// Copies the worktree, then for each mutant patches one src file in the copy and runs vitest on that mutant's related files there
// (desktop config for desktop/test, the Web config for Web/test). No selected test reads out/ (L-017), so nothing is rebuilt per mutant.
import { it } from "vitest";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const root = dirname(desktop);
const DESK = ["test/unit/notes-board.test.ts", "test/unit/board-summary.test.ts", "test/unit/chat-spacing.test.ts", "test/unit/compact-chat.test.ts"];
const WEB = ["test/chat-css-split.test.ts", "test/message-footer.test.ts", "test/chat-overflow.test.ts", "test/tokens.test.ts"];

const PILL = "body.chat-board .message-footer > .reactions:not(.has-reactions) { max-width: min(360px, calc(100vw - 2 * var(--chat-inset))); }";
const NB = ["test/unit/notes-board.test.ts"];
const BS = ["test/unit/board-summary.test.ts"];
const CSS = "../Web/src/chat/07-notes-board.css";
// [name, file (relative to desktop/), find, replace, desktop test files, web test files]
const M: [string, string, string, string, string[], string[]][] = [
  ["F1 the floating rule is gone", CSS, PILL + "\n", "", NB, []],
  ["F2 cap is 100% of the footer again", CSS, "min(360px, calc(100vw", "min(100%, calc(100vw", NB, []],
  ["F3 min -> max", CSS, "max-width: min(360px, calc(100vw", "max-width: max(360px, calc(100vw", NB, []],
  ["F4 window margin 2x -> 1x", CSS, "calc(100vw - 2 * var(--chat-inset))", "calc(100vw - var(--chat-inset))", NB, []],
  ["F5 100vw -> 100%", CSS, "calc(100vw - 2 *", "calc(100% - 2 *", NB, []],
  ["F6 also hits .has-reactions", CSS, "body.chat-board .message-footer > .reactions:not(.has-reactions) { max-width", "body.chat-board .message-footer > .reactions { max-width", NB, []],
  ["F7 not under body.chat-board (Bubble style too)", CSS, "\nbody.chat-board .message-footer > .reactions:not(.has-reactions) { max-width", "\n.message-footer > .reactions:not(.has-reactions) { max-width", NB, []],
  ["F8 cap 360px -> 480px", CSS, "min(360px, calc(100vw", "min(480px, calc(100vw", NB, []],
  ["F9 the rule also sets right", CSS, "{ max-width: min(360px, calc(100vw - 2 * var(--chat-inset))); }", "{ max-width: min(360px, calc(100vw - 2 * var(--chat-inset))); right: 0; }", NB, []],
  ["F10 the rule also sets position", CSS, "{ max-width: min(360px, calc(100vw - 2 * var(--chat-inset))); }", "{ position: static; max-width: min(360px, calc(100vw - 2 * var(--chat-inset))); }", NB, []],
  ["O1 05 imported after 07 (Bubble rule wins)", "../Web/src/chat.css", "@import \"./chat/05-compact.css\";\n@import \"./chat/06-markdown-cards.css\";\n@import \"./chat/07-notes-board.css\";", "@import \"./chat/06-markdown-cards.css\";\n@import \"./chat/07-notes-board.css\";\n@import \"./chat/05-compact.css\";", NB, []],
  ["B1 Bubble rule's cap changed", "../Web/src/chat/05-compact.css", "max-width: min(100%, 360px);", "max-width: min(100%, 400px);", NB, []],
  ["B2 Bubble rule loses position: absolute", "../Web/src/chat/05-compact.css", "position: absolute; z-index: 4; top: calc(var(--chat-overlay-inset) * -2)", "position: relative; z-index: 4; top: calc(var(--chat-overlay-inset) * -2)", NB, []],
  ["S1 switch back on the right", CSS, "top: -11px; left: 14px;", "top: -11px; right: 14px;", BS, []],
  ["S2 switch has both left and right", CSS, "top: -11px; left: 14px;", "top: -11px; left: 14px; right: 14px;", BS, []],
  ["S3 switch loses its top offset", CSS, "top: -11px; left: 14px;", "left: 14px;", BS, []],
  ["S4 switch left is not a number", CSS, "top: -11px; left: 14px;", "top: -11px; left: auto;", BS, []],
  ["W1 Web hash: the pill rule gone", CSS, PILL + "\n", "", [], ["test/chat-css-split.test.ts"]],
  ["W2 Web hash: the switch on the right", CSS, "top: -11px; left: 14px;", "top: -11px; right: 14px;", [], ["test/chat-css-split.test.ts"]],
];

const env = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST"))) as NodeJS.ProcessEnv;

function runVitest(cwd: string, filters: string[]) {
  if (!filters.length) return { code: 0, total: 0, failed: [] as string[], files: 0, tail: "" };
  const out = join(cwd, "mutant-report.json");
  rmSync(out, { force: true });
  const r = spawnSync(process.execPath, [join(desktop, "node_modules/vitest/vitest.mjs"), "run", "--reporter=json", `--outputFile=${out}`, "--maxWorkers=2", ...filters], { cwd, env: env(), encoding: "utf8", timeout: 900_000 });
  let json: any = null;
  try { json = JSON.parse(readFileSync(out, "utf8")); } catch { /* no report */ }
  const failed: string[] = json ? json.testResults.flatMap((f: any) => f.assertionResults.filter((a: any) => a.status === "failed").map((a: any) => a.title)) : [];
  return { code: r.status, total: json?.numTotalTests ?? 0, failed, files: json?.testResults?.length ?? 0, tail: json ? "" : `${r.stdout}\n${r.stderr}`.slice(-1500) };
}

it("batch mutation check", () => {
  const tmp = mkdtempSync(join(tmpdir(), "mut-"));
  try {
    cpSync(root, tmp, { recursive: true, filter: (src) => ![".git", "node_modules", "out", "dist", ".bot", "release"].includes(basename(src)) });
    for (const dir of ["desktop", "Web", ""]) if (existsSync(join(root, dir, "node_modules"))) symlinkSync(join(root, dir, "node_modules"), join(tmp, dir, "node_modules"));
    const cwd = join(tmp, "desktop");
    const web = join(tmp, "Web");
    rmSync(join(cwd, "test/unit/zz-mutation-batch.test.ts"), { force: true });
    const both = (d: string[], w: string[]) => { const a = runVitest(cwd, d); const b = runVitest(web, w); return { code: a.code || b.code, total: a.total + b.total, failed: [...a.failed, ...b.failed], files: a.files + b.files, tail: a.tail + b.tail }; };
    const base = both(DESK, WEB);
    console.log(`MUTANT baseline(copy): exit ${base.code}, ${base.files} files, ${base.total} tests, failed ${base.failed.length} ${base.failed.join(" | ")}${base.tail}`);
    if (base.code !== 0 || base.failed.length || base.files < DESK.length + WEB.length) throw new Error("baseline in the copy does not pass: mutation results void");
    const originals = new Map<string, string>();
    let survived = 0;
    for (const [name, file, find, replace, desk, webFiles] of M) {
      const target = join(cwd, file);
      if (!originals.has(file)) originals.set(file, readFileSync(target, "utf8"));
      const original = originals.get(file)!;
      const n = original.split(find).length - 1;
      if (n !== 1) { console.log(`MUTANT ${name}: PATCH FAILED (found ${n}x)`); continue; }
      writeFileSync(target, original.replace(find, () => replace));
      const r = both(desk, webFiles);
      writeFileSync(target, original);
      const verdict = r.total === 0 ? "NOT EVALUATED" : r.failed.length ? "KILLED" : r.code === 0 ? "SURVIVED" : "KILLED(exit only)";
      if (verdict === "SURVIVED") survived += 1;
      console.log(`MUTANT ${name}: ${verdict} (${r.total} tests, failed ${r.failed.length}: ${r.failed.slice(0, 3).join(" | ")})${r.tail}`);
    }
    console.log(`MUTANT summary: ${M.length} mutants, ${survived} survived`);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}, 3_300_000);
