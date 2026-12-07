// Opt-in setup for the review's single remote-test connection.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const selected = "f01,f02,f03,f13,f14,f15,f17,f18,f19,f24";

function run(cwd: string, command: string, args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(VITEST|TINYPOOL)/.test(key)));
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with ${code ?? signal}`));
    });
  });
}

export async function setup() {
  const cwd = process.cwd();
  const core = join(cwd, "..", "core-v5");
  if (!existsSync(join(core, "node_modules", ".bin", "vitest"))) {
    await run(core, "npm", ["ci", "--no-audit", "--no-fund"]);
  }
  const results = mkdtempSync(join(tmpdir(), "note-mutations-"));
  try {
    await run(cwd, process.execPath, [
      "scripts/mutation/run.mjs", "scripts/mutation/note.mutants.json", "--only", selected,
      "--build-cmd", "npm --prefix desktop run build", "--test-cmd", "node desktop/scripts/mutation/note-check.mjs",
      "--out", results,
    ]);
  } catch (error) {
    for (const name of ["baseline-build.log", "baseline.log"]) {
      const file = join(results, "logs", name);
      if (existsSync(file)) console.log(readFileSync(file, "utf8"));
    }
    throw error;
  }
  const result = JSON.parse(readFileSync(join(results, "result.json"), "utf8"));
  if (result.counts.killedByTests !== selected.split(",").length) {
    throw new Error("Each selected Note mutant must be killed by a test assertion.");
  }
  console.log(readFileSync(join(results, "summary.md"), "utf8"));
  for (const id of selected.split(",")) {
    const log = readFileSync(join(results, "logs", `${id}.log`), "utf8");
    const failure = log.replace(/\x1b\[[0-9;]*m/g, "").split("\n").find((line) => line.trimStart().startsWith("FAIL "));
    if (!failure) throw new Error(`Note mutant ${id} had no failing test assertion.`);
    console.log(`${id}: ${failure.trim()}`);
  }
  await run(core, "npm", ["run", "check:loc"]);
}
