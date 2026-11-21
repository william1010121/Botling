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

/** Every variant name the known folders use, so each folder has its head (候選) and base (基準) variant. */
const RICH = { ...RESULTS, variants: Object.fromEntries(["legacy", "v2", "base", "base_aa", "r4", "r4_confirm", "new", "live", "pre", "main"].map((v) => [v, RESULTS.variants.main])) };

describe("make-board.mjs", () => {
  let repo = "";
  const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  const run = (...extra: string[]) => spawnSync(process.execPath, [SCRIPT, "--root", repo, "--only", "prompt/run1", ...extra], { encoding: "utf8" });
  const runDir = () => join(repo, "bench", "prompt", "data", "run1");
  const put = (d: string) => {
    const dir = join(repo, "bench", "prompt", "data", d);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "results.json"), JSON.stringify(RICH));
    writeFileSync(join(dir, "samples.jsonl"), `${samples(1, 50)}\n`);
  };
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
    expect(Object.keys(s).sort()).toEqual(["board", "category", "cost_usd", "description", "group", "headline", "name", "round", "schema", "scores", "status", "updated"]);
    expect(s.schema).toBe(1);
    expect(s.board).toBe("board.html");
    expect(s.cost_usd).toBe(1.2346); // rounded, no float noise
    expect(s.headline).toEqual({ label: "通過率", value: 50, unit: "%", target: null, better: "higher" });
    expect(new Date(s.updated).toISOString()).toBe(s.updated);
    const html = readFileSync(join(runDir(), "board.html"), "utf8");
    expect(html).not.toMatch(/<script|<link|<img|<iframe|href=|src=|url\(|@import/i);
  });

  it("board.html carries no CSS of its own: the shared bench classes only, no <style> block", () => {
    expect(run().status).toBe(0);
    const html = readFileSync(join(runDir(), "board.html"), "utf8");
    expect(html).not.toMatch(/<style/i);
    expect(html).not.toMatch(/prefers-color-scheme|--ground|--bubble|var\(--/);
    expect(html).toContain('<body class="bench-page">');
    for (const cls of ["bench-head", "bench-kpis", "bench-kpi", "bench-table", "bench-section", "bench-card"]) expect(html).toContain(`class="${cls}`);
    // the old page-local classes are gone
    expect(html).not.toMatch(/class="(chips?|hero|sub|n|dim|q|in)"/);
  });

  it("every known folder gets a category, a group and a round; folders that share a group are one bench", () => {
    const KNOWN: Record<string, [string, string, string]> = {
      haiku: ["Prompt／卡片", "卡片規則 base 對 r4", "haiku"],
      "opus-confirm": ["Prompt／卡片", "卡片規則 base 對 r4", "opus"],
      "heldout-eval": ["Prompt／卡片", "卡片規則 base 對 r4", "留出題"],
      run1: ["Prompt／基準", "基準線 live 對 main", "opus"],
      "m2m3-haiku": ["Prompt／v2 架構", "M2／M3 拆分", "haiku"],
      "m4-v2-train": ["Prompt／v2 架構", "v2 訓練題", "r1"],
      "m4-v2-train-r2": ["Prompt／v2 架構", "v2 訓練題", "r2"],
      "m4-v2-heldout": ["Prompt／v2 架構", "v2 留出題", "r1"],
      "m4-v2-heldout-r2": ["Prompt／v2 架構", "v2 留出題", "r2"],
      "m4-heldout-1": ["Prompt／v2 架構", "v2 留出題", "對照"],
      "m4-ctl-1": ["Prompt／v2 架構", "v2 跨模型對照", "haiku"],
      "models-sonnet-1": ["Prompt／v2 架構", "v2 跨模型對照", "sonnet"],
      "models-opus-1": ["Prompt／v2 架構", "v2 跨模型對照", "opus"],
    };
    for (const d of Object.keys(KNOWN)) put(d);
    // m4-iter-N folders become the one `m4-iter` card; long-reply has its own shape
    for (const n of [1, 2]) put(`m4-iter-${n}`);
    const lr = join(repo, "bench", "prompt", "data", "long-reply");
    mkdirSync(lr, { recursive: true });
    const stat = { n: 1, expect: "long", lines: { median: 30, range: [30, 30] }, chars: { median: 900 }, verdicts: ["ok"], samples: [{ run: 0, verdict: "ok", text: "t", measure: { lines: 30, chars: 900, sentences: 5 } }] };
    writeFileSync(join(lr, "results.json"), JSON.stringify({ generated: "x", limits: { short: { maxLines: 3, maxChars: 200 }, long: { minLines: 20, minChars: 600 }, statusMaxLines: 5 }, runs: { sonnet: { variants: { A: { transformer: stat } } } }, cost: { sonnet: 0.5 } }));
    const r = spawnSync(process.execPath, [SCRIPT, "--root", repo], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const score = (d: string) => JSON.parse(readFileSync(join(repo, "bench", "prompt", "data", d, "score.json"), "utf8"));
    for (const [d, [category, group, round]] of Object.entries(KNOWN)) {
      const s = score(d);
      expect([s.category, s.group, s.round], d).toEqual([category, group, round]);
    }
    expect(score("m4-iter")).toMatchObject({ category: "Prompt／v2 架構", group: "v2 訓練題", round: "iter 1–11" });
    expect(score("long-reply")).toMatchObject({ category: "Prompt／長度", group: "回覆長度", round: "sonnet" });
    // the variant that is measured is always 候選, the one it is compared with 基準, so rounds line up in the comparison table
    const labels = (d: string) => score(d).scores.map((x: { label: string; group: string }) => `${x.group}/${x.label}`);
    expect(labels("m4-v2-train")).toContain("候選/通過率");
    expect(labels("m4-v2-train")).toContain("基準/通過率");
    expect(labels("opus-confirm")).toContain("候選/通過率");
    // every round of one group writes the same headline label
    expect(new Set(["haiku", "opus-confirm", "heldout-eval"].map((d) => score(d).headline.label)).size).toBe(1);
  });

  it("a folder that is not in the catalogue still gets a board, uncategorized (no category, group or round)", () => {
    put("brand-new-run");
    put("constructor"); // a folder named like a prototype key must not resolve to a built-in
    put("__proto__");
    const r = spawnSync(process.execPath, [SCRIPT, "--root", repo, "--only", "prompt/brand-new-run,prompt/constructor,prompt/__proto__"], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    for (const d of ["brand-new-run", "constructor", "__proto__"]) {
      const s = JSON.parse(readFileSync(join(repo, "bench", "prompt", "data", d, "score.json"), "utf8"));
      expect(Object.keys(s).sort(), d).toEqual(["board", "cost_usd", "description", "headline", "name", "schema", "scores", "status", "updated"]);
      expect(existsSync(join(repo, "bench", "prompt", "data", d, "board.html"))).toBe(true);
    }
  });

  it("does not make a card for a void folder", () => {
    put("heldout-eval-void-no-tools-note");
    const r = spawnSync(process.execPath, [SCRIPT, "--root", repo, "--list"], { encoding: "utf8" });
    expect(r.stdout).not.toMatch(/void/);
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

  it("keeps the answers collapsible and under the size guard with the shared classes", () => {
    writeFileSync(join(runDir(), "samples.jsonl"), `${samples(72, 3000)}\n`);
    expect(run().status).toBe(0);
    const html = readFileSync(join(runDir(), "board.html"), "utf8");
    expect(html.match(/<details/g)?.length).toBeGreaterThanOrEqual(72);
    expect(Buffer.byteLength(html)).toBeLessThan(3.5 * 1024 * 1024);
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
