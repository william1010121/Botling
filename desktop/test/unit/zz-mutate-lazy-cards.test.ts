// Throw-away review harness (L-010 batch): one connection, baseline first, then each mutant in turn. Not part of the branch.
import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const desktop = path.resolve(__dirname, "../..");
const CF = "src/renderer/chat-frame/component-frames.ts";
const CP = "src/main/card-pages.ts";
const WIRE = "src/editor-host-wire.ts";
const CV = "src/core/card-validate.ts";
const ABOUT = "builtin-plugins/botling.cards/components/inline-chart/about.md";
const T_FRAME = ["test/unit/chat-frame-page-handoff.test.ts", "test/unit/card-pages.test.ts"];
const T_VALID = ["test/unit/card-validate.test.ts"];
const T_BLOCKS = ["test/unit/inline-blocks.test.ts"];
type M = { id: string; file: string; tests: string[]; why: string; find: string; to: string };
const MUTANTS: M[] = [
  { id: "F1", file: CF, tests: T_FRAME, why: "one more retry delay", find: "[500, 1_500, 4_000, 10_000, 30_000]", to: "[500, 1_500, 4_000, 10_000, 30_000, 30_000]" },
  { id: "F2", file: CF, tests: T_FRAME, why: "no retry at all", find: "if (delay !== undefined) setTimeout", to: "if (false as boolean) setTimeout" },
  { id: "F3", file: CF, tests: T_FRAME, why: "the answer of an older hand-over is not dropped", find: "    if (generation.get(frame) !== own) return;\n    if (\"why\" in handed)", to: "    if (\"why\" in handed)" },
  { id: "F4", file: CF, tests: T_FRAME, why: "a retry timer of an older hand-over still goes on", find: "setTimeout(() => { if (generation.get(frame) === own) hand(", to: "setTimeout(() => { if (true) hand(" },
  { id: "F5", file: CF, tests: T_FRAME, why: "no note when the tries are used up", find: "else if (!served.has(frame)) showFailure(frame, handed.why);", to: "else if (false as boolean) showFailure(frame, handed.why);" },
  { id: "F6", file: CF, tests: T_FRAME, why: "the note shows also for a frame that loaded a page before", find: "else if (!served.has(frame)) showFailure", to: "else showFailure" },
  { id: "F7", file: CF, tests: T_FRAME, why: "a new page does not take the note off", find: "    if (failed.delete(this)) this.removeAttribute(\"srcdoc\");\n", to: "" },
  { id: "F8", file: CF, tests: T_FRAME, why: "a new page does not clear served (equivalent?)", find: "    served.delete(this);\n    if (failed", to: "    if (failed" },
  { id: "F9", file: CF, tests: T_FRAME, why: "first load counts as a reload", find: "if (!own.loaded) { own.loaded = true; return; }", to: "" },
  { id: "F10", file: CF, tests: T_FRAME, why: "load listener added again each time", find: "  if (watched.has(frame)) return;\n", to: "" },
  { id: "F11", file: CF, tests: T_FRAME, why: "the same url is set again", find: "    if (served.get(frame)?.url === handed.url) return;\n", to: "" },
  { id: "F12", file: CF, tests: T_FRAME, why: "a served url counts as loaded at once", find: "served.set(frame, { url: handed.url, loaded: false });", to: "served.set(frame, { url: handed.url, loaded: true });" },
  { id: "F13", file: CF, tests: T_FRAME, why: "no reload hand-over", find: "    hand(frame, html);\n  });\n}", to: "  });\n}" },
  { id: "F14", file: CF, tests: T_FRAME, why: "retry never counts up", find: "hand(frame, html, attempt + 1, own)", to: "hand(frame, html, attempt, own)" },
  { id: "F15", file: CF, tests: T_FRAME, why: "generation not recorded", find: "  generation.set(frame, own);\n", to: "" },
  { id: "F16", file: CF, tests: T_FRAME, why: "unbound reason lost", find: 'resolve(null, "連線中斷")', to: "resolve(null)" },
  { id: "F17", file: CF, tests: T_FRAME, why: "size reason: floor instead of ceil", find: "Math.ceil(html.length / 1000)", to: "Math.floor(html.length / 1000)" },
  { id: "F18", file: CF, tests: T_FRAME, why: "note lacks its words", find: "<b>卡片載入失敗</b>", to: "<b></b>" },
  { id: "F19", file: CF, tests: T_FRAME, why: "main's null answer reason lost", find: 'why: why ?? "主程式沒有提供頁面"', to: 'why: why ?? ""' },
  { id: "F20", file: CF, tests: T_FRAME, why: "refused hand-over not reported as a failure (no why)", find: "resolve({ why: `送不出去", to: "resolve({ url: \"\", why: `送不出去" },
  { id: "P1", file: CP, tests: T_FRAME, why: "add does not touch a known page", find: "      this.touch(known);\n      return known;", to: "      return known;" },
  { id: "P2", file: CP, tests: T_FRAME, why: "get does not touch", find: "    if (page) this.touch(token);", to: "" },
  { id: "P3", file: CP, tests: T_FRAME, why: "known token used without has() (guard redundant with drop?)", find: "if (known !== undefined && this.pages.has(known))", to: "if (known !== undefined)" },
  { id: "P4", file: CP, tests: T_FRAME, why: "drop keeps the content→token entry (leak)", find: "if (key !== undefined && this.tokens.get(key) === token) this.tokens.delete(key);", to: "" },
  { id: "P5", file: CP, tests: T_FRAME, why: "page kind not in the key (panel)", find: '${panel ? "p" : "-"}', to: "-" },
  { id: "P6", file: CP, tests: T_FRAME, why: "page kind not in the key (markdown)", find: '${markdown ? "m" : "-"}', to: "-" },
  { id: "P7", file: CP, tests: T_FRAME, why: "count limit off by one", find: "this.pages.size > this.limit ||", to: "this.pages.size >= this.limit ||" },
  { id: "P8", file: CP, tests: T_FRAME, why: "no character budget", find: "(this.chars > this.maxChars && this.pages.size > 1)", to: "false" },
  { id: "P9", file: CP, tests: T_FRAME, why: "the newest page may be evicted by the budget", find: "this.chars > this.maxChars && this.pages.size > 1", to: "this.chars > this.maxChars" },
  { id: "P10", file: CP, tests: T_FRAME, why: "dropped pages stay counted", find: "    this.chars -= this.pages.get(token)?.html.length ?? 0;\n", to: "" },
  { id: "P11", file: CP, tests: T_FRAME, why: "budget counts the page twice", find: "this.chars += kept.length;", to: "this.chars += kept.length * 2;" },
  { id: "P12", file: CP, tests: T_FRAME, why: "stored() not applied", find: "const kept = stored(html);", to: "const kept = html;" },
  { id: "W1", file: WIRE, tests: T_FRAME, why: "no character cap on a page", find: "value.html.length<=PAGE_HTML_LIMIT", to: "true" },
  { id: "W2", file: WIRE, tests: T_FRAME, why: "cap back to 200 000", find: "const PAGE_HTML_LIMIT=1_000_000;", to: "const PAGE_HTML_LIMIT=200_000;" },
  { id: "W3", file: WIRE, tests: T_FRAME, why: "cap one over", find: "const PAGE_HTML_LIMIT=1_000_000;", to: "const PAGE_HTML_LIMIT=1_000_001;" },
  { id: "V1", file: CV, tests: T_VALID, why: "meter kind unknown", find: '"grouped", "meter"]', to: '"grouped"]' },
  { id: "V2", file: CV, tests: T_VALID, why: "five lines allowed", find: "if (series.length > 4)", to: "if (series.length > 5)" },
  { id: "V3", file: CV, tests: T_VALID, why: "null values rejected", find: "if (values[i] != null) { const wrong", to: "{ const wrong" },
  { id: "V4", file: CV, tests: T_VALID, why: "all-null line allowed", find: "      if (values.every((value) => value == null))", to: "      if (false as boolean)" },
  { id: "V5", file: CV, tests: T_VALID, why: "line values must be >= 0 again", find: "const wrong = signedNumber(values[i], `${path}.values[${i}]`)", to: "const wrong = plainNumber(values[i], `${path}.values[${i}]`)" },
  { id: "V6", file: CV, tests: T_VALID, why: "refs not checked", find: "    if (chart.refs != null) {", to: "    if (false as boolean) {" },
  { id: "V7", file: CV, tests: T_VALID, why: "a numeric ref not accepted", find: "if (typeof one === \"number\") { const wrong = signedNumber(one, path); if (wrong) return wrong; continue; }", to: "" },
  { id: "V8", file: CV, tests: T_VALID, why: "numeric ref not checked", find: "if (typeof one === \"number\") { const wrong = signedNumber(one, path); if (wrong) return wrong; continue; }", to: "if (typeof one === \"number\") continue;" },
  { id: "V9", file: CV, tests: T_VALID, why: "ref.value may be anything", find: "const wrong = signedNumber(one.value, `${path}.value`);\n      if (wrong) return wrong;", to: "" },
  { id: "V10", file: CV, tests: T_VALID, why: "signedNumber accepts non-finite (JSON never holds one: expected equivalent)", find: "typeof value !== \"number\" || !Number.isFinite(value) ?", to: "typeof value !== \"number\" ?" },
  { id: "A1", file: ABOUT, tests: T_BLOCKS, why: "catalog line 40 characters longer (over 650)", find: "Show it with `<show name=\"inline-chart\">JSON</show>`.", to: "Show it with `<show name=\"inline-chart\">JSON</show>`. 0123456789012345678901234567890123456789" },
];

