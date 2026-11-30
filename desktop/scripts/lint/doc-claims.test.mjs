// node --test scripts/lint/doc-claims.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { DOCS, PENDING, PENDING_PATHS, checkDoc, pathsOf, regionItems, summarize, tagsOf } from "./rules/doc-claims.mjs";
import rule from "./rules/doc-claims.mjs";
import { repoRoot } from "./lib.mjs";

const env = (extra = {}) => ({
  ruleIds: new Set(["layer-imports", "engine-name-ratchet"]),
  ruleText: (id) => (id === "layer-imports" ? 'check name "core-no-renderer"' : ""),
  tracked: ["desktop/src/core/agent/capabilities.ts", "desktop/test/unit/engine-capabilities.test.ts", "docs/x.md"],
  ...extra,
});
const wrap = (...items) => ["# Doc", "", "<!-- rules -->", ...items, "<!-- /rules -->", ""].join("\n");
const found = (text, e = env()) => checkDoc("docs/d.md", text, e);
const messages = (text, e) => found(text, e).map((f) => f.message).join("\n");

test("an untagged rule in a region fails; each tag kind passes", () => {
  const bad = found(wrap("- Never do X."));
  assert.equal(bad.length, 1);
  assert.match(bad[0].message, /rule has no tag/);
  assert.equal(bad[0].key, "untagged|docs/d.md");
  assert.deepEqual(found(wrap("- Never do X. [review]", "- Prefer Y. [aspiration]", "- Z. [check: layer-imports]")), []);
});

test("prose, headings and text outside a region need no tag", () => {
  assert.deepEqual(found("- an untagged list item outside a region\n\nplain text\n" + wrap("Some intro prose.", "- ok [review]")), []);
});

test("a multi-line item and a table row take their tag anywhere in the item", () => {
  const text = wrap("1. **Rule**", "   - nested detail", "   - more detail [review]", "2. Next [aspiration]", "", "| Rule | Tag |", "|---|---|", "| a | [review] |", "| b | [check: engine-name-ratchet] |");
  assert.deepEqual(found(text), []);
  assert.equal(found(wrap("| Rule | Tag |", "|---|---|", "| a | x |")).length, 1);
});

test("a [check: …] naming no rule or test file fails", () => {
  assert.match(messages(wrap("- A. [check: no-such-rule]")), /no lint rule or test file named no-such-rule/);
  assert.match(messages(wrap("- A. [check: gone.test.ts]")), /test file gone\.test\.ts is not on disk/);
  assert.match(messages("[check:]"), /names nothing/);
  assert.deepEqual(found(wrap("- A. [check: engine-capabilities.test.ts, layer-imports/core-no-renderer]")), []);
  assert.match(messages(wrap("- A. [check: layer-imports/renamed-key]")), /rule layer-imports has no check named renamed-key/);
});

test("an id of a card in flight is a pending finding, not a failure; merged, it passes", () => {
  assert.ok(Object.hasOwn(PENDING, "hub-members"));
  const f = found(wrap("- A. [check: hub-members]"));
  assert.equal(f.length, 1);
  assert.equal(f[0].pending, "L3");
  assert.deepEqual(found(wrap("- A. [check: hub-members]"), env({ ruleIds: new Set(["hub-members"]) })), []);
  assert.match(messages(wrap("- A. [check: migrations-gone]")), /no lint rule or test file named/);
});

test("a path a card in flight adds is pending until the file exists", () => {
  PENDING_PATHS["docs/later.md"] = "ZZ1";
  try {
    const f = found("See `docs/later.md`.\n");
    assert.deepEqual(f.map((x) => x.pending), ["ZZ1"]);
    assert.deepEqual(found("See `docs/later.md`.\n", env({ tracked: ["docs/later.md"] })), []);
  } finally {
    delete PENDING_PATHS["docs/later.md"];
  }
  assert.match(messages("See `docs/later.md`.\n"), /not a path in this repo/);
});

test("renaming a referenced file fails; a removed note and generated folders are skipped", () => {
  const text = "See `desktop/src/core/agent/capabilities.ts` and `core/agent/capabilities.ts` and `docs/x.md:12`.\n";
  assert.deepEqual(found(text), []);
  const renamed = env({ tracked: ["desktop/src/core/agent/caps.ts", "docs/x.md"] });
  assert.match(messages(text, renamed), /`desktop\/src\/core\/agent\/capabilities\.ts` is not a path/);
  assert.deepEqual(found("`relay/` was removed on 2026-11-27 and `out/` is build output.\n"), []);
  assert.match(messages("`relay/` is the relay.\n"), /not a path/);
  assert.match(messages("Folder `src/missing-dir/` here.\n"), /not a path/);
  assert.deepEqual(found("Folder `desktop/src/core/` here.\n"), []);
});

test("code spans, fences, placeholders and URLs are not read as tags or paths", () => {
  const text = wrap("- A [review]", "```text", "- [check: nope] not a rule", "```") + "\nWrite `[check: nope]` and `<name>/x.ts` and `a b.ts` and `https://x/y.ts` and `.ts`.\n";
  assert.deepEqual(found(text), []);
  assert.deepEqual(tagsOf("`[review]` and [aspiration]").map((t) => t.kind), ["aspiration"]);
  assert.deepEqual(pathsOf("`.ts` `.bot/note.md` `~/x.md` `a/b.ts#frag`").map((p) => p.path), ["a/b.ts"]);
});

test("unbalanced region markers fail; a marker inside a code span is not a marker", () => {
  assert.match(messages("<!-- rules -->\n- A [review]\n"), /never closed/);
  assert.match(messages("<!-- /rules -->\n"), /without an opening/);
  assert.match(messages("<!-- rules -->\n<!-- rules -->\n<!-- /rules -->\n"), /opened again/);
  assert.deepEqual(found("Use `<!-- rules -->` to open.\n- loose item\n"), []);
});

test("summary counts: rules with a mechanical check / all rules", () => {
  const text = wrap("- A [check: layer-imports]", "- B [check: hub-members]", "- C [review]", "- D [aspiration]", "- E untagged");
  assert.deepEqual(summarize(text, env()), { all: 5, check: 1, pendingCheck: 1, review: 1, aspiration: 1, untagged: 1 });
  assert.equal(regionItems(text).items.length, 5);
});

test("garbage input never throws", () => {
  for (const text of ["", "\0\0", "<!-- rules -->", "`", "[check:", "x".repeat(100_000)]) assert.ok(Array.isArray(found(text)));
});

test("this checkout: the rule passes, and breaking a referenced file or tag in a real doc is caught", () => {
  const res = rule.run([], {});
  assert.deepEqual(res.violations, [], res.violations.map((v) => `${v.file}:${v.line} ${v.message}`).join("\n"));
  const root = repoRoot();
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString("utf8").split("\0").filter(Boolean);
  const real = { ruleIds: new Set(["engine-name-ratchet", "layer-imports", "test-hygiene"]), ruleText: () => "", tracked };
  const doc = readFileSync(path.join(root, "docs/engine-contract.md"), "utf8");
  assert.deepEqual(checkDoc("docs/engine-contract.md", doc, real).filter((f) => !f.pending), []);
  assert.ok(checkDoc("docs/engine-contract.md", doc.replace("desktop/src/core/agent/capabilities.ts", "desktop/src/core/agent/renamed.ts"), real).length > 0);
  assert.ok(checkDoc("docs/engine-contract.md", doc.replace(" [review]", ""), real).some((f) => f.key.startsWith("untagged")));
  assert.deepEqual(DOCS.every((d) => tracked.includes(d)), true);
});
