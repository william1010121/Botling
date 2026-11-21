#!/usr/bin/env node
// Bench board generator: rebuilds `score.json` + `board.html` next to each bench's raw results.
//
//   node bench/tools/make-board.mjs [--root <checkout>] [--only <id,id>] [--list]
//
// The Bench tab (card-bench plugin) scans `bench/**/score.json` (depth <= 5) and opens the `board.html` beside it. Contract:
//   score.json = { schema: 1, name, description, updated (ISO), status: "done"|"running"|"failed",
//                  headline: { label, value, unit, target|null, better: "higher"|"lower" },
//                  scores: [ { label, value, unit, better, group? } ], cost_usd: number|null, board: "board.html" }
//   board.html = one self-contained page (inline CSS, no scripts, no network, no relative paths; it runs in a sandboxed srcdoc
//                iframe; under 4 MB, the generator refuses above 3.5 MB), light/dark by prefers-color-scheme, colours from Web/src/tokens.css.
// The raw results (and so the generated files) hold private chat excerpts: they live in `bench/<name>/data/` (gitignored). Nothing
// is written anywhere git does not ignore (`assertPrivate` of bench/prompt/private.mjs, checked for both files before anything is written).
//
// A new bench = one adapter: a function `(root) => Board[]` pushed into ADAPTERS, where
//   Board = { dir (absolute, inside bench/<name>/data/), score (the score.json object without `updated`/`board`), body (HTML string), mtimes (files read) }.
// `promptRun()` covers every `bench/prompt` run folder (results.json + samples.jsonl); `longReply()` and `iterSeries()` are the
// two special shapes.

import { existsSync, readFileSync, statSync, writeFileSync, readdirSync, mkdirSync } from "node:fs";
import { dirname, join, resolve, relative } from "node:path";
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

// ---------- page shell (Botling tokens, dark default, light by media query) ----------

const CSS = `
:root{color-scheme:dark;--ground:#0E0E10;--bubble:#1B1B1F;--line:#232327;--text:#EDEDF0;--muted:#A0A0A8;--faint:#8E8E96;--chip:#2A2A31;--blue:#4C8DFF;--green:#4CC38A;--orange:#F2A64A;--error:#FF8A80;--code:#111114;--border:#2E2E35;--card:#232328;--card-line:#303037;--done-bg:#15291F;--stale-bg:#2E1B1A;--waiting-bg:#2A2116;--info-bg:#1A2233}
@media (prefers-color-scheme:light){:root{color-scheme:light;--ground:#F5F5F7;--bubble:#FFFFFF;--line:#E3E3E8;--text:#1C1C1F;--muted:#5F5F68;--faint:#7A7A83;--chip:#EEEEF2;--blue:#2F6FE0;--green:#1E8A55;--orange:#B26A00;--error:#D0342C;--code:#F2F2F5;--border:#DADADF;--card:#FFFFFF;--card-line:#DADADF;--done-bg:#E3F4EA;--stale-bg:#FCE8E6;--waiting-bg:#FFF4E2;--info-bg:#E6EEFC}}
*{box-sizing:border-box}
body{margin:0;background:var(--ground);color:var(--text);font:13px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang TC",sans-serif;padding:20px 24px 48px}
main{max-width:1040px;margin:0 auto}
h1{font-size:18px;margin:0 0 2px}h2{font-size:13px;margin:26px 0 8px;color:var(--muted);font-weight:600;letter-spacing:.02em}
.sub{color:var(--muted);margin:0 0 12px}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 4px}
.chip{background:var(--chip);color:var(--muted);border-radius:999px;padding:1px 9px;font-size:12px}
.hero{display:flex;align-items:baseline;gap:10px;background:var(--card);border:1px solid var(--card-line);border-radius:10px;padding:12px 16px;margin:14px 0}
.hero b{font-size:30px;line-height:1}.hero span{color:var(--muted)}
table{border-collapse:collapse;width:100%;background:var(--card);border:1px solid var(--card-line);border-radius:8px;overflow:hidden}
th,td{text-align:left;padding:5px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--faint);font-weight:500;font-size:12px;white-space:nowrap}
tr:last-child td{border-bottom:0}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.ok{color:var(--green)}.bad{color:var(--error)}.warn{color:var(--orange)}.dim{color:var(--faint)}
.bar{display:inline-block;height:6px;border-radius:3px;background:var(--blue);vertical-align:middle;margin-left:6px;opacity:.8}
details{background:var(--card);border:1px solid var(--card-line);border-radius:8px;margin:6px 0}
summary{cursor:pointer;padding:7px 12px;list-style:none;display:flex;gap:8px;align-items:baseline}
summary::-webkit-details-marker{display:none}
summary::before{content:"▸";color:var(--faint);font-size:11px}details[open]>summary::before{content:"▾"}
details>.in{padding:2px 12px 10px}
details details{background:var(--bubble);margin:6px 0}
pre{white-space:pre-wrap;word-break:break-word;background:var(--code);border:1px solid var(--line);border-radius:6px;padding:8px 10px;margin:4px 0;font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,"PingFang TC",monospace}
.q{color:var(--muted);border-left:2px solid var(--border);padding-left:8px;margin:4px 0 8px;white-space:pre-wrap}
code{font:12px ui-monospace,Menlo,monospace;color:var(--muted)}
`;

