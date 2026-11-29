// TEMPORARY (L-010 / CS-03 batch mutation check for the bot/report-free review; removed in the next commit).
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
  ["B1 resolveInside scheme guard removed", BR, 'if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith("//")) {', "if (false) {"],
  ["B2 containment check removed", BR, "if (real !== rootReal && !real.startsWith(rootReal + sep)) {", "if (false) {"],
  ["B3 containment without separator (sibling prefix)", BR, "!real.startsWith(rootReal + sep)", "!real.startsWith(rootReal)"],
  ["B4 no realpath (symlink followed unchecked)", BR, "real = realpathSync.native(candidate);", "real = candidate;"],
  ["B5 existence check removed", BR, "if (!existsSync(candidate)) {", "if (false) {"],
  ["B6 author <script> allowed", BR, "if (/<script\\b/i.test(body)) {", "if (false) {"],
  ["B7 http(s) and // URLs allowed", BR, "if (/^(https?:|\\/\\/|javascript:)/i.test(val)) {", "if (/^(javascript:)/i.test(val)) {"],
  ["B8 javascript: URLs allowed", BR, "if (/^(https?:|\\/\\/|javascript:)/i.test(val)) {", "if (/^(https?:|\\/\\/)/i.test(val)) {"],
  ["B9 file: src allowed", BR, '} else if (attr === "src" && /^file:/i.test(val)) {', "} else if (false) {"],
  ["B10 CSS url() external allowed", BR, "if (/^(https?:|\\/\\/|file:|javascript:)/i.test(val)) {\n      addErr(`external or unsafe CSS", "if (false) {\n      addErr(`external or unsafe CSS"],
  ["B11 diagram path error swallowed", BR, "addErr(checked.error ?? `diagram error: ${rel}`);", ""],
  ["B12 image path error swallowed", BR, "addErr(checked.error ?? `image not found: ${rawSrc}`);", ""],
  ["B13 image extension (MIME) guard removed", BR, "if (!mime) {\n      addErr(`unsupported image format", "if (false) {\n      addErr(`unsupported image format"],
  ["B14 non-image data: URI accepted", BR, "if (/^data:/i.test(rawSrc)) addErr(", "if (false) addErr("],
  ["B15 errors do not stop assembly", BR, "if (errors.length > 0) {\n    return {", "if (false) {\n    return {"],
  ["B16 --strict not enforced", BR, "const strictFailed = Boolean(opts.strict && warnings.length > 0);", "const strictFailed = false;"],
  ["B17 invalid diagram JSON swallowed", BR, "addErr(`diagram \"${rel}\" failed: ${err instanceof Error ? err.message : String(err)}`);", ""],
  ["C1 output extension check removed", BC, "if (!allowedExts.includes(ext)) {", "if (false) {"],
  ["C2 first symlink refusal removed", BC, "if (existing.isSymbolicLink()) {", "if (false) {"],
  ["C3 pre-rename symlink refusal removed", BC, "if (existsSync(finalDest) && lstatSync(finalDest).isSymbolicLink()) {", "if (false) {"],
  ["C4 non-file overwrite refusal removed", BC, "if (!existing.isFile()) {", "if (false) {"],
  ["C5 temp open without O_EXCL/O_NOFOLLOW", BC, "constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW", "constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC"],
  ["C6 any missing parent folder is created", BC, 'if (basename(parent) === "artifacts" && existsSync(grand) && statSync(grand).isDirectory()) {', "if (existsSync(grand)) {"],
  ["C7 a failed (strict) build still writes", BC, "if (!result.ok || !result.html) {", "if (!result.html) {"],
];

const env = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST"))) as NodeJS.ProcessEnv;

function runVitest(cwd: string, filters: string[]) {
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
      const r = runVitest(cwd, T);
      writeFileSync(target, original);
      const verdict = r.total === 0 ? "NOT EVALUATED" : r.failed.length ? "KILLED" : r.code === 0 ? "SURVIVED" : "KILLED(exit only)";
      if (verdict === "SURVIVED") survived += 1;
      console.log(`MUTANT ${name}: ${verdict} (${r.total} tests, failed ${r.failed.length}: ${r.failed.slice(0, 3).join(" | ")})${r.tail}`);
    }
    console.log(`MUTANT summary: ${M.length} mutants, ${survived} survived`);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}, 3_300_000);
