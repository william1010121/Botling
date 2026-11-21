#!/usr/bin/env node
// Bench board generator: rebuilds `score.json` + `board.html` next to each bench's raw results.
//
//   node bench/tools/make-board.mjs [--root <checkout>] [--only <id,id>] [--list]
//
// The Bench tab (card-bench plugin, 0.6.0+) scans `bench/**/score.json` (depth <= 5) and opens the `board.html` beside it. Contract:
//   score.json = { schema: 1, category?, group?, round?, name, description, updated (ISO), status: "done"|"running"|"failed",
//                  headline: { label, value, unit, target|null, better: "higher"|"lower" },
//                  scores: [ { label, value, unit, better, group? } ], cost_usd: number|null, board: "board.html" }
//     category = the section of the list ("Prompt／卡片"); group = one bench (folders with the same category + group become one row,
//     each folder is a round under it); round = the short label of this folder inside its group. All three come from CATALOG below.
//   board.html = one self-contained page, NO css of its own: the tab injects the shared theme (card-bench src/board-theme.css) and the page
//                uses only its classes (.bench-page, .bench-head, .bench-kpis, .bench-table, .bench-bar, .bench-chip, .ok/.bad/.warn ...).
//                No scripts, no network, no relative paths; under 4 MB (the generator refuses above 3.5 MB). Shown standalone (outside the
//                Bench tab) it is unstyled; that is expected.
// The raw results (and so the generated files) hold private chat excerpts: they live in `bench/<name>/data/` (gitignored). Nothing
// is written anywhere git does not ignore (`assertPrivate` of bench/prompt/private.mjs, checked for both files before anything is written).
//
// A new bench = one adapter: a function `(root) => Board[]` pushed into the list `adapters()` returns, where
//   Board = { dir (absolute, inside bench/<name>/data/), score (the score.json object without `updated`/`board`), body (HTML string), mtimes (files read) }.
// `promptRun()` covers every `bench/prompt` run folder (results.json + samples.jsonl); `longReply()` and `iterSeries()` are the
// two special shapes. A run folder that is not in PROMPT_RUNS is picked up too (see `extraRuns`) and stays uncategorized until it
// gets a row in CATALOG.

import { existsSync, readFileSync, statSync, writeFileSync, readdirSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { assertPrivate } from "../prompt/private.mjs";

// ---------- small helpers ----------

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const readJsonl = (p) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const iso = (ms) => new Date(ms).toISOString();
const num = (v, d = 1) => (v == null || Number.isNaN(v) ? "–" : Number.isInteger(v) ? String(v) : v.toFixed(d));
const money = (v) => (v == null ? "–" : `$${v.toFixed(2)}`);
const usd = (v) => Math.round(v * 10000) / 10000;
/** The host loads at most 4 MB per file (card-bench); stay well under it so a growing result never makes a board unreadable. */
const MAX_BOARD_BYTES = 3.5 * 1024 * 1024;
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s);
const newest = (files) => Math.max(0, ...files.filter(existsSync).map((f) => statSync(f).mtimeMs));

// ---------- the bench catalogue: folder (under bench/prompt/data/) -> category / group / round ----------
// One table, the only place that decides how the Bench tab sorts a folder. `category` is a list section, `group` one bench (the tab merges
// the folders that share category + group into one row, one entry per round), `round` the short label of that folder in its group.
// A folder that is not here gets none of the three and the tab files it under 「未分類」 as its own row.

