// TEMPORARY (L-010 / CS-03 batch mutation check for the bot/report-free fix round; removed in the next commit).
// Copies the worktree, then for each mutant patches one src file in the copy and runs vitest on report-build.test.ts there.
// report-build.test.ts imports the plugin sources directly and reads no out/ (L-017), so nothing is rebuilt per mutant.
import { it } from "vitest";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const root = dirname(desktop);
const T = ["test/unit/report-build.test.ts"];
const BR = "builtin-plugins/botling.report/src/build-report.ts";
const BC = "builtin-plugins/botling.report/src/build-cli.ts";

// [name, file (relative to desktop/), find, replace]
const M: [string, string, string, string][] = [
  // Survivors of the review batch (run 20261130-011149-82269-239f8ad6), now with probes:
  ["B3 containment without separator (sibling prefix)", BR, "!real.startsWith(rootReal + sep)", "!real.startsWith(rootReal)"],
  ["B13 image extension (MIME) guard removed", BR, "if (!mime) {\n      addErr(`unsupported image format", "if (false) {\n      addErr(`unsupported image format"],
  ["B14 non-image data: URI accepted", BR, "if (/^data:/i.test(rawSrc)) addErr(", "if (false) addErr("],
  ["B17 invalid diagram JSON swallowed", BR, "addErr(`diagram \"${rel}\" failed: ${err instanceof Error ? err.message : String(err)}`);", ""],
  ["C5 temp open without O_EXCL/O_NOFOLLOW", BC, "constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW", "constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC"],
  ["C6 any missing parent folder is created", BC, 'if (basename(parent) === "artifacts" && existsSync(grand) && statSync(grand).isDirectory()) {', "if (existsSync(grand)) {"],
  ["C7 a failed (strict) build still writes", BC, "if (!result.ok || !result.html) {", "if (!result.html) {"],
  // Guards added by the fix round (readInside):
  ["R1 readInside regular-file check removed", BR, "if (!opened.isFile()) return {", "if (false) return {"],
  ["R2 readInside re-resolve error ignored", BR, "if (again.error) return { error: again.error };", ""],
  ["R3 readInside path/dev:ino recheck removed", BR, "if (again.path !== checkedReal || now.dev !== opened.dev || now.ino !== opened.ino) {", "if (false) {"],
  ["R4 readInside blocks on a FIFO (no O_NONBLOCK)", BR, " | (constants.O_NONBLOCK ?? 0));", ");"],
  ["R5 readInside reads the path again, not the open file", BR, "return { bytes: readFileSync(fd) };", "return { bytes: readFileSync(checkedReal) };"],
  ["R6 image read error swallowed", BR, "addErr(read.error ?? `image cannot be read: ${rawSrc}`);", ""],
];

const env = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST"))) as NodeJS.ProcessEnv;

function runVitest(cwd: string, filters: string[], timeout = 900_000) {
  const out = join(cwd, "mutant-report.json");
  rmSync(out, { force: true });
  const r = spawnSync(process.execPath, [join(desktop, "node_modules/vitest/vitest.mjs"), "run", "--reporter=json", `--outputFile=${out}`, "--maxWorkers=2", ...filters], { cwd, env: env(), encoding: "utf8", timeout });
  let json: any = null;
  try { json = JSON.parse(readFileSync(out, "utf8")); } catch { /* no report */ }
  const failed: string[] = json ? json.testResults.flatMap((f: any) => f.assertionResults.filter((a: any) => a.status === "failed").map((a: any) => a.title)) : [];
  return { timedOut: r.signal !== null, code: r.status, total: json?.numTotalTests ?? 0, failed, files: json?.testResults?.length ?? 0, tail: json ? "" : `${r.stdout}\n${r.stderr}`.slice(-1500) };
}

it("batch mutation check", () => {
  const tmp = mkdtempSync(join(tmpdir(), "mut-"));
  try {
    cpSync(root, tmp, { recursive: true, filter: (src) => ![".git", "node_modules", "out", "dist", ".bot", "release"].includes(basename(src)) });
    for (const dir of ["desktop", "Web", ""]) if (existsSync(join(root, dir, "node_modules"))) symlinkSync(join(root, dir, "node_modules"), join(tmp, dir, "node_modules"));
    const cwd = join(tmp, "desktop");
    rmSync(join(cwd, "test/unit/zz-mutation-batch.test.ts"), { force: true });
    const base = runVitest(cwd, T);
    console.log(`MUTANT baseline(copy): exit ${base.code}, ${base.files} files, ${base.total} tests, failed ${base.failed.length} ${base.failed.join(" | ")}${base.tail}`);
    if (base.code !== 0 || base.failed.length || base.files < T.length) throw new Error("baseline in the copy does not pass: mutation results void");
    const originals = new Map<string, string>();
    let survived = 0;
    for (const [name, file, find, replace] of M) {
      const target = join(cwd, file);
      if (!originals.has(file)) originals.set(file, readFileSync(target, "utf8"));
      const original = originals.get(file)!;
      const n = original.split(find).length - 1;
      if (n !== 1) { console.log(`MUTANT ${name}: PATCH FAILED (found ${n}x)`); continue; }
      writeFileSync(target, original.replace(find, () => replace));
      const r = runVitest(cwd, T, 180_000);
      writeFileSync(target, original);
      const verdict = r.timedOut ? "KILLED(timeout: the test hung)" : r.total === 0 ? "NOT EVALUATED" : r.failed.length ? "KILLED" : r.code === 0 ? "SURVIVED" : "KILLED(exit only)";
      if (verdict === "SURVIVED") survived += 1;
      console.log(`MUTANT ${name}: ${verdict} (${r.total} tests, failed ${r.failed.length}: ${r.failed.slice(0, 3).join(" | ")})${r.tail}`);
    }
    console.log(`MUTANT summary: ${M.length} mutants, ${survived} survived`);
    // Flake probe for settings-plugin-cycles (failed once in the review run; nothing it reads changed on this branch but the
    // botling.report description in plugins-list.json): 5 rounds on this tree.
    let passes = 0;
    for (let round = 0; round < 5; round++) { const f = runVitest(cwd, ["test/unit/settings-plugin-cycles.test.ts"]); if (f.code === 0 && !f.failed.length && f.total > 0) passes += 1; else console.log(`FLAKE settings-plugin-cycles round ${round}: failed ${f.failed.join(" | ")}${f.tail}`); }
    console.log(`FLAKE settings-plugin-cycles: ${passes}/5 rounds passed`);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}, 3_300_000);
