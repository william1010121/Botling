// @vitest-environment node
// Temporary (R04 review run, not for merge): the single-connection CS-03 mutation batch (its baseline runs the same tests).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST") && key !== "TEST" && key !== "NODE_ENV" && key !== "NODE_OPTIONS"));

it("R04 review: the mutation batch", () => {
  const out = join(tmpdir(), `r04review-mutation-${process.pid}`);
  const run = spawnSync("bash", ["-c", `node scripts/mutation/run.mjs test/unit/zz-r04review-mutants.json --out ${out} 2>&1`], { cwd: process.cwd(), env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  process.stdout.write(`\n===== MUTATION (exit ${run.status}) =====\n${(run.stdout ?? "").split("\n").slice(-12).join("\n")}\n`);
  for (const name of ["summary.md", "survivors.json"]) {
    if (existsSync(join(out, name))) process.stdout.write(`\n===== ${name} =====\n${readFileSync(join(out, name), "utf8")}\n`);
  }
  const baseline = join(out, "logs", "baseline.log");
  if (run.status === 2 && existsSync(baseline)) process.stdout.write(`\n===== baseline.log (tail) =====\n${readFileSync(baseline, "utf8").split("\n").slice(-80).join("\n")}\n`);
  expect(run.status).toBe(0);
}, 3_500_000);
