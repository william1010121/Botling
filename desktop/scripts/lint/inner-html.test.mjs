import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, runRules } from "./check.mjs";
import rule from "./rules/inner-html.mjs";

test("a renderer write fails even after a Web write was removed", () => {
  const path = "desktop/src/renderer/view.tsx";
  const text = 'node.innerHTML === html;\nconst doc = "node.innerHTML = html";\nnode.replaceChildren(child);';
  const baseline = { rules: { [rule.id]: { "Web/src": 1 } } };
  const regressions = (input) => compare([rule], runRules([rule], [{ path, text: input }]), baseline).regressions;
  assert.deepEqual(regressions(text), []);
  const [finding] = regressions(text + '\nnode["innerHTML"] += html;');
  assert.equal(finding.key, "desktop/src/renderer");
  assert.equal(finding.findings[0].line, 4);
});
