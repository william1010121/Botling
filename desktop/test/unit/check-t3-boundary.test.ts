// Botling 4 Phase 1B-1: Effect-4 / t3-providers import boundary gate (scripts/check-t3-boundary.mjs).
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = resolve(__dirname, "../../..");
const script = resolve(repoRoot, "desktop/scripts/check-t3-boundary.mjs");
const ciFile = resolve(repoRoot, ".github/workflows/ci.yml");

let repo: string;
function put(rel: string, content: string) {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), content);
}
function run(...extra: string[]) {
  const r = spawnSync(process.execPath, [script, "--root", repo, ...extra], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "check-t3-boundary-"));
  execFileSync("git", ["-C", repo, "init", "-q"]);
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe("check-t3-boundary", () => {
  it("passes on clean sources, prose strings, comments, regexes, t3-bridge/, and main-v3 bridge helper import", () => {
    put(
      "desktop/src/core/clean.ts",
      [
        '// import * as E from "effect";',
        '/* require("@t3-agent-kit/provider-core") */',
        'const msg = "cannot import effect or @effect/platform or t3-providers.mjs or vendor/t3";',
        "const single = 'export * from \"@t3-agent-kit/provider-claude\"';",
        'const tpl = `import x from "effect"`;',
        "const re = /'/;",
        'export const from = "effect";',
        'import { join } from "node:path";',
        'export const p = join("a", "b");',
      ].join("\n") + "\n",
    );
    put(
      "desktop/src/core/agent/t3-bridge/loader.ts",
      [
        'import type * as T3 from "../../../../vendor/t3/t3-providers";',
        'import * as Effect from "effect";',
        'export const load = () => import("../t3/t3-providers.mjs");',
      ].join("\n") + "\n",
    );
    put(
      "desktop/src/main-v3/main.ts",
      'import { runClaudeHistoryCli } from "../core/agent/t3-bridge/claude-history";\nexport { runClaudeHistoryCli };\n',
    );
    put("Web/src/app.ts", 'export const note = "no effect imports here";\n');
    put("desktop/builtin-plugins/sample/src/index.ts", 'export const ok = true;\n');

    const r = run();
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("ok");
  });

  it("rejects static imports, side-effect imports, type imports, and re-exports across desktop/src, Web/src, and builtin-plugins", () => {
    put(
      "desktop/src/core/bad-static.ts",
      [
        'import * as E from "effect";',
        'import { Schema } from "effect/Schema";',
        'import "effect";',
        "import type {",
        "  Foo,",
        '} from "@effect/platform";',
        'export { makeClaudeAdapterV2 } from "@t3-agent-kit/provider-claude";',
        'export * from "../../vendor/t3/t3-providers";',
      ].join("\n") + "\n",
    );
    put("Web/src/bad-web.ts", 'import { Effect } from "effect";\nexport { Effect };\n');
    put("desktop/builtin-plugins/p1/src/bad-plugin.ts", 'export * as P from "@t3-agent-kit/provider-core";\n');

    const r = run();
    expect(r.code).toBe(1);
    expect(r.err).toContain("desktop/src/core/bad-static.ts:1:");
    expect(r.err).toContain("desktop/src/core/bad-static.ts:2:");
    expect(r.err).toContain("desktop/src/core/bad-static.ts:3:");
    expect(r.err).toContain("desktop/src/core/bad-static.ts:6:");
    expect(r.err).toContain("desktop/src/core/bad-static.ts:7:");
    expect(r.err).toContain("desktop/src/core/bad-static.ts:8:");
    expect(r.err).toContain("Web/src/bad-web.ts:1:");
    expect(r.err).toContain("desktop/builtin-plugins/p1/src/bad-plugin.ts:1:");
  });

  it("rejects dynamic import(...), require(...), require.resolve(...), template-literal specifiers, and template interpolations", () => {
    put(
      "desktop/src/core/bad-dynamic.ts",
      [
        'export const a = () => import("effect");',
        'export const b = () => import("../t3/t3-providers.mjs");',
        'export const c = (dir: string) => import(pathToFileURL(join(dir, "t3-providers.mjs")).href);',
        'export const d = () => import(`@effect/platform-node`);',
        'export const e = require("@t3-agent-kit/provider-codex");',
        'export const f = require("../../../vendor/t3/t3-providers.mjs");',
        'export const g = require.resolve("effect");',
        'export const h = `x ${require("effect")}`;',
      ].join("\n") + "\n",
    );

    const r = run();
    expect(r.code).toBe(1);
    for (let line = 1; line <= 8; line += 1) {
      expect(r.err, `line ${line}`).toContain(`desktop/src/core/bad-dynamic.ts:${line}:`);
    }
  });

  it("rejects direct t3-providers.mjs or effect imports in desktop/src/main-v3/main.ts", () => {
    put("desktop/src/main-v3/main.ts", 'export const load = () => import("../t3/t3-providers.mjs");\n');
    const r = run();
    expect(r.code).toBe(1);
    expect(r.err).toContain("desktop/src/main-v3/main.ts:1:");
  });

  it("passes on the real repository checkout", () => {
    const r = spawnSync(process.execPath, [script, "--root", repoRoot], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("check-t3-boundary:");
    expect(r.stdout).toContain("ok");
  });

  it("is wired into desktop/package.json and .github/workflows/ci.yml right after check:lines without continue-on-error", () => {
    const pkg = JSON.parse(readFileSync(resolve(repoRoot, "desktop/package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["check:t3-boundary"]).toBe("node scripts/check-t3-boundary.mjs");

    const all = readFileSync(ciFile, "utf8").split("\n");
    const start = all.findIndex((line) => /^  desktop:\s*$/.test(line));
    expect(start).toBeGreaterThanOrEqual(0);
    const next = all.findIndex((line, i) => i > start && /^  [A-Za-z0-9_-]+:\s*$/.test(line));
    const job = all.slice(start, next < 0 ? all.length : next);

    const linesAt = job.findIndex((line) => /^\s*(?:-\s*)?run:\s*npm run check:lines\s*$/.test(line));
    const boundaryAt = job.findIndex((line) => /^\s*(?:-\s*)?run:\s*npm run check:t3-boundary\s*$/.test(line));
    expect(linesAt).toBeGreaterThanOrEqual(0);
    expect(boundaryAt).toBeGreaterThan(linesAt);
    expect(boundaryAt - linesAt).toBeLessThanOrEqual(6);

    const isStepStart = (line: string) => /^ {6}- /.test(line);
    let from = boundaryAt;
    while (from > 0 && !isStepStart(job[from]!)) from -= 1;
    let to = boundaryAt + 1;
    while (to < job.length && !isStepStart(job[to]!)) to += 1;
    const step = job.slice(from, to).join("\n");
    expect(step).not.toMatch(/continue-on-error/);
  });
});
