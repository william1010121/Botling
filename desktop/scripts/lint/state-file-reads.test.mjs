import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, runRules } from "./check.mjs";
import rule from "./rules/state-file-reads.mjs";

test("a direct state read fails, while a shared reader and a parse of other data pass", () => {
  const path = "desktop/src/server/state.ts";
  const text = 'state.read();\nJSON.parse(payload);\n// JSON.parse(readFileSync(file));';
  const baseline = { rules: { [rule.id]: {} } };
  const regressions = (input) => compare([rule], runRules([rule], [{ path, text: input }]), baseline).regressions;
  assert.deepEqual(regressions(text), []);
  const [finding] = regressions(text + '\nJSON.parse(\n fs.readFileSync(file, "utf8"),\n);');
  assert.equal(finding.now, 1);
  assert.equal(finding.findings[0].line, 4);
});
