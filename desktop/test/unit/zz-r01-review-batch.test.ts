// @vitest-environment node
// Temporary (R01 review run, not for merge): the related tests of both sides on the merged tree, then the
// single-connection mutation batch (CS-03): the implementer's 38 plus the reviewer's r39-r47.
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
  "protocol-peer", "protocol-v1", "protocol-m2", "protocol-m3", "protocol-via", "plugin-row-schema", "server-intents",
  "main-v3-adapter", "plugin-grant-command", "server-session-frames", "switch-snapshot", "external-mcp", "skills-settings", "bad-chart",
  "chat-html-render", "grant-check", "plugin-commands-rescope", "core-split-characterization",
].map((name) => `test/unit/${name}.test.ts`);

it("R01 review: related tests, then the mutation batch", () => {
  const related = sh("RELATED", `npx vitest run ${RELATED.join(" ")}`, 60);
  const out = join(tmpdir(), `r01-review-mutation-${process.pid}`);
  const mutation = sh("MUTATION", `node scripts/mutation/run.mjs test/unit/zz-r01-mutants.json --out ${out}`, 12);
  if (existsSync(join(out, "summary.md"))) process.stdout.write(`\n===== MUTATION SUMMARY =====\n${readFileSync(join(out, "summary.md"), "utf8")}\n`);
  expect(related).toBe(0);
  expect(mutation).toBe(0);
}, 3_500_000);
