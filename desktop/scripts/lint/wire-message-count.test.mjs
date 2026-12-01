import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, runRules, updateBaseline } from "./check.mjs";
import rule from "./rules/wire-message-count.mjs";

const v1 = "desktop/src/protocol/messages.ts";
const wire = "desktop/src/protocol/messages-m3.ts";
const files = [
  { path: v1, text: "export const MESSAGES = { ping: Ping } as const;" },
  { path: wire, text: 'import { MESSAGES as base } from "./messages";\nconst rows = { rows: Rows };\nexport const WIRE_MESSAGES = { ...base, ...rows } as const;' },
];
const baseline = { rules: { [rule.id]: { "message-types": 2, "tag|ping": 1, "tag|rows": 1 } } };

test("growing a spread registry fails and requires an explicit baseline increase", () => {
  assert.deepEqual(compare([rule], runRules([rule], files), baseline), { regressions: [], improved: [], hard: [] });
  const seeded = files.map((file) => file.path === wire ? { ...file, text: file.text.replace("rows: Rows", 'rows: Rows, ["req.more"]: More') } : file);
  const results = runRules([rule], seeded);
  const [finding] = compare([rule], results, baseline).regressions;
  assert.equal(finding.now, 3);
  assert.deepEqual(finding.findings.at(-1), {
    key: "message-types", file: wire, line: 2, message: 'wire v1 message tag "req.more"',
  });
  assert.deepEqual(updateBaseline([rule], results, baseline).refused.map(({ key }) => key), ["message-types", "tag|req.more"]);
  assert.deepEqual(updateBaseline([rule], results, baseline, [rule.id]).refused, []);
});

test("adding a different wire tag fails even if a tag is removed in the same change", () => {
  const seeded = files.map((file) => file.path === v1 ? { ...file, text: file.text.replace("ping: Ping", "pong: Pong") } : file);
  const { regressions, improved } = compare([rule], runRules([rule], seeded), baseline);
  assert.deepEqual(regressions.map(({ key }) => key), ["tag|pong"]);
  assert.deepEqual(improved.map(({ key }) => key), ["tag|ping"]);
});

test("unresolved or dynamic registry keys fail instead of lowering the count", () => {
  const seeded = [files[0], { path: wire, text: "export const WIRE_MESSAGES = { ...unresolved, [dynamic]: Rows };" }];
  const { hard } = compare([rule], runRules([rule], seeded), baseline);
  assert.equal(hard.length, 2);
  assert.ok(hard.every(({ file }) => file === wire));
});
