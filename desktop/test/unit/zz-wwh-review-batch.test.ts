// @vitest-environment node
// Temporary (worker-wait-handback review, not for merge): the related tests, then the single-connection mutation batch (CS-03).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST") && key !== "TEST" && key !== "NODE_ENV" && key !== "NODE_OPTIONS"));
const sh = (title: string, command: string, tail = 80): number => {
  const run = spawnSync("bash", ["-c", `${command} 2>&1`], { cwd: process.cwd(), env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  process.stdout.write(`\n===== ${title} (exit ${run.status}) =====\n${(run.stdout ?? "").split("\n").slice(-tail).join("\n")}\n`);
  return run.status ?? -1;
};

const RELATED = [
  "agy-delegation-policy", "background-wait-cap", "claude-app-tools", "claude-workers", "codex", "core-bot-behavior", "delegation-prompt-snapshot", "file-link-rule", "monitor-policy", "orchestration-default-rules", "orchestration-plugin", "prompt-arch-m6", "prompt-arch-v2", "prompt-arch", "prompt-matrix", "prompts", "result-page-prompt", "script-wake-prompt", "shots", "task-cards-removed", "worker-notify-owner", "worker-provider-routing", "worktree-cwd",
].map((name) => `test/unit/${name}.test.ts`);

it("WWH: related tests, then the mutation batch", () => {
  const related = sh("RELATED", `npx vitest run ${RELATED.join(" ")}`, 60);
  const out = join(tmpdir(), `wwh-mutation-${process.pid}`);
  sh("MUTATION", `node scripts/mutation/run.mjs test/unit/zz-wwh-mutants.json --out ${out}`, 8);
  if (existsSync(join(out, "summary.md"))) process.stdout.write(`\n===== MUTATION SUMMARY =====\n${readFileSync(join(out, "summary.md"), "utf8")}\n`);
  expect(related).toBe(0);
}, 3_500_000);
