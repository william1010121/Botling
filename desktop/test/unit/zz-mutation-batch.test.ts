// TEMPORARY (L-010 batch mutation check for the bot/compact-ui-chat review; removed in the next commit, with zz-mutants.json).
// Copies the worktree, runs the Web side's related tests there once (they need `--root ../Web`), then for each mutant
// patches one src file in the copy and runs vitest on that mutant's related files there. A failing baseline voids the
// batch (L-017). No selected test reads out/, so nothing is rebuilt per mutant.
import { it } from "vitest";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const root = dirname(desktop);
const WEB: string[] = ["test/chat-css-split.test.ts", "test/question-group.test.ts", "test/chat.test.ts", "test/answer-with.test.ts", "test/composer-models.test.ts",
  "test/i18n.test.ts", "test/question-ignore.test.ts", "test/reactions.test.ts", "test/message-footer.test.ts", "test/drafts.test.ts", "test/composer-quote.test.ts", "test/file-mentions.test.ts"];
// [name, file (relative to desktop/), find, replace (strings, or arrays of pairs applied together), related test files]
type Mutant = [string, string, string | string[], string | string[], string[]];
const M = JSON.parse(readFileSync(join(desktop, "test/unit/zz-mutants.json"), "utf8")) as Mutant[];
const ALL = [...new Set(M.flatMap((m) => m[4]))];

const env = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST"))) as NodeJS.ProcessEnv;

function runVitest(cwd: string, filters: string[], extra: string[] = []) {
  const out = join(cwd, "mutant-report.json");
  rmSync(out, { force: true });
  const r = spawnSync(process.execPath, [join(desktop, "node_modules/vitest/vitest.mjs"), "run", ...extra, "--reporter=json", `--outputFile=${out}`, "--maxWorkers=2", ...filters], { cwd, env: env(), encoding: "utf8", timeout: 900_000 });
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
    const web = runVitest(join(tmp, "Web"), WEB, ["--root", join(tmp, "Web")]);
    console.log(`MUTANT web(copy): exit ${web.code}, ${web.files} files, ${web.total} tests, failed ${web.failed.length} ${web.failed.join(" | ")}${web.tail}`);
    const base = runVitest(cwd, ALL);
    console.log(`MUTANT baseline(copy): exit ${base.code}, ${base.files} files, ${base.total} tests, failed ${base.failed.length} ${base.failed.join(" | ")}${base.tail}`);
    if (web.code !== 0 || web.failed.length || web.files < WEB.length) throw new Error("Web tests in the copy do not pass");
    if (base.code !== 0 || base.failed.length || base.files < ALL.length) throw new Error("baseline in the copy does not pass: mutation results void");
    const originals = new Map<string, string>();
    let survived = 0;
    for (const [name, file, find, replace, filters] of M) {
      const target = join(cwd, file);
      if (!originals.has(file)) originals.set(file, readFileSync(target, "utf8"));
      const original = originals.get(file)!;
      const finds = ([] as string[]).concat(find), replaces = ([] as string[]).concat(replace);
      let text = original, ok = true;
      finds.forEach((f, i) => { const n = text.split(f).length - 1; if (n !== 1) ok = false; else text = text.replace(f, () => replaces[i]!); });
      if (!ok) { console.log(`MUTANT ${name}: PATCH FAILED`); continue; }
      writeFileSync(target, text);
      const r = runVitest(cwd, filters);
      writeFileSync(target, original);
      const verdict = r.total === 0 ? "NOT EVALUATED" : r.failed.length ? "KILLED" : r.code === 0 ? "SURVIVED" : "KILLED(exit only)";
      if (verdict === "SURVIVED") survived += 1;
      console.log(`MUTANT ${name}: ${verdict} (${r.total} tests, failed ${r.failed.length}: ${r.failed.slice(0, 3).join(" | ")})${r.tail}`);
    }
    console.log(`MUTANT summary: ${M.length} mutants, ${survived} survived`);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}, 3_300_000);
