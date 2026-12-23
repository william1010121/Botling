#!/usr/bin/env node
// Mechanical checks with a ratchet baseline (docs/code-standards.md "Mechanical checks").
//   node scripts/lint/check.mjs                      check; prints only regressions; exit 1 on any
//   node scripts/lint/check.mjs --update             lower baseline.json; refuses to raise a number
//   node scripts/lint/check.mjs --update --allow-increase <rule>   (repeatable) allow a raise for that rule
//   (findings marked `pending <card>` are printed but never fail: see README "Pending")
//   node scripts/lint/check.mjs --advice             also print advisory findings (hasown-hint)
//   node scripts/lint/check.mjs --list <rule>        print every finding of one rule (file:line)
// Baseline numbers only go down: a raise needs the coordinator's word in the commit message.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadFiles, repoRoot } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const BASELINE_PATH = path.join(here, "baseline.json");

export async function loadRules() {
  const dir = path.join(here, "rules");
  const names = readdirSync(dir).filter((n) => n.endsWith(".mjs")).sort();
  return Promise.all(names.map(async (n) => (await import(pathToFileURL(path.join(dir, n)).href)).default));
}

/** Context for rules that need more than the source files (dead-deps). */
export function loadContext(root = repoRoot()) {
  const read = (rel) => readFileSync(path.join(root, rel), "utf8");
  const tracked = execFileSync("git", ["ls-files", "-z", "--", "desktop", "Web", ".github"], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString("utf8").split("\0").filter(Boolean);
  const extraTexts = [];
  for (const rel of tracked) {
    const inTop = /^(desktop|Web)\/[^/]+$/.test(rel) || /^(desktop|Web)\/scripts\//.test(rel) || rel.startsWith("desktop/web-remote/") || /^\.github\//.test(rel);
    if (!inTop || /(^|\/)package(-lock)?\.json$/.test(rel) || rel.startsWith("desktop/scripts/lint/")) continue;
    if (!/\.(?:[cm]?js|ts|mts|cts|json|ya?ml|sh)$/.test(rel)) continue;
    try {
      extraTexts.push(read(rel));
    } catch {
      /* deleted in the working tree */
    }
  }
  const tsconfigTypes = [];
  for (const rel of ["desktop/tsconfig.json", "Web/tsconfig.json"]) {
    try {
      const m = /"types"\s*:\s*\[([^\]]*)\]/.exec(read(rel));
      for (const t of m?.[1].match(/"([^"]+)"/g) ?? []) tsconfigTypes.push(t.slice(1, -1));
    } catch {
      /* no tsconfig */
    }
  }
  // Non-source files some rules read (html pages): `{ path, text }` like the source files.
  const assets = [];
  for (const rel of tracked) {
    if (!/^(desktop\/src|Web\/src)\/.*\.html$/.test(rel)) continue;
    try {
      assets.push({ path: rel, text: read(rel) });
    } catch {
      /* deleted in the working tree */
    }
  }
  return { desktopPackage: JSON.parse(read("desktop/package.json")), extraTexts, tsconfigTypes, assets };
}

/** Advice-only rules (slow AST walk) run only when `withAdvice` is set. */
export function runRules(rules, files, ctx, withAdvice = false) {
  const results = {};
  for (const rule of rules) results[rule.id] = rule.advice && !withAdvice ? { counts: {}, violations: [] } : rule.run(files, ctx);
  return results;
}

/** Compare current counts with the baseline. `regressions`: keys above baseline; `improved`: keys below it. */
export function compare(rules, results, baseline) {
  const regressions = [];
  const improved = [];
  const hard = [];
  for (const rule of rules) {
    const res = results[rule.id];
    const base = baseline.rules?.[rule.id] ?? {};
    for (const h of res.hard ?? []) hard.push({ rule: rule.id, ...h });
    for (const [key, n] of Object.entries(res.counts)) {
      const was = Object.hasOwn(base, key) ? base[key] : 0;
      if (n > was) regressions.push({ rule: rule.id, key, was, now: n, granular: rule.granular === true, findings: res.violations.filter((v) => v.key === key) });
    }
    for (const [key, was] of Object.entries(base)) {
      const n = Object.hasOwn(res.counts, key) ? res.counts[key] : 0;
      if (n < was) improved.push({ rule: rule.id, key, was, now: n });
    }
  }
  return { regressions, improved, hard };
}

/**
 * New baseline from current counts: `{ baseline, refused }`. A key above its old baseline number is refused (and the old
 * number kept) unless its rule is in `allowIncrease`; a rule with no baseline yet is initialised freely.
 */
