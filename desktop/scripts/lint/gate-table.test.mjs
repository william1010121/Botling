import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { compare, loadRules, runRules } from "./check.mjs";
import anyRatchet from "./rules/any-ratchet.mjs";
import fileSize, { MAX_LINES, MAX_LINE_LENGTH } from "./rules/file-size.mjs";
import gateTable from "./rules/gate-table.mjs";

test("gate table covers the checkout's loaded rules", async () => {
  const rules = await loadRules();
  const modules = readdirSync(new URL("./rules/", import.meta.url))
    .filter((name) => name.endsWith(".mjs")).map((name) => name.slice(0, -4));
  assert.deepEqual(rules.map(({ id }) => id).sort(), modules.sort(), "lint module filenames match the loaded rule IDs");
  assert.deepEqual(gateTable.run([]).hard, []);
});

test("gate table rejects an undocumented module and a stale or duplicate row", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "gate-table-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rulesDir = path.join(root, "desktop", "scripts", "lint", "rules");
  const docsDir = path.join(root, "docs");
  mkdirSync(rulesDir, { recursive: true });
  mkdirSync(docsDir);
  const addModule = (id) => writeFileSync(path.join(rulesDir, `${id}.mjs`), `export default { id: "${id}" };\n`);
  const row = (id) => `| \`${id}\` | Intent | Workaround | Counter | Retirement |`;
  const setRows = (...ids) => writeFileSync(path.join(docsDir, "code-standards.md"), [
    "### Mechanical gates",
    "",
    "| Rule | Proxy for | Workaround | Counter | Retirement |",
    "|---|---|---|---|---|",
    ...ids.map(row),
    "",
    "### Unrelated section",
    "",
    "| Rule | Details |",
    "|---|---|",
    "| `extra-rule` | This row is outside the table. |",
    "",
  ].join("\n"));
  const messages = () => {
    const results = runRules([gateTable], [], { root });
    return compare([gateTable], results, { rules: {} }).hard.map(({ message }) => message);
  };

  addModule("documented-rule");
  setRows("documented-rule");
  assert.deepEqual(messages(), []);

  addModule("extra-rule");
  assert.deepEqual(messages(), ["missing rule row: extra-rule"]);

  setRows("documented-rule", "extra-rule", "removed-rule", "extra-rule");
  assert.deepEqual(messages(), ["stale rule row: removed-rule", "duplicate rule row: extra-rule"]);

  setRows("documented-rule", "extra-rule");
  assert.deepEqual(messages(), []);
});

test("file size flags byte growth and long lines after joining source lines", () => {
  const path = "desktop/src/example.ts";
  const original = `${"a\n".repeat(MAX_LINES)}${"b".repeat(MAX_LINE_LENGTH)}\nc\n`;
  const changed = `${"a\n".repeat(MAX_LINES)}${"b".repeat(MAX_LINE_LENGTH)}中\n`;
  const run = (text) => runRules([fileSize], [{ path, text }], {});
  const before = run(original)["file-size"].counts;
  const after = run(changed);
  assert.equal(before[`bytes|${path}`], Buffer.byteLength(original, "utf8"));
  assert.equal(after["file-size"].counts[`lines|${path}`], before[`lines|${path}`] - 1);
  assert.equal(after["file-size"].counts[`bytes|${path}`], before[`bytes|${path}`] + 1);
  const { regressions } = compare([fileSize], after, { rules: { "file-size": before } });
  assert.deepEqual(regressions.map(({ key }) => key), [`bytes|${path}`, `long|${path}`, "long-area|desktop/src"]);
});

test("any ratchet flags checker suppressions even when the any count drops", () => {
  const run = (text) => runRules([anyRatchet], [{ path: "desktop/test/example.ts", text }], {});
  const before = run("value as any;\n")["any-ratchet"].counts;
  const after = run("// @ts-expect-error\nvalue;\n// @ts-ignore\nvalue;\n");
  const { regressions, improved } = compare([anyRatchet], after, { rules: { "any-ratchet": before } });
  assert.deepEqual(regressions.map(({ key }) => key), ["desktop/test|ts-expect-error", "desktop/test|ts-ignore"]);
  assert.deepEqual(improved.map(({ key }) => key), ["desktop/test|as-any"]);
});