function run(tag: string, files: string[]): { failed: Set<string>; total: number; passed: number; err: string } {
  const out = path.join(os.tmpdir(), `mut-${tag}-${process.pid}.json`);
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("VITEST") || k.startsWith("BOTLING_") || k === "NODE_OPTIONS") delete env[k];
  const r = spawnSync("npx", ["vitest", "run", ...files, "--reporter=json", `--outputFile.json=${out}`], { cwd: desktop, env, encoding: "utf8", timeout: 240_000 });
  const failed = new Set<string>();
  let total = 0, passed = 0, err = "";
  try {
    const j = JSON.parse(fs.readFileSync(out, "utf8"));
    for (const f of j.testResults ?? []) {
      if (f.status === "failed" && !(f.assertionResults ?? []).length) failed.add(`${path.basename(f.name)} :: (file failed) ${String(f.message ?? "").slice(0, 200)}`);
      for (const a of f.assertionResults ?? []) {
        total++;
        if (a.status === "failed") failed.add(`${path.basename(f.name)} :: ${a.fullName}`);
        else if (a.status === "passed") passed++;
      }
    }
  } catch (e) {
    err = `no json (exit ${r.status}): ${String(r.stderr).slice(-400)} ${String(r.stdout).slice(-400)}`;
  }
  try { fs.unlinkSync(out); } catch {}
  return { failed, total, passed, err };
}

