// Throw-away harness (CS-03 batch for R18, one remote-test connection): runs scripts/mutation/run.mjs on the R18
// mutants and prints its summary. Not part of the branch: removed in the next commit.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("R18 mutation batch", () => {
  const desktop = resolve(__dirname, "../..");
  const out = mkdtempSync(join(tmpdir(), "r18-mutation-"));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("VITEST") || key.startsWith("BOTLING_") || key === "NODE_OPTIONS" || key === "TEST") delete env[key];
  const run = spawnSync(process.execPath, ["scripts/mutation/run.mjs", "test/fixtures/satellite-content/mutants.json", "--out", out, "--timeout", "300"], { cwd: desktop, env, encoding: "utf8", timeout: 50 * 60_000 });
  let summary = "";
  try { summary = readFileSync(join(out, "summary.md"), "utf8"); } catch { summary = "(no summary.md)"; }
  let result = "";
  try { result = readFileSync(join(out, "result.json"), "utf8"); } catch { result = "(no result.json)"; }
  console.log(`===== MUTATION R18 (exit ${run.status}) =====\n${run.stdout}\n${run.stderr.slice(-4000)}\n${summary}\n===== RESULT JSON =====\n${result}\n===== END =====\nresults in ${out}`);
  expect(run.status).toBe(0);
}, 55 * 60_000);