function page(title, inner) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style><body><main>${inner}</main></body>\n`;
}

const chips = (list) => `<div class="chips">${list.filter(Boolean).map((c) => `<span class="chip">${esc(c)}</span>`).join("")}</div>`;
const hero = (h) => `<div class="hero"><b>${esc(num(h.value))}${esc(h.unit === "%" ? "%" : "")}</b><span>${esc(h.label)}${h.unit && h.unit !== "%" ? ` (${esc(h.unit)})` : ""}${h.target != null ? ` · target ${esc(num(h.target))}` : ""} · ${h.better} is better</span></div>`;
const table = (head, rows, numCols = []) =>
  `<table><thead><tr>${head.map((h, i) => `<th${numCols.includes(i) ? ' class="n"' : ""}>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td${numCols.includes(i) ? ' class="n"' : ""}>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
const pct = (v) => (v == null ? '<span class="dim">–</span>' : `${num(v)}%<span class="bar" style="width:${Math.max(1, Math.min(100, v)) * 0.6}px"></span>`);

// ---------- prompt bench runs (bench/prompt/data/<run>/results.json + samples.jsonl) ----------

/** Runs worth a card. `head` is the variant the headline shows (the candidate being measured). */
const PROMPT_RUNS = [
  { dir: "run1", name: "Baseline: live vs main prompt (opus)", head: "main", note: "live2 is a second sample of the live prompt (A/A noise floor)" },
  { dir: "haiku", name: "Haiku: base vs r4 card rules", head: "r4_confirm", note: "base_aa is the baseline replicate" },
  { dir: "heldout-eval", name: "Held-out cases: base vs new (haiku)", head: "new", note: "cases the prompt was not tuned on" },
  { dir: "opus-confirm", name: "Opus confirm: base vs r4", head: "r4", note: "confirmation run of the r4 card rules on opus" },
  { dir: "m2m3-haiku", name: "M2/M3 prompt split (haiku)", head: "main", note: "pre_aa is a replicate of pre" },
  { dir: "models-opus-1", name: "Legacy vs v2 prompt: opus", head: "v2", note: "opus run of the legacy/v2 comparison" },
  { dir: "models-sonnet-1", name: "Legacy vs v2 prompt: sonnet", head: "v2", note: "no harness note (control)" },
  { dir: "m4-ctl-1", name: "Legacy vs v2 prompt: haiku, control", head: "v2", note: "no harness note (control), training cases" },
  { dir: "m4-heldout-1", name: "Legacy vs v2 prompt: haiku, held-out, control", head: "v2", note: "no harness note (control), held-out cases" },
  { dir: "m4-v2-train", name: "v2 prompt on training cases (haiku)", head: "v2", note: "with tools note" },
  { dir: "m4-v2-train-r2", name: "v2 prompt on training cases, round 2 (haiku)", head: "v2", note: "with tools note" },
  { dir: "m4-v2-heldout", name: "v2 prompt on held-out cases (haiku)", head: "v2", note: "with tools note" },
  { dir: "m4-v2-heldout-r2", name: "v2 prompt on held-out cases, round 2 (haiku)", head: "v2", note: "with tools note" },
];

const METRICS = [
  ["passPct", "pass", "higher"],
  ["cardRecallPct", "card recall", "higher"],
  ["falseCardPct", "false card", "lower"],
  ["choicesPct", "choices", "higher"],
  ["langMatchPct", "language match", "higher"],
];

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

  const scores = [];
  for (const v of names) for (const [key, label, better] of METRICS) if (all(v)[key] != null) scores.push({ label, value: all(v)[key], unit: "%", better, group: v });

  // summary table: variants x metrics
  const summary = table(
    ["variant", "cases", "runs", ...METRICS.map((m) => m[1]), "mean chars"],
    names.map((v) => [`<b>${esc(v)}</b>${v === headVariant ? ' <span class="dim">(headline)</span>' : ""}`, num(all(v).cases), num(all(v).runs), ...METRICS.map(([k, , b]) => (b === "lower" ? (all(v)[k] == null ? "–" : `${num(all(v)[k])}%`) : pct(all(v)[k]))), num(all(v).meanChars)]),
    [1, 2, 8],
  );

  // per class: pass% of each variant
  const classes = Object.keys(all(names[0]) ? r.variants[names[0]].aggregate : {}).filter((k) => k !== "ALL");
  const perClass = table(
    ["class", ...names.map((v) => `${v} pass (runs)`)],
    classes.map((c) => [esc(c), ...names.map((v) => { const a = r.variants[v].aggregate[c]; return a ? `${pct(a.passPct)} <span class="dim">(${a.runs})</span>` : "–"; })]),
  );

  // per case: majority shapes
  const caseIds = [...new Set(names.flatMap((v) => Object.keys(r.variants[v].perCase ?? {})))];
  const shapeCell = (arr) => {
    if (!arr?.length) return '<span class="dim">–</span>';
    const count = new Map();
    for (const s of arr) count.set(s, (count.get(s) ?? 0) + 1);
    return [...count].map(([s, n]) => `${esc(s)}${n > 1 ? `×${n}` : ""}`).join(" ");
  };
  const perCase = table(
    ["case", "expected", ...names],
    caseIds.map((id) => { const c = cases.get(id); return [`<code>${esc(id)}</code>`, esc(c ? `${c.class ?? ""}: ${c.expect?.shape ?? ""}` : ""), ...names.map((v) => shapeCell(r.variants[v].perCase?.[id]))]; }),
  );

  // answers, grouped by case
  const samples = readJsonl(samplesFile).filter((s) => s.ok && typeof s.text === "string");
  const byCase = new Map();
  for (const s of samples) { if (!byCase.has(s.caseId)) byCase.set(s.caseId, []); byCase.get(s.caseId).push(s); }
  const answers = [...byCase].map(([id, list]) => {
    const c = cases.get(id);
    const q = c?.message?.text ? `<div class="q">${esc(clip(c.message.text, 600))}</div>` : "";
    const shas = [...new Set(list.map((s) => s.promptSha))];
    const items = list.map((s) => `<details><summary><span>${esc(s.features?.shape ?? "")}</span><span class="dim">prompt ${esc(String(s.promptSha ?? "").slice(0, 7))} · run ${esc(s.run)} · ${esc(s.features?.chars ?? s.text.length)} chars${s.features?.toolAttempt ? " · tool attempt" : ""}</span></summary><div class="in"><pre>${esc(clip(s.text, 4000))}</pre></div></details>`).join("");
    return `<details><summary><code>${esc(id)}</code><span class="dim">${esc(c ? `${c.bot ?? ""} · ${c.class ?? ""} → ${c.expect?.shape ?? ""}` : "")} · ${list.length} answers · ${shas.length} prompt${shas.length === 1 ? "" : "s"}</span></summary><div class="in">${q}${items}</div></details>`;
  }).join("");

  const body = `<h1>${esc(cfg.name)}</h1><p class="sub">${esc(cfg.note)}. Answers are shared between variants whose prompt text is identical; each answer shows its prompt hash.</p>
${chips([model, r.effort && `effort ${r.effort}`, r.runs && `${r.runs} runs / case`, `runs done: ${names.map((v) => `${v} ${num(all(v).runs)}`).join(", ")}`, setting, `spent ${money(r.ledger?.spent)}`, r.ledger?.stopped ? "stopped at budget" : ""])}
${hero({ label: `pass rate, ${headVariant}`, value: all(headVariant).passPct, unit: "%", target: null, better: "higher" })}
<h2>Variants</h2>${summary}
<h2>By case class (pass rate)</h2>${perClass}
<h2>Majority shape per case</h2>${perCase}
<h2>Every answer (${samples.length})</h2>${answers || '<p class="dim">no samples file</p>'}`;

  return {
    dir,
    score: {
      name: cfg.name,
      description: `${model}${r.effort ? ` ${r.effort}` : ""}, ${names.join(" vs ")}${setting ? `, ${setting}` : ""}. ${cfg.note}`,
      status: "done",
      headline: { label: `pass rate, ${headVariant}`, value: all(headVariant).passPct, unit: "%", target: null, better: "higher" },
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
  const scores = rows.flatMap((x) => METRICS.map(([key, label, better]) => (x.v.aggregate.ALL[key] == null ? null : { label, value: x.v.aggregate.ALL[key], unit: "%", better, group: `iter ${x.n}` }))).filter(Boolean);
  const legacy = rows.find((x) => x.legacy)?.legacy?.aggregate.ALL;
  const body = `<h1>M4 v2 prompt iterations</h1><p class="sub">${rows.length} rounds of editing the v2 prompt text, each measured on ${last.model} with the tools note (${last.v.aggregate.ALL.cases} training cases × ${last.runs ?? "?"} runs, a smaller budget per round).${legacy ? ` The legacy prompt, measured in iteration ${rows.find((x) => x.legacy).n}, passes ${num(legacy.passPct)}%.` : ""}</p>
${hero({ label: `pass rate, iteration ${last.n}`, value: last.v.aggregate.ALL.passPct, unit: "%", target: null, better: "higher" })}
<h2>Iterations</h2>${table(["iteration", "runs", ...METRICS.map((m) => m[1]), "mean chars", "spent"], rows.map((x) => { const a = x.v.aggregate.ALL; return [`<b>${esc(x.n)}</b>`, num(a.runs), ...METRICS.map(([k, , b]) => (b === "lower" ? (a[k] == null ? "–" : `${num(a[k])}%`) : pct(a[k]))), num(a.meanChars), money(x.spent)]; }), [1, 7, 8])}`;
  return [{
    dir: join(promptData, "m4-iter"),
    score: {
      name: "M4 v2 prompt iterations",
      description: `${last.model}, ${rows.length} rounds of the v2 prompt text (iteration ${rows[0].n}–${last.n}), pass rate per round`,
      status: "done",
      headline: { label: `pass rate, iteration ${last.n}`, value: last.v.aggregate.ALL.passPct, unit: "%", target: null, better: "higher" },
      scores,
      cost_usd: usd(rows.reduce((s, x) => s + x.spent, 0)),
    },
    body,
    mtimes: dirs.map((d) => join(promptData, d, "results.json")),
  }];
}

// ---------- long-reply bench (bench/prompt/data/long-reply/results.json) ----------

const LONG_LABELS = { A: "A · current", B: "B · no 3-sentence cap", C: "C · + explain concepts", D: "D · CEO framing replaced" };
const VERDICT_CLASS = (v) => (v === "ok" ? "ok" : "bad");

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
  const headline = { label: `transformer answer, median lines (${headV}); a long answer needs ${target}+`, value: stat(headV, "transformer")?.lines.median ?? 0, unit: "lines", target, better: "higher" };

  const scores = variants.flatMap((v) => [
    { label: "answers meeting the expected length", value: Math.round(okRate(v) * 10) / 10, unit: "%", better: "higher", group: LONG_LABELS[v] ?? v },
    { label: "transformer answer, median lines", value: stat(v, "transformer")?.lines.median ?? 0, unit: "lines", better: "higher", group: LONG_LABELS[v] ?? v },
  ]);

  const cell = (s) => {
    if (!s) return "–";
    const bad = s.verdicts.filter((x) => x !== "ok").length;
    return `<span class="${bad ? "bad" : "ok"}">${s.lines.median} lines</span> <span class="dim">· ${s.chars.median} chars · ${s.verdicts.length - bad}/${s.verdicts.length} ok</span>`;
  };
  const summary = table(
    ["case", "expected", ...variants.map((v) => LONG_LABELS[v] ?? v)],
    caseIds.map((id) => [`<code>${esc(id)}</code>`, esc(stat(variants[0], id)?.expect ?? ""), ...variants.map((v) => cell(stat(v, id)))]),
  );
  const rule = table(["", "lines", "chars"], [
    ["short answer", `≤ ${lim.short.maxLines}`, `≤ ${lim.short.maxChars}`],
    ["long answer", `≥ ${lim.long.minLines}`, `≥ ${lim.long.minChars}`],
    ["status card", `≤ ${lim.statusMaxLines} lines of text`, ""],
  ]);

  let total = 0;
  const answers = caseIds.map((id) => {
    const c = cases.get(id);
    const q = c?.message?.text ? `<div class="q">${esc(clip(c.message.text, 600))}</div>` : "";
    const perVariant = variants.map((v) => {
      const s = stat(v, id);
      if (!s) return "";
      const items = s.samples.map((x) => { total++; return `<details><summary><span class="${VERDICT_CLASS(x.verdict)}">${esc(x.verdict)}</span><span class="dim">run ${esc(x.run + 1)} · ${esc(x.measure?.lines)} lines · ${esc(x.measure?.chars)} chars · ${esc(x.measure?.sentences)} sentences</span></summary><div class="in"><pre>${esc(clip(x.text, 6000))}</pre></div></details>`; }).join("");
      return `<details><summary><b>${esc(LONG_LABELS[v] ?? v)}</b><span class="dim">median ${s.lines.median} lines (${s.lines.range[0]}–${s.lines.range[1]})</span></summary><div class="in">${items}</div></details>`;
    }).join("");
    return `<details><summary><code>${esc(id)}</code><span class="dim">expects ${esc(stat(variants[0], id)?.expect ?? "")}</span></summary><div class="in">${q}${perVariant}</div></details>`;
  }).join("");

  const cost = Object.entries(r.cost ?? {}).filter(([k]) => !k.startsWith("void")).reduce((s, [, v]) => s + v, 0);
  const body = `<h1>Head reply length (long-reply bench)</h1><p class="sub">Does the head bot answer at the length the question needs: a long answer for an explanation, a short one for a yes/no, a status card for status? Sonnet, ${runsPerCase} runs per case, tools off. Variants are edits of the length rule in the head prompt.</p>
${chips(["sonnet", `${variants.length} variants`, `${caseIds.length} cases`, `spent ${money(cost)}`, `generated ${r.generated ?? ""}`])}
${hero(headline)}
<h2>Variants</h2><ul class="sub" style="padding-left:18px;margin:0">${variants.map((v) => `<li>${esc(LONG_LABELS[v] ?? v)}</li>`).join("")}</ul>
<h2>Median length per case</h2>${summary}
<h2>Length limits used for the verdict</h2>${rule}
<h2>Every answer (${total})</h2>${answers}`;

  return [{
    dir,
    score: {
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

const ADAPTERS = [
  ...PROMPT_RUNS.map((cfg) => ({ id: `prompt/${cfg.dir}`, build: (root) => { const b = promptRun(root, cfg); return b ? [b] : []; } })),
  { id: "prompt/m4-iter", build: iterSeries },
  { id: "prompt/long-reply", build: longReply },
];

function main() {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const root = resolve(opt("--root") ?? join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
  const only = opt("--only")?.split(",");
  if (args.includes("--list")) { console.log(ADAPTERS.map((a) => a.id).join("\n")); return; }
  let n = 0;
  for (const a of ADAPTERS) {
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
      console.log(`${relative(root, scoreFile)}  ${score.headline.label}: ${num(score.headline.value)}${score.headline.unit}`);
    }
  }
  console.log(`${n} boards written`);
}

main();