const CAT_CARD = "Prompt／卡片";
const CAT_BASE = "Prompt／基準";
const CAT_V2 = "Prompt／v2 架構";
const CAT_LEN = "Prompt／長度";
const CATALOG = {
  // card rules: base vs r4, measured on haiku, confirmed on opus, then on held-out cases
  haiku: { category: CAT_CARD, group: "卡片規則 base 對 r4", round: "haiku" },
  "opus-confirm": { category: CAT_CARD, group: "卡片規則 base 對 r4", round: "opus" },
  "heldout-eval": { category: CAT_CARD, group: "卡片規則 base 對 r4", round: "留出題" },
  // the baseline of the live prompt against main
  run1: { category: CAT_BASE, group: "基準線 live 對 main", round: "opus" },
  // v2 prompt: the M2/M3 split
  "m2m3-haiku": { category: CAT_V2, group: "M2／M3 拆分", round: "haiku" },
  // v2 prompt: training cases (64, haiku), the text edited round by round; m4-ctl-1 is the control run (no harness note) on the same cases
  "m4-iter": { category: CAT_V2, group: "v2 訓練題", round: "iter 1–11" },
  "m4-v2-train": { category: CAT_V2, group: "v2 訓練題", round: "r1" },
  "m4-v2-train-r2": { category: CAT_V2, group: "v2 訓練題", round: "r2" },
  "m4-ctl-1": { category: CAT_V2, group: "v2 訓練題", round: "對照" },
  // v2 prompt: held-out cases (60, haiku)
  "m4-v2-heldout": { category: CAT_V2, group: "v2 留出題", round: "r1" },
  "m4-v2-heldout-r2": { category: CAT_V2, group: "v2 留出題", round: "r2" },
  // v2 prompt: the control comparison (legacy vs v2, no harness note) on the SAME held-out cases (opus ran 41 of the 60) on three models
  "m4-heldout-1": { category: CAT_V2, group: "v2 跨模型對照", round: "haiku" },
  "models-sonnet-1": { category: CAT_V2, group: "v2 跨模型對照", round: "sonnet" },
  "models-opus-1": { category: CAT_V2, group: "v2 跨模型對照", round: "opus" },
  // how long the head's reply is
  "long-reply": { category: CAT_LEN, group: "回覆長度", round: "sonnet" },
};
/** category/group/round of a folder, or {} (uncategorized) when it is not in CATALOG. */
const classify = (folder) => (Object.hasOwn(CATALOG, folder) ? CATALOG[folder] : {});

// ---------- page shell: only the classes of the shared Bench theme, no CSS here ----------
// The tab injects the theme before the page and sets data-cb-theme on <html>. The inline `style` attributes below are the only styling this
// file adds, for what the shared classes cannot say: `width:N%` of a bar (the theme's own contract), `cursor:pointer` on a <summary>,
// `white-space:pre-wrap` on a <pre> / quote (answers are long and must wrap), and the gap above a collapsible block.

function page(title, inner) {
  return `<!doctype html>\n<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>\n<body class="bench-page">\n${inner}\n</body></html>\n`;
}

const head = (title, sub, meta) => `<header class="bench-head"><h1>${esc(title)}</h1>${sub ? `<p class="bench-sub">${esc(sub)}</p>` : ""}<div class="bench-meta"><span class="bench-chip ok">done</span>${meta.filter(Boolean).map((m) => `<span>${esc(m)}</span>`).join("")}</div></header>`;
const kpi = (label, value, unit, note, cls = "") => `<div class="bench-kpi${cls ? ` ${cls}` : ""}"><span class="bench-kpi-label">${esc(label)}</span><span class="bench-kpi-value">${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ""}</span>${note ? `<span class="bench-kpi-note">${esc(note)}</span>` : ""}</div>`;
const kpis = (list) => `<section class="bench-kpis">${list.join("")}</section>`;
const section = (title, inner) => `<section class="bench-section"><h2>${esc(title)}</h2>${inner}</section>`;
const card = (inner) => `<div class="bench-card">${inner}</div>`;
const note = (text) => `<p class="bench-note">${esc(text)}</p>`;
/** A table; `numCols` are right-aligned numbers; `compact` is the dense variant for long tables. Cells are HTML (escape before). */
const table = (headRow, rows, numCols = [], compact = false) =>
  `<div class="bench-card flush"><table class="bench-table${compact ? " compact" : ""}"><thead><tr>${headRow.map((h, i) => `<th${numCols.includes(i) ? ' class="num"' : ""}>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td${numCols.includes(i) ? ' class="num"' : ""}>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
