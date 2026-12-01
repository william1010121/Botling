import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, runRules } from "./check.mjs";
import rule from "./rules/hex-colors.mjs";

test("new CSS and TSX colors fail, while token declarations, CSS selectors and URL fragments pass", () => {
  const css = "Web/src/chat/probe.css";
  const tsx = "desktop/src/renderer/probe.tsx";
  const files = [{ path: tsx, text: 'const icon = <path fill="var(--green)" />; // "#fff"' }];
  const stylesheets = [
    { path: css, text: "#abcdef { /* #123 */ color: var(--green); fill: url(#abcd); }" },
    { path: "Web/src/tokens.css", text: ":root { --green: #1e8a55; }" },
  ];
  const baseline = { rules: { [rule.id]: {} } };
  const regressions = () => compare([rule], runRules([rule], files, { stylesheets }), baseline).regressions;
  assert.deepEqual(regressions(), []);
  stylesheets[0] = { path: css, text: stylesheets[0].text + "\n.box { box-shadow: 0 0 #aBcD, 0 0 #0044ccaa }" };
  files[0] = { path: tsx, text: files[0].text + '\nconst dot = <circle fill="#fff" />;' };
  const [finding] = regressions();
  assert.equal(finding.now, 3);
  assert.deepEqual(finding.findings.map(({ file, line }) => [file, line]), [[tsx, 2], [css, 2], [css, 2]]);
});
