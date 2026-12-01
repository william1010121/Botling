import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, runRules } from "./check.mjs";
import rule from "./rules/raw-rename.mjs";

test("an aliased or qualified filesystem rename grows the count outside the atomic writer", () => {
  const path = "desktop/src/server/save.ts";
  const baseline = { rules: { [rule.id]: {} } };
  const files = [
    { path, text: 'import { rename as move } from "node:fs/promises";\nimport * as storage from "node:fs";\nrecord.rename(label);' },
    { path: "desktop/src/core/durable/atomic.ts", text: "function replaceFile(a, b) { renameSync(a, b); }" },
    { path: "desktop/scripts/build.ts", text: "renameSync(a, b);" },
  ];
  const regressions = () => compare([rule], runRules([rule], files), baseline).regressions;
  assert.deepEqual(regressions(), []);
  files[0] = { ...files[0], text: files[0].text + '\nfunction writeFileAtomic() { move(a, b); storage.promises["rename"](a, b); }' };
  const [finding] = regressions();
  assert.equal(finding.now, 2);
  assert.deepEqual(finding.findings.map(({ file, line }) => [file, line]), [[path, 4], [path, 4]]);
});