const muted = (s) => `<span class="muted">${esc(s)}</span>`;
const dash = '<span class="muted">–</span>';
const code = (s) => `<code>${esc(s)}</code>`;
const bar = (v, cls = "") => `<span class="bench-bar${cls ? ` ${cls}` : ""}"><i style="width:${Math.max(1, Math.min(100, v))}%"></i></span>`;
/** A percentage cell: the number and a bar under it (the bar is shared-theme markup). */
const pct = (v) => (v == null ? dash : `${esc(num(v))}%${bar(v)}`);
/** A collapsible block. A top-level one is a .bench-card; a nested one is plain. `<details>` has no theme class, so the cursor and the gap are inline. */
const details = (summary, inner, nested = false) => `<details${nested ? ' style="margin-top:8px"' : ' class="bench-card" style="margin-top:8px"'}><summary style="cursor:pointer">${summary}</summary><div style="margin-top:8px">${inner}</div></details>`;
const pre = (text, max) => `<pre style="white-space:pre-wrap">${esc(clip(text, max))}</pre>`;
const quote = (text) => `<p class="bench-note" style="white-space:pre-wrap">${esc(clip(text, 600))}</p>`;

// ---------- prompt bench runs (bench/prompt/data/<run>/results.json + samples.jsonl) ----------

/** Runs worth a card. `head` is the variant the headline shows (the candidate being measured), `base` the variant it is compared with. */
const PROMPT_RUNS = [
  { dir: "run1", name: "Baseline: live vs main prompt (opus)", head: "main", base: "live", note: "live2 is a second sample of the live prompt (A/A noise floor)" },
  { dir: "haiku", name: "Haiku: base vs r4 card rules", head: "r4_confirm", base: "base_aa", note: "base_aa is the baseline replicate" },
  { dir: "heldout-eval", name: "Held-out cases: base vs new (haiku)", head: "new", base: "base", note: "cases the prompt was not tuned on" },
  { dir: "opus-confirm", name: "Opus confirm: base vs r4", head: "r4", base: "base", note: "confirmation run of the r4 card rules on opus" },
  { dir: "m2m3-haiku", name: "M2/M3 prompt split (haiku)", head: "main", base: "pre", note: "pre_aa is a replicate of pre" },
  { dir: "models-opus-1", name: "Legacy vs v2 prompt: opus", head: "v2", base: "legacy", note: "opus run of the legacy/v2 comparison" },
  { dir: "models-sonnet-1", name: "Legacy vs v2 prompt: sonnet", head: "v2", base: "legacy", note: "no harness note (control)" },
  { dir: "m4-ctl-1", name: "Legacy vs v2 prompt: haiku, control", head: "v2", base: "legacy", note: "no harness note (control), training cases" },
  { dir: "m4-heldout-1", name: "Legacy vs v2 prompt: haiku, held-out, control", head: "v2", base: "legacy", note: "no harness note (control), held-out cases" },
  { dir: "m4-v2-train", name: "v2 prompt on training cases (haiku)", head: "v2", base: "legacy", note: "with tools note" },
  { dir: "m4-v2-train-r2", name: "v2 prompt on training cases, round 2 (haiku)", head: "v2", base: "legacy", note: "with tools note" },
  { dir: "m4-v2-heldout", name: "v2 prompt on held-out cases (haiku)", head: "v2", base: "legacy", note: "with tools note" },
  { dir: "m4-v2-heldout-r2", name: "v2 prompt on held-out cases, round 2 (haiku)", head: "v2", base: "legacy", note: "with tools note" },
];

