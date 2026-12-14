import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { compare, formatBaseline, loadRules, runRules, updateBaseline, type Baseline, type Rule, type SourceFile } from "../../scripts/lint/check.mjs";

// scripts/lint/check.mjs: mechanical checks with a ratchet baseline. The first test runs the real check on this
// checkout (a regression anywhere in the repo fails it); the rest use in-memory files.
const desktop = resolve(__dirname, "../..");
const noContext = {};

async function rule(id: string): Promise<Rule> {
  const found = (await loadRules()).find((r) => r.id === id);
  if (!found) throw new Error(`no rule ${id}`);
  return found;
}
const file = (path: string, text: string): SourceFile => ({ path, text });
const empty: Baseline = { version: 1, rules: {} };
// Built from pieces: this file is itself scanned by the checks, and must not contain what they count.
const AS_ANY = ["as", "any"].join(" ");
const WAIT = (resolve: string, ms: number) => ["new Promise((", resolve, ") => ", `setTimeout(${resolve}, ${ms}));`].join("");
const ONLY = ["it", "only"].join(".");

describe("lint ratchet", () => {
  it("passes on this checkout against the committed baseline", () => {
    const r = spawnSync(process.execPath, ["scripts/lint/check.mjs"], { cwd: desktop, encoding: "utf8" });
    expect(r.stdout + r.stderr).not.toMatch(/\S+:\d+ [a-z-]+ /); // no file:line findings printed
    expect(r.status).toBe(0);
  });

  it("reports a forbidden import with file, line and rule, and ignores an allowed one", async () => {
    const layer = await rule("layer-imports");
    const files = [
      file("desktop/src/core/bot/a.ts", 'import { x } from "../../renderer/store";\nimport { y } from "../durable/y";\n'),
      file("desktop/src/core/agent/b.ts", 'const m = await import("../bot/head");\n'),
      file("Web/src/c.ts", 'import type { T } from "../../desktop/src/contract/t";\n'),
      file("desktop/src/renderer/ok.ts", 'import { z } from "../core/z";\n'),
    ];
    const results = runRules([layer], files, noContext);
    const { regressions } = compare([layer], results, empty);
    expect(regressions.map((r) => [r.key.split("|")[0], r.findings[0]?.file, r.findings[0]?.line])).toEqual([
      ["core-up", "desktop/src/core/bot/a.ts", 1],
      ["agent-up", "desktop/src/core/agent/b.ts", 1],
      ["web-desktop", "Web/src/c.ts", 1],
    ]);
  });

  it("fails a count above the baseline, passes a lower one, and --update lowers but never raises", async () => {
    const any = await rule("any-ratchet");
    const withAny = (n: number) => [file("desktop/src/x.ts", Array.from({ length: n }, (_, i) => `const v${i} = a ${AS_ANY};`).join("\n"))];
    const baseline: Baseline = { version: 1, rules: { "any-ratchet": { "desktop/src|as-any": 3 } } };

    const above = runRules([any], withAny(4), noContext);
    expect(compare([any], above, baseline).regressions).toMatchObject([{ key: "desktop/src|as-any", was: 3, now: 4 }]);
    const raised = updateBaseline([any], above, baseline);
    expect(raised.refused).toMatchObject([{ key: "desktop/src|as-any", was: 3, now: 4 }]);
    expect(raised.baseline.rules["any-ratchet"]).toEqual({ "desktop/src|as-any": 3 });
    expect(updateBaseline([any], above, baseline, ["any-ratchet"]).baseline.rules["any-ratchet"]).toEqual({ "desktop/src|as-any": 4 });

    const below = runRules([any], withAny(2), noContext);
    const cmp = compare([any], below, baseline);
    expect(cmp.regressions).toEqual([]);
    expect(cmp.improved).toMatchObject([{ key: "desktop/src|as-any", was: 3, now: 2 }]);
    const lowered = updateBaseline([any], below, baseline);
    expect(lowered.refused).toEqual([]);
    expect(lowered.baseline.rules["any-ratchet"]).toEqual({ "desktop/src|as-any": 2 });
    expect(JSON.parse(formatBaseline(lowered.baseline))).toEqual(lowered.baseline);
  });

  it("a file over the line cap may not grow, and a focused test fails whatever the baseline says", async () => {
    const size = await rule("file-size");
    const big = (n: number) => [file("desktop/src/big.ts", `${"const a = 1;\n".repeat(n)}`)];
    // A file over the cap is ratcheted on lines and on UTF-8 bytes (13 bytes per line here).
    const baseline: Baseline = { version: 1, rules: { "file-size": { "lines|desktop/src/big.ts": 850, "bytes|desktop/src/big.ts": 850 * 13 } } };
    expect(compare([size], runRules([size], big(850), noContext), baseline).regressions).toEqual([]);
    expect(compare([size], runRules([size], big(851), noContext), baseline).regressions).toMatchObject([
      { key: "lines|desktop/src/big.ts", now: 851, was: 850 },
      { key: "bytes|desktop/src/big.ts", now: 851 * 13, was: 850 * 13 },
    ]);
    expect(compare([size], runRules([size], big(700), noContext), baseline).regressions).toEqual([]);

    const hygiene = await rule("test-hygiene");
    const results = runRules([hygiene], [file("desktop/test/unit/a.test.ts", `${ONLY}("x", () => {});\n`)], noContext);
    expect(compare([hygiene], results, empty).hard).toMatchObject([{ rule: "test-hygiene", file: "desktop/test/unit/a.test.ts", line: 1 }]);
  });

  it("test-hygiene counts a fixed wait only when it has no CS-08 note on the same or previous line", async () => {
    const hygiene = await rule("test-hygiene");
    const text = [
      `await ${WAIT("r", 50)}`,
      "// CS-08: fixed delay kept — proves nothing happens",
      `await ${WAIT("resolve", 50)}`,
      `await ${WAIT("r", 5)} // CS-08: fixed delay kept — window`,
    ].join("\n");
    const res = runRules([hygiene], [file("desktop/test/unit/w.test.ts", text)], noContext)["test-hygiene"];
    expect(res.counts).toEqual({ "fixed-wait": 1 });
    expect(res.violations[0].line).toBe(1);
  });
});