export function updateBaseline(rules, results, baseline, allowIncrease = []) {
  const refused = [];
  const next = { version: 1, rules: {} };
  for (const rule of rules) {
    const res = results[rule.id];
    const known = Object.hasOwn(baseline.rules ?? {}, rule.id);
    const base = known ? baseline.rules[rule.id] : {};
    const out = {};
    for (const key of Object.keys(res.counts).sort()) {
      const n = res.counts[key];
      const was = Object.hasOwn(base, key) ? base[key] : 0;
      if (known && n > was && !allowIncrease.includes(rule.id)) {
        refused.push({ rule: rule.id, key, was, now: n });
        if (was > 0) out[key] = was;
      } else {
        out[key] = n;
      }
    }
    next.rules[rule.id] = out;
  }
  return { baseline: next, refused };
}

export function formatBaseline(baseline) {
  const lines = ['{', '  "version": 1,', '  "rules": {'];
  const ids = Object.keys(baseline.rules);
  ids.forEach((id, i) => {
    const entries = Object.entries(baseline.rules[id]);
    lines.push(`    ${JSON.stringify(id)}: {${entries.length ? "" : "}" + (i < ids.length - 1 ? "," : "")}`);
    entries.forEach(([k, v], j) => lines.push(`      ${JSON.stringify(k)}: ${v}${j < entries.length - 1 ? "," : ""}`));
    if (entries.length) lines.push(`    }${i < ids.length - 1 ? "," : ""}`);
  });
  lines.push("  }", "}", "");
  return lines.join("\n");
}

function readBaseline() {
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
  } catch {
    return { version: 1, rules: {} };
  }
}

function parseArgs(argv) {
  const opts = { update: false, advice: false, list: null, allowIncrease: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--update") opts.update = true;
    else if (a === "--advice") opts.advice = true;
    else if (a === "--list") opts.list = argv[++i];
    else if (a === "--allow-increase") opts.allowIncrease.push(argv[++i]);
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function report(c) {
  const out = [];
  for (const h of c.hard) out.push(`${h.file}:${h.line} ${h.rule} ${h.message}`);
  for (const g of c.regressions) {
    if (g.granular) {
      for (const f of g.findings) out.push(`${f.file}:${f.line} ${g.rule} ${f.message}${g.was ? ` (baseline ${g.was}, now ${g.now})` : ""}`);
    } else {
      out.push(`${g.rule} ${g.key}: baseline ${g.was}, now ${g.now} (+${g.now - g.was}); see them with: node scripts/lint/check.mjs --list ${g.rule}`);
    }
  }
  return out;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(String(err.message));
    return 2;
  }
  const t0 = Date.now();
  const rules = await loadRules();
  const files = loadFiles();
  const results = runRules(rules, files, loadContext(), opts.advice || opts.list === "hasown-hint");
  const baseline = readBaseline();

  if (opts.list) {
    const res = results[opts.list];
    if (!res) {
      console.error(`unknown rule: ${opts.list} (known: ${rules.map((r) => r.id).join(", ")})`);
      return 2;
    }
    for (const v of res.violations) console.log(`${v.file}:${v.line} ${opts.list} ${v.message}`);
    for (const v of res.pending ?? []) console.log(`${v.file}:${v.line} ${opts.list} (pending ${v.card}) ${v.message}`);
    for (const v of res.advice ?? []) console.log(`${v.file}:${v.line} ${opts.list} ${v.message}`);
    return 0;
  }

  if (opts.update) {
    const { baseline: next, refused } = updateBaseline(rules, results, baseline, opts.allowIncrease);
    if (refused.length > 0) {
      for (const r of refused) console.error(`refused: ${r.rule} ${r.key} would rise ${r.was} -> ${r.now}; fix the code, or pass --allow-increase ${r.rule} with the coordinator's word`);
      return 1;
    }
    writeFileSync(BASELINE_PATH, formatBaseline(next));
    console.log(`baseline updated (${rules.map((r) => `${r.id}=${Object.values(next.rules[r.id]).reduce((a, b) => a + b, 0)}`).join(", ")})`);
    return 0;
  }

  const c = compare(rules, results, baseline);
  const lines = report(c);
  // Pending findings: code another card is moving right now. Shown on every run, never a failure.
  const pendingLines = rules.flatMap((rule) => (results[rule.id].pending ?? []).map((v) => `${v.file}:${v.line} ${rule.id}/${v.key} (pending ${v.card}) ${v.message}`));
  if (pendingLines.length > 0) console.log(pendingLines.join("\n"));
  if (opts.advice) {
    for (const rule of rules) for (const v of results[rule.id].advice ?? []) console.log(`${v.file}:${v.line} ${rule.id} (advice) ${v.message}`);
  }
  if (lines.length > 0) {
    console.log(lines.join("\n"));
    console.error(`lint: ${lines.length} problem(s) in ${Date.now() - t0} ms`);
    return 1;
  }
  if (pendingLines.length > 0) console.error(`lint: ${pendingLines.length} pending finding(s) above do not fail yet (their card is moving that code)`);
  if (c.improved.length > 0) console.log(`lint: ok; ${c.improved.length} baseline number(s) can go down: run npm run lint:update and commit baseline.json`);
  else console.log(`lint: ok (${Date.now() - t0} ms)`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (err) => {
    console.error(err?.stack ?? err);
    process.exit(2);
  });
}