/** [results key, label, better]. The labels are the same in every run so the tab's comparison table lines them up. */
const METRICS = [
  ["passPct", "通過率", "higher"],
  ["cardRecallPct", "卡片召回", "higher"],
  ["falseCardPct", "誤出卡片", "lower"],
  ["choicesPct", "選項題", "higher"],
  ["langMatchPct", "語言一致", "higher"],
];
const HEAD_LABEL = "通過率";
const ROLE_HEAD = "候選";
const ROLE_BASE = "基準";

function loadCases(promptData) {
  const m = new Map();
  for (const f of [join(promptData, "cases.json"), join(promptData, "heldout", "cases.json")]) {
    if (!existsSync(f)) continue;
    for (const c of readJson(f).cases ?? []) m.set(c.id, c);
  }
  return m;
}

function promptRun(root, cfg) {
  const promptData = join(root, "bench", "prompt", "data");
  const dir = join(promptData, cfg.dir);
  const resultsFile = join(dir, "results.json");
  if (!existsSync(resultsFile)) return null;
  const r = readJson(resultsFile);
  const names = Object.keys(r.variants ?? {});
  if (!names.length) return null;
  const samplesFile = join(dir, "samples.jsonl");
  const cases = loadCases(promptData);
  const model = r.model ?? "opus";
  const setting = r.control ? "no harness note (control)" : r.toolsNote ? "tools note" : "";
  const headVariant = names.includes(cfg.head) ? cfg.head : names[names.length - 1];
  const all = (v) => r.variants[v].aggregate.ALL;
  const role = (v) => (v === headVariant ? ROLE_HEAD : v === cfg.base ? ROLE_BASE : v);

  // the head variant is always "候選" and the base "基準", so rounds with different variant names still compare row by row
  const scores = [];
  for (const v of names) for (const [key, label, better] of METRICS) if (all(v)[key] != null) scores.push({ label, value: all(v)[key], unit: "%", better, group: role(v) });

  const headAgg = all(headVariant);
  const tiles = kpis([
    kpi(`${HEAD_LABEL}（${headVariant}）`, num(headAgg.passPct), "%", `${num(headAgg.cases)} 題 · ${num(headAgg.runs)} 次執行`),
    kpi("卡片召回", num(headAgg.cardRecallPct), headAgg.cardRecallPct == null ? "" : "%", "越高越好"),
    kpi("誤出卡片", num(headAgg.falseCardPct), headAgg.falseCardPct == null ? "" : "%", "越低越好"),
    kpi("語言一致", num(headAgg.langMatchPct), headAgg.langMatchPct == null ? "" : "%", "越高越好"),
    kpi("花費", money(r.ledger?.spent), "", r.ledger?.stopped ? "預算用完就停" : ""),
  ]);

  // summary table: variants x metrics
  const summary = table(
    ["variant", "題數", "執行", ...METRICS.map((m) => m[1]), "平均字數"],
    names.map((v) => [`<b>${esc(v)}</b>${v === headVariant ? ` ${muted("（候選）")}` : v === cfg.base ? ` ${muted("（基準）")}` : ""}`, esc(num(all(v).cases)), esc(num(all(v).runs)), ...METRICS.map(([k, , b]) => (b === "lower" ? (all(v)[k] == null ? dash : `${esc(num(all(v)[k]))}%`) : pct(all(v)[k]))), esc(num(all(v).meanChars))]),
    [1, 2, 8],
  );

  // per class: pass% of each variant
  const classes = Object.keys(all(names[0]) ? r.variants[names[0]].aggregate : {}).filter((k) => k !== "ALL");
  const perClass = table(
    ["題型", ...names.map((v) => `${v} 通過率（執行）`)],
    classes.map((c) => [esc(c), ...names.map((v) => { const a = r.variants[v].aggregate[c]; return a ? `${pct(a.passPct)}${muted(`${a.runs} 次`)}` : dash; })]),
  );

  // per case: majority shapes
  const caseIds = [...new Set(names.flatMap((v) => Object.keys(r.variants[v].perCase ?? {})))];
  const shapeCell = (arr) => {
    if (!arr?.length) return dash;
    const count = new Map();
    for (const s of arr) count.set(s, (count.get(s) ?? 0) + 1);
    return [...count].map(([s, n]) => `${esc(s)}${n > 1 ? `×${n}` : ""}`).join(" ");
  };
  const perCase = table(
    ["題目", "預期", ...names],
    caseIds.map((id) => { const c = cases.get(id); return [code(id), esc(c ? `${c.class ?? ""}: ${c.expect?.shape ?? ""}` : ""), ...names.map((v) => shapeCell(r.variants[v].perCase?.[id]))]; }),
    [],
    true,
  );

  // answers, grouped by case
  const samples = readJsonl(samplesFile).filter((s) => s.ok && typeof s.text === "string");
  const byCase = new Map();
  for (const s of samples) { if (!byCase.has(s.caseId)) byCase.set(s.caseId, []); byCase.get(s.caseId).push(s); }
  const answers = [...byCase].map(([id, list]) => {
    const c = cases.get(id);
    const q = c?.message?.text ? quote(c.message.text) : "";
    const shas = [...new Set(list.map((s) => s.promptSha))];
    const items = list.map((s) => details(`<span>${esc(s.features?.shape ?? "")}</span> ${muted(`prompt ${String(s.promptSha ?? "").slice(0, 7)} · run ${s.run} · ${s.features?.chars ?? s.text.length} 字${s.features?.toolAttempt ? " · 試用工具" : ""}`)}`, pre(s.text, 4000), true)).join("");
    return details(`${code(id)} ${muted(`${c ? `${c.bot ?? ""} · ${c.class ?? ""} → ${c.expect?.shape ?? ""} · ` : ""}${list.length} 個回答 · ${shas.length} 份 prompt`)}`, `${q}${items}`);
  }).join("");

  const sub = `${cfg.note}。變體 prompt 文字相同時共用回答，每個回答標出 prompt 雜湊。`;
  const body = [
    head(cfg.name, sub, [model, r.effort && `effort ${r.effort}`, r.runs && `${r.runs} 次/題`, setting, `花費 ${money(r.ledger?.spent)}`]),
    tiles,
    section("變體", summary),
    section("各題型通過率", perClass),
    section("每題多數結果的形狀", perCase),
    section(`每個回答（${samples.length}）`, answers || note("沒有 samples 檔")),
  ].join("\n");

  return {
    dir,
    score: {
      ...classify(cfg.dir),
      name: cfg.name,
      description: `${model}${r.effort ? ` ${r.effort}` : ""}, ${names.join(" vs ")}${setting ? `, ${setting}` : ""}. ${cfg.note}（${HEAD_LABEL}看 ${headVariant}）`,
      status: "done",
      headline: { label: HEAD_LABEL, value: headAgg.passPct, unit: "%", target: null, better: "higher" },
      scores,
      cost_usd: r.ledger?.spent == null ? null : usd(r.ledger.spent),
    },
    body,
    mtimes: [resultsFile, samplesFile],
  };
}

