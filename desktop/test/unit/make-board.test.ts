import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// bench/tools/make-board.mjs: score.json + board.html per bench result folder, only inside gitignored data, under the host's size limit.

const SCRIPT = resolve(fileURLToPath(new URL("../../../bench/tools/make-board.mjs", import.meta.url)));
const AGG = { cases: 2, runs: 4, passPct: 50, cardRecallPct: 60, falseCardPct: 10, choicesPct: null, langMatchPct: 100, meanChars: 120 };
const RESULTS = { model: "haiku", effort: "low", runs: 2, ledger: { spent: 1.23456789 }, variants: { main: { aggregate: { ALL: AGG, A: AGG }, perCase: { c1: ["card", "card"] } } } };

describe("make-board.mjs", () => {
  let repo = "";
  const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  const run = (...extra: string[]) => spawnSync(process.execPath, [SCRIPT, "--root", repo, "--only", "prompt/run1", ...extra], { encoding: "utf8" });
  const runDir = () => join(repo, "bench", "prompt", "data", "run1");
  const samples = (n: number, chars: number) => Array.from({ length: n }, (_, i) => JSON.stringify({ ok: true, caseId: `c${i}`, run: 0, promptSha: "abcdef0123", text: "x".repeat(chars), features: { shape: "prose", chars } })).join("\n");

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "make-board-"));
    git("init", "-q");
    writeFileSync(join(repo, ".gitignore"), "bench/*/data/\n");
    mkdirSync(runDir(), { recursive: true });
    writeFileSync(join(runDir(), "results.json"), JSON.stringify(RESULTS));
    writeFileSync(join(runDir(), "samples.jsonl"), `${samples(1, 50)}\n`);
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("writes a contract score.json and a script-free board.html into the ignored data folder", () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    const s = JSON.parse(readFileSync(join(runDir(), "score.json"), "utf8"));
    expect(Object.keys(s).sort()).toEqual(["board", "cost_usd", "description", "headline", "name", "schema", "scores", "status", "updated"]);
    expect(s.schema).toBe(1);
    expect(s.board).toBe("board.html");
    expect(s.cost_usd).toBe(1.2346); // rounded, no float noise
    expect(s.headline).toEqual({ label: "pass rate, main", value: 50, unit: "%", target: null, better: "higher" });
    expect(new Date(s.updated).toISOString()).toBe(s.updated);
    const html = readFileSync(join(runDir(), "board.html"), "utf8");
    expect(html).not.toMatch(/<script|<link|<img|<iframe|href=|src=|url\(|@import/i);
  });

  it("refuses to write where git does not ignore the folder, and writes nothing", () => {
    writeFileSync(join(repo, ".gitignore"), "");
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/not ignored/);
    expect(existsSync(join(runDir(), "score.json"))).toBe(false);
    expect(existsSync(join(runDir(), "board.html"))).toBe(false);
  });

  it("refuses when only board.html would land outside the ignore rule", () => {
    writeFileSync(join(repo, ".gitignore"), "bench/*/data/*/score.json\n");
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/not ignored/);
    expect(existsSync(join(runDir(), "score.json"))).toBe(false);
  });

  it("refuses a board over 3.5 MB instead of writing one the host cannot load", () => {
    writeFileSync(join(runDir(), "samples.jsonl"), `${samples(1000, 3900)}\n`); // 1000 answers x 3.9 KB, each in its own details block
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/would be \d+ bytes/);
    expect(existsSync(join(runDir(), "board.html"))).toBe(false);
    expect(existsSync(join(runDir(), "score.json"))).toBe(false);
  });
});
