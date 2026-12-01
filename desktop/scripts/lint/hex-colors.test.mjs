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

test("TSX text, labels, fragments and invalid hex lengths do not count as colors", () => {
  const path = "desktop/src/renderer/probe.tsx";
  const text = [
    'const label = "issue #123";',
    'const slug = "#add";',
    'const title = `issue #123 and #add`;',
    'const text = <p title="#add" id="#123">issue #123 {"#add"}</p>;',
    'const link = <a href="#add" data-id="#abc">link</a>;',
    'const use = <use href="#abcd" fill="url(#add)" />;',
    'const style = { content: "#add", backgroundColor: "#ab #abcde #abcdef0 #abcdefghi #aBcD-f #12xz" };',
  ].join("\n");
  assert.deepEqual(rule.run([{ path, text }], { stylesheets: [] }).violations, []);
});

test("TSX counts all four valid hex lengths in inline styles, themes and paint attributes", () => {
  const path = "desktop/src/renderer/probe.tsx";
  const text = [
    'const icon = <path fill="#add" stroke={dark ? "#AbCd" : "none"} />;',
    'const style = { boxShadow: "0 0 #ABC123", borderColor: `#aabbCC12` };',
    'const palette = { brightWhite: "#FFF", foreground: "#123" };',
  ].join("\n");
  assert.deepEqual(rule.run([{ path, text }], { stylesheets: [] }).violations.map(({ line, message }) => [line, message]), [
    [1, "use a color token for #add"],
    [1, "use a color token for #AbCd"],
    [2, "use a color token for #ABC123"],
    [2, "use a color token for #aabbCC12"],
    [3, "use a color token for #FFF"],
    [3, "use a color token for #123"],
  ]);
});

test("plain TypeScript is outside the hex color scan", () => {
  const files = [{ path: "desktop/src/renderer/probe.ts", text: 'export const style = { color: "#abc" };' }];
  assert.deepEqual(rule.run(files, { stylesheets: [] }).violations, []);
});