/** m4-iter-1 … m4-iter-11: one result per iteration of the v2 text, shown as one card. */
function iterSeries(root) {
  const promptData = join(root, "bench", "prompt", "data");
  const dirs = readdirSync(promptData).filter((d) => /^m4-iter-\d+$/.test(d) && existsSync(join(promptData, d, "results.json"))).sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)));
  if (!dirs.length) return [];
  const rows = dirs.map((d) => { const r = readJson(join(promptData, d, "results.json")); return { d, n: d.slice(8), v: r.variants.v2 ?? Object.values(r.variants)[0], legacy: r.variants.legacy, spent: r.ledger?.spent ?? 0, model: r.model ?? "opus", runs: r.runs }; });
  const last = rows[rows.length - 1];
  const lastAll = last.v.aggregate.ALL;
  const legacyRow = rows.find((x) => x.legacy);
  const legacy = legacyRow?.legacy?.aggregate.ALL;
  const spent = usd(rows.reduce((s, x) => s + x.spent, 0));
  // the last iteration is the candidate (same labels and groups as the other v2 rounds); the pass rate of every iteration follows
  const scores = [
    ...METRICS.map(([key, label, better]) => (lastAll[key] == null ? null : { label, value: lastAll[key], unit: "%", better, group: ROLE_HEAD })).filter(Boolean),
    ...(legacy ? METRICS.map(([key, label, better]) => (legacy[key] == null ? null : { label, value: legacy[key], unit: "%", better, group: ROLE_BASE })).filter(Boolean) : []),
    ...rows.map((x) => ({ label: HEAD_LABEL, value: x.v.aggregate.ALL.passPct, unit: "%", better: "higher", group: `iter ${x.n}` })),
  ];
  const tiles = kpis([
    kpi(`${HEAD_LABEL}（iter ${last.n}）`, num(lastAll.passPct), "%", `${num(lastAll.cases)} 題 · ${last.runs ?? "?"} 次/題`),
    kpi("第一輪", num(rows[0].v.aggregate.ALL.passPct), "%", `iter ${rows[0].n}`),
    kpi("基準 legacy", legacy ? num(legacy.passPct) : "–", legacy ? "%" : "", legacy ? `iter ${legacyRow.n} 量到` : ""),
    kpi("花費", money(spent), "", `${rows.length} 輪`),
  ]);
  const iterTable = table(["輪", "執行", ...METRICS.map((m) => m[1]), "平均字數", "花費"], rows.map((x) => { const a = x.v.aggregate.ALL; return [`<b>${esc(x.n)}</b>`, esc(num(a.runs)), ...METRICS.map(([k, , b]) => (b === "lower" ? (a[k] == null ? dash : `${esc(num(a[k]))}%`) : pct(a[k]))), esc(num(a.meanChars)), esc(money(x.spent))]; }), [1, 7, 8]);
  const body = [
    head("v2 prompt 訓練題：逐輪修改", `${rows.length} 輪改 v2 prompt 文字，每輪在 ${last.model} 加工具說明下量（${lastAll.cases} 題訓練題 × ${last.runs ?? "?"} 次，每輪預算較小）`, [last.model, `花費 ${money(spent)}`]),
    tiles,
    section("每一輪", iterTable),
  ].join("\n");
  return [{
    dir: join(promptData, "m4-iter"),
    score: {
      ...classify("m4-iter"),
      name: "M4 v2 prompt iterations",
      description: `${last.model}, ${rows.length} rounds of the v2 prompt text (iteration ${rows[0].n}–${last.n}), pass rate per round`,
      status: "done",
      headline: { label: HEAD_LABEL, value: lastAll.passPct, unit: "%", target: null, better: "higher" },
      scores,
      cost_usd: spent,
    },
    body,
    mtimes: dirs.map((d) => join(promptData, d, "results.json")),
  }];
}

