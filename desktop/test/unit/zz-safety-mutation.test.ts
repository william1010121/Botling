// Temporary (removed in the next commit): runs this card's CS-03 mutation batch in the same remote-test.sh connection.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "../helpers";

const HEAD = "src/core/agent/head.ts", CHECK = "src/core/agent/safety-check.ts", Q = "src/core/bot/questions.ts";
const mutants = [
  ["m1", HEAD, "this.config.bypassPermissions && !this.config.harmless) this.handlers", "!this.config.harmless) this.handlers", "setting off keeps the card"],
  ["m2", HEAD, "&& !this.config.harmless) this.handlers", ") this.handlers", "harmless mode unchanged"],
  ["m3", Q, "!item.fullPermission || !item.safetyCheck ||", "!item.safetyCheck ||", "only with full permission"],
  ["m4", Q, "|| item.tool !== \"Bash\") return null;", ") return null;", "Bash only"],
  ["m5", CHECK, "? \"dangerous\" : null;", "? \"dangerous\" : \"unread\";", "unknown wording keeps the card"],
  ["m6", CHECK, "/^This shell -c script runs rm", "/This shell -c script runs rm", "reasons are anchored"],
  ["m7", Q, "if (check === \"unread\") {", "if (check) {", "dangerous is never allowed"],
  ["m8", Q, "return \"card\";\n    head.answer", "head.answer(item.requestId, false, item.input);\n    head.answer", "repeat shows the card"],
  ["m9", Q, "tidying ? null : this.answerSafety", "this.answerSafety", "tidying unchanged"],
  ["m10", Q, "safe !== \"card\" && ", "", "a repeat is not covered by an always rule"],
  ["m11", Q, "...item, fullPermission: false }", "...item }", "the owner does not answer what the host left as a card"],
  ["m12", Q, "if (safety === \"answered\") return true;", "", "an answered worker ask never reaches the owner"],
  ["m13", CHECK, "if (entry?.run !== where.run)", "if (!entry)", "a new run starts over"],
].map(([id, file, find, replace, why]) => ({ id, file, find, replace, why }));

it("mutation batch: every mutant killed", () => {
  const out = tempDir("safety-mutation");
  const input = join(out, "mutants.json");
  writeFileSync(input, JSON.stringify({ tests: ["test/unit/safety-check.test.ts"], build: false, mutants }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
  const run = spawnSync("node", ["scripts/mutation/run.mjs", input, "--out", join(out, "result")], { encoding: "utf8", env, timeout: 600_000 });
  console.log(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }));
  console.log(run.stdout, run.stderr);
  console.log(readFileSync(join(out, "result", "summary.md"), "utf8"));
  console.log(readFileSync(join(out, "result", "result.json"), "utf8"));
  expect(run.status).toBe(0);
}, 660_000);