it("mutation batch", () => {
  const lines: string[] = [];
  const base = run("base", [...T_FRAME, ...T_VALID, ...T_BLOCKS]);
  lines.push(`BASELINE: ${base.passed}/${base.total} passed; failing: ${base.failed.size}${base.err ? " ERR " + base.err : ""}`);
  for (const f of base.failed) lines.push(`  baseline FAIL ${f}`);
  const survivors: string[] = [];
  if (!base.failed.size && !base.err) {
    for (const m of MUTANTS) {
      const file = path.join(desktop, m.file);
      const orig = fs.readFileSync(file, "utf8");
      const n = orig.split(m.find).length - 1;
      if (n !== 1) { lines.push(`${m.id}: NOT APPLIED (found ${n}x) ${m.why}`); survivors.push(`${m.id} not applied`); continue; }
      fs.writeFileSync(file, orig.replace(m.find, () => m.to));
      let r;
      try { r = run(m.id, m.tests); } finally { fs.writeFileSync(file, orig); }
      const verdict = r.err ? `ERROR ${r.err}` : r.failed.size ? `killed by ${r.failed.size}: ${[...r.failed][0]}` : "SURVIVED";
      lines.push(`${m.id}: ${verdict} | ${m.why}`);
      if (verdict === "SURVIVED" || r.err) survivors.push(`${m.id} ${m.why}`);
    }
  }
  const summary = lines.join("\n");
  console.log("\n===== MUTATION BATCH =====\n" + summary + "\n===== END =====");
  expect(survivors, summary).toEqual([]);
}, 3_000_000);