// ---------- long-reply bench (bench/prompt/data/long-reply/results.json) ----------

const LONG_LABELS = { A: "A · current", B: "B · no 3-sentence cap", C: "C · + explain concepts", D: "D · CEO framing replaced" };

function longReply(root) {
  const promptData = join(root, "bench", "prompt", "data");
  const dir = join(promptData, "long-reply");
  const file = join(dir, "results.json");
  if (!existsSync(file)) return [];
  const r = readJson(file);
  const run = r.runs?.sonnet;
  if (!run) return [];
  const cases = new Map((existsSync(join(dir, "cases.json")) ? readJson(join(dir, "cases.json")).cases : []).map((c) => [c.id, c]));
  const variants = Object.keys(run.variants);
  const caseIds = [...new Set(variants.flatMap((v) => Object.keys(run.variants[v])))];
  const stat = (v, id) => run.variants[v][id];
  const okRate = (v) => { const all = Object.values(run.variants[v]).flatMap((c) => c.verdicts); return (100 * all.filter((x) => x === "ok").length) / all.length; };
  const lim = r.limits;
  const target = lim.long.minLines;
  const headV = variants[variants.length - 1];
  const runsPerCase = run.variants[variants[0]][caseIds[0]]?.n ?? 3;
  const stuck = variants.every((v) => stat(v, "transformer") && stat(v, "transformer").verdicts.every((x) => x !== "ok"));
  const headMedian = stat(headV, "transformer")?.lines.median ?? 0;
  const headline = { label: `transformer answer, median lines (${headV}); a long answer needs ${target}+`, value: headMedian, unit: "lines", target, better: "higher" };

  const scores = variants.flatMap((v) => [
    { label: "answers meeting the expected length", value: Math.round(okRate(v) * 10) / 10, unit: "%", better: "higher", group: LONG_LABELS[v] ?? v },
    { label: "transformer answer, median lines", value: stat(v, "transformer")?.lines.median ?? 0, unit: "lines", better: "higher", group: LONG_LABELS[v] ?? v },
  ]);

  const cell = (s) => {
    if (!s) return dash;
    const bad = s.verdicts.filter((x) => x !== "ok").length;
    return `<span class="${bad ? "bad" : "ok"}">${esc(s.lines.median)} 行</span> ${muted(`${s.chars.median} 字 · ${s.verdicts.length - bad}/${s.verdicts.length} 合格`)}`;
  };
  const summary = table(
    ["題目", "預期", ...variants.map((v) => LONG_LABELS[v] ?? v)],
    caseIds.map((id) => [code(id), esc(stat(variants[0], id)?.expect ?? ""), ...variants.map((v) => cell(stat(v, id)))]),
  );
  const rule = table(["", "行數", "字數"], [
    ["短答", `≤ ${esc(lim.short.maxLines)}`, `≤ ${esc(lim.short.maxChars)}`],
    ["長答", `≥ ${esc(lim.long.minLines)}`, `≥ ${esc(lim.long.minChars)}`],
    ["狀態卡", `文字 ≤ ${esc(lim.statusMaxLines)} 行`, ""],
  ]);

  let total = 0;
  const answers = caseIds.map((id) => {
    const c = cases.get(id);
    const q = c?.message?.text ? quote(c.message.text) : "";
    const perVariant = variants.map((v) => {
      const s = stat(v, id);
      if (!s) return "";
      const items = s.samples.map((x) => { total++; return details(`<span class="${x.verdict === "ok" ? "ok" : "bad"}">${esc(x.verdict)}</span> ${muted(`run ${x.run + 1} · ${x.measure?.lines} 行 · ${x.measure?.chars} 字 · ${x.measure?.sentences} 句`)}`, pre(x.text, 6000), true); }).join("");
      return details(`<b>${esc(LONG_LABELS[v] ?? v)}</b> ${muted(`中位數 ${s.lines.median} 行（${s.lines.range[0]}–${s.lines.range[1]}）`)}`, items, true);
    }).join("");
    return details(`${code(id)} ${muted(`預期 ${stat(variants[0], id)?.expect ?? ""}`)}`, `${q}${perVariant}`);
  }).join("");

  const cost = Object.entries(r.cost ?? {}).filter(([k]) => !k.startsWith("void")).reduce((s, [, v]) => s + v, 0);
  const tiles = kpis([
    kpi(`transformer（${headV}）`, num(headMedian), "行", `${headMedian >= target ? "✓" : "✗"} 需 ≥ ${target}`, headMedian >= target ? "ok" : "bad"),
    ...variants.map((v) => kpi(`${v} 長度合格`, num(Math.round(okRate(v) * 10) / 10), "%", LONG_LABELS[v] ? LONG_LABELS[v].slice(4) : "")),
    kpi("花費", money(cost), "", `${variants.length} 個變體`),
  ]);
  const body = [
    head("Head 回答長度（long-reply）", `head bot 回答的長度是否符合問題需要：解釋要長、是非題要短、狀態要狀態卡。Sonnet，每題 ${runsPerCase} 次，工具關閉；變體是 head prompt 長度規則的修改。`, ["sonnet", `${variants.length} 個變體`, `${caseIds.length} 題`, `花費 ${money(cost)}`, r.generated && `產生於 ${r.generated}`]),
    tiles,
    stuck ? `<section class="bench-section">${note("transformer 這題在每個變體都太短（中位數行數低於長答門檻）。")}</section>` : "",
    section("變體", card(`<ul style="margin:0;padding-left:18px">${variants.map((v) => `<li>${esc(LONG_LABELS[v] ?? v)}</li>`).join("")}</ul>`)),
    section("每題中位數長度", summary),
    section("判定用的長度上下限", rule),
    section(`每個回答（${total}）`, answers),
  ].join("\n");

  return [{
    dir,
    score: {
      ...classify("long-reply"),
      name: "Head reply length (long-reply)",
      description: `sonnet, variants ${variants.join("/")} of the head length rule, ${caseIds.length} cases × ${runsPerCase} runs${stuck ? "; the transformer question stays too short in every variant" : ""}`,
      status: "done",
      headline,
      scores,
      cost_usd: usd(cost),
    },
    body,
    mtimes: [file, join(dir, "cases.json")],
  }];
}

