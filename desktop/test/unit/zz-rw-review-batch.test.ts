// @vitest-environment node
// Temporary (remove-workflow review, not for merge; re-run after the ssh drop of run 20261216-151408-40578-1108a8c1): chart-command (its flake fixed), then the single-connection mutation batch (CS-03).
// The 8 files already red on main d205f4e93 are left out (CS-04): agy-acp-scope, bot-collaborators-2, bot-collaborators-cards-questions,
// botlingd-start-order, lint-ratchet, main-v3-adapter, notes-board, sidebar-bot-menu.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST") && key !== "TEST" && key !== "NODE_ENV" && key !== "NODE_OPTIONS"));
const sh = (title: string, command: string, tail = 80): number => {
  const run = spawnSync("bash", ["-c", `${command} 2>&1`], { cwd: process.cwd(), env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  process.stdout.write(`\n===== ${title} (exit ${run.status}) =====\n${(run.stdout ?? "").split("\n").slice(-tail).join("\n")}\n`);
  return run.status ?? -1;
};

const RELATED = ["test/unit/chart-command.test.ts"];

it("RW: related tests, then the mutation batch", () => {
  const related = sh("RELATED", `npx vitest run ${RELATED.join(" ")}`, 400);
  const out = join(tmpdir(), `rw-mutation-${process.pid}`);
  sh("MUTATION", `node scripts/mutation/run.mjs test/unit/zz-rw-mutants.json --out ${out}`, 12);
  if (existsSync(join(out, "summary.md"))) process.stdout.write(`\n===== MUTATION SUMMARY =====\n${readFileSync(join(out, "summary.md"), "utf8")}\n`);
  expect(related).toBe(0);
}, 5_000_000);
