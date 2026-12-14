import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, runRules } from "./check.mjs";
import rule from "./rules/plugin-name-literals.mjs";

test("a literal for an uncatalogued plugin grows the count; comments, paths and the catalog are exempt", () => {
  const path = "desktop/src/core/plugins/router.ts";
  const baseline = { rules: { [rule.id]: { literals: 1 } } };
  const files = [
    { path, text: 'register("botling.note");\n// "botling.retired"\nconst path = "botling.note/skill";' },
    { path: "desktop/src/core/plugins/catalog.ts", text: 'register("botling.note");' },
    { path: "desktop/builtin-plugins/botling.note/src/main.ts", text: 'register("botling.note");' },
  ];
  const regressions = () => compare([rule], runRules([rule], files), baseline).regressions;
  assert.deepEqual(regressions(), []);
  files[0] = { ...files[0], text: files[0].text + "\nregister(`botling.another-plugin`);" };
  assert.deepEqual(regressions().map(({ was, now }) => [was, now]), [[1, 2]]);
  assert.equal(regressions()[0].findings[1].line, 4);
  files[0] = { path, text: String.raw`register("botling\x2eanother-plugin"); register("botling\x2enote");` };
  assert.equal(regressions()[0].now, 2);
});