// ---------- registry and driver ----------

/** Run folders that are not in PROMPT_RUNS (and not an m4-iter-N step, a `void` one, or a special shape) get a generic card so a new run is not skipped. */
function extraRuns(root) {
  const promptData = join(root, "bench", "prompt", "data");
  if (!existsSync(promptData)) return [];
  const known = new Set([...PROMPT_RUNS.map((c) => c.dir), "m4-iter", "long-reply"]);
  return readdirSync(promptData)
    .filter((d) => !known.has(d) && !/^m4-iter-\d+$/.test(d) && !/void/i.test(d) && existsSync(join(promptData, d, "results.json")))
    .sort()
    .map((d) => ({ dir: d, name: d, head: "", base: "", note: "folder not in PROMPT_RUNS" }));
}

const adapters = (root) => [
  ...[...PROMPT_RUNS, ...extraRuns(root)].map((cfg) => ({ id: `prompt/${cfg.dir}`, build: (rt) => { const b = promptRun(rt, cfg); return b ? [b] : []; } })),
  { id: "prompt/m4-iter", build: iterSeries },
  { id: "prompt/long-reply", build: longReply },
];

function main() {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const root = resolve(opt("--root") ?? join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
  const only = opt("--only")?.split(",");
  const list = adapters(root);
  if (args.includes("--list")) { console.log(list.map((a) => a.id).join("\n")); return; }
  let n = 0;
  for (const a of list) {
    if (only && !only.includes(a.id)) continue;
    for (const b of a.build(root)) {
      const scoreFile = join(b.dir, "score.json");
      const boardFile = join(b.dir, "board.html");
      assertPrivate(scoreFile);
      assertPrivate(boardFile);
      const score = { schema: 1, ...b.score, updated: iso(newest(b.mtimes) || Date.now()), board: "board.html" };
      const html = page(score.name, b.body);
      const bytes = Buffer.byteLength(html);
      if (bytes > MAX_BOARD_BYTES) throw new Error(`${relative(root, boardFile)} would be ${bytes} bytes (limit ${MAX_BOARD_BYTES}; the host loads at most 4 MB per file): shorten what the adapter prints`);
      mkdirSync(b.dir, { recursive: true });
      writeFileSync(scoreFile, `${JSON.stringify(score, null, 2)}\n`);
      writeFileSync(boardFile, html);
      n++;
      console.log(`${relative(root, scoreFile)}  ${basename(b.dir)}: ${score.category ?? "未分類"} / ${score.group ?? "(own row)"} / ${score.round ?? "(name)"}  ${score.headline.label}: ${num(score.headline.value)}${score.headline.unit}`);
    }
  }
  console.log(`${n} boards written`);
}

main();
