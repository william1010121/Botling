// Throw-away harness (CS-03 batch for the R07 review, one remote-test connection): runs scripts/mutation/run.mjs on the
// R07 mutants and prints its summary. Not part of the branch: removed in the next commit.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("R07 review mutation batch", () => {
  const desktop = resolve(__dirname, "../..");
  const out = mkdtempSync(join(tmpdir(), "r07-review-mutation-"));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("VITEST") || key.startsWith("BOTLING_") || key === "NODE_OPTIONS" || key === "TEST") delete env[key];
  const run = spawnSync(process.execPath, ["scripts/mutation/run.mjs", "test/fixtures/satellite-install/mutants.json", "--out", out, "--timeout", "300"], { cwd: desktop, env, encoding: "utf8", timeout: 50 * 60_000 });
  let summary = "";
  try { summary = readFileSync(join(out, "summary.md"), "utf8"); } catch { summary = "(no summary.md)"; }
  console.log(`===== MUTATION R07-REVIEW (exit ${run.status}) =====\n${run.stdout}\n${run.stderr.slice(-4000)}\n${summary}\nresults in ${out}`);
  expect(run.status).toBe(0);
}, 55 * 60_000);
