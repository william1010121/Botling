#!/usr/bin/env node
// Trigger bench runner (docs: README.md): the cases through `claude -p` with no tools, once per run and prompt variant, scored by score.mjs.
//
//   node bench/prompt/run.mjs [--cases cases.json] [--out <dir>] --variant live=<checkout> --variant main=<checkout>[@salt][+v2] [--engine claude|codex|agy] [--runs 3] [--model opus]
//        [--effort medium] [--concurrency 4] [--budget 50] [--idle 25] [--timeout 150] [--attempts 4] [--tools-note | --control] [--limit n] [--only id,id] [--data <server dir>] [--dry]
//
// A call is killed after --idle seconds without a streamed token (a stalled stream) or --timeout seconds in all, and tried again up to --attempts times.
// --cwd runs claude in that folder (default <out>/cwd, inside the repo when --out is: claude then tells the model its working folder and git status, and haiku talks about them).
// --html-tools gives the model Claude's html_preview and html_render as the variant's checkout describes them, answered by html-stub.mjs (no app, nothing drawn),
// so "when html_render is available" holds; a case with "graphic": true starts its turn with the app's visual-replies note. A reply's render calls
// are kept in the sample (renderCalls). --setting-sources (default user) picks the claude settings that apply; "project" leaves ~/.claude/CLAUDE.md out.
// --dump-texts <file> writes each variant's texts (and its graphic note, html tools and worker-note frame) and stops; --texts <file> runs on them
// without building (dump-prompt.mjs needs desktop/node_modules: build where they are, run claude where it is).
// --tools-note adds one line after the bot's instructions (TOOLS_NOTE): the run has no tools, answer from the chat; its samples are kept apart.
// --control is the other setting: no note at all, so the prompt alone decides what the model says. A reply that is a made-up tool call (the run has no tools) is asked again, up to --attempts (default 8 here), so every variant ends with about the same number of scored runs;
//   the asks are counted per variant (`toolRetries` in results.json and the report), and a case still answering with a tool call after the last try keeps it as a `toolAttempt`.
// A killed call's cost is not reported: the ledger counts it at the mean of the finished calls (lostCostOf). The model and effort are recorded in results.json and in each sample.
//
// --cases defaults to bench/prompt/data/cases.json and --out to bench/prompt/data/run1. The runs hold private chat text: an --out that git
// does not ignore is refused (private.mjs).
//
// Each variant is a checkout (a git worktree) whose own prompt code makes the system text of each case's bot through dump-prompt.mjs
// (the real `CoreSend.prompts()`), appended to the model's system prompt. A case's chat history goes in as a synthetic transcript
// that is resumed (and forked, so it is never changed): the model sees the earlier turns as its own. The message that began the turn is
// the prompt (a worker's note is framed as the app frames it, `<app_worker_note>`).
//
// `name=<checkout>+v2` asks the checkout for the v2 prompt layout (the same code as `+legacy`, the default); `live=<checkout> v2=<checkout>+v2` compares them.
//
// Samples are keyed by (prompt text, case, run, salt): two variants whose prompt for a bot is the same text share the samples, so the
// same text is never paid for twice; `@salt` on a variant makes independent samples of the same text (an A/A replicate, the noise floor).
// The runner writes <out>/samples.jsonl (one line per call, appended, so a rerun resumes) and <out>/ledger.json; it stops before a call
// that could take the spend over --budget. Cost is what `claude -p` reports (`total_cost_usd`).

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { aggregate, scoreReply, shapeOf } from "./score.mjs";
import { bundle, parseArgs as dumpArgs } from "../../desktop/scripts/dump-prompt.mjs";
import { DATA_DIR, assertPrivate } from "./private.mjs";

/** What a call that was killed is counted as in the ledger when nothing better is known (its real cost is not reported): by model, the dearest guess. */
const LOST_CALL = 0.08;
const LOST_CALL_HAIKU = 0.01;
/**
 * What a killed call is counted as: the mean of the calls of this run that finished (a killed call already paid for the prompt, the dearest part, and
 * little of the answer, so the mean errs high), and before three have finished a fixed guess by model.
 */
export function lostCostOf(finishedCosts, model) {
  const ok = finishedCosts.filter((c) => Number.isFinite(c) && c >= 0);
  if (ok.length >= 3) return ok.reduce((a, b) => a + b, 0) / ok.length;
  return /haiku/i.test(String(model)) ? LOST_CALL_HAIKU : LOST_CALL;
}
/** The one line the bench adds after the bot's own instructions when --tools-note is on: the run has no tools, so a model that reaches for them (haiku does, in most status cases) answers from the chat instead. The same for every variant. */
export const TOOLS_NOTE = "\n\n[Test harness: this session has no tools; nothing can be read or run. Answer from the conversation above and what you already know.]";
const sha = (s) => createHash("sha256").update(s).digest("hex");
/** Where a saved worker-note frame (--dump-texts) holds the note's own words. */
export const NOTE_SLOT = "@@BENCH_NOTE_MESSAGE@@";

/**
 * The ledger's guard: may one more call start? Only when the spend so far plus every call in flight and this one, each at 1.5 times the
 * dearest call yet, stays within the budget. Fails closed: a number that is not a finite, non-negative number (a `--budget abc`, a spend
 * that went NaN from an unreadable cost) refuses.
 */
export function mayStart({ spent, inflight, maxCost, budget }) {
  const ok = (n) => Number.isFinite(n) && n >= 0;
  if (![spent, inflight, maxCost, budget].every(ok)) return false;
  return spent + (inflight + 1) * maxCost * 1.5 <= budget;
}

/** What a finished call cost: the cost `claude` reported when it is a finite, non-negative number, else LOST_CALL (never a free call). */
export function costOf(parsed, fallback = LOST_CALL) {
  const c = parsed?.total_cost_usd;
  return typeof c === "number" && Number.isFinite(c) && c >= 0 ? c : fallback;
}

/** Chat messages as alternating user and assistant turns: neighbours of one role are joined, and the turns start with the user's. */
export function turnsOf(history, note) {
  const turns = [];
  for (const h of history) {
    const role = h.role === "assistant" ? "assistant" : "user";
    const text = h.kind === "note" ? note(h) : h.text;
    if (turns.length && turns[turns.length - 1].role === role) turns[turns.length - 1].text += `\n\n${text}`;
    else turns.push({ role, text });
  }
  while (turns.length && turns[0].role !== "user") turns.shift();
  while (turns.length && turns[turns.length - 1].role !== "assistant") turns.pop();
  return turns;
}

/** The claude project folder name of a working directory. */
export const slugOf = (cwd) => cwd.replace(/[/.]/g, "-");

/** Writes the transcript `claude --resume` reads; returns its session id. */
export function writeTranscript(cwd, turns, sid) {
  const dir = join(homedir(), ".claude", "projects", slugOf(cwd));
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  let parent = null;
  const lines = turns.map((t, i) => {
    const uuid = `${sid.slice(0, 24)}${String(i).padStart(12, "0")}`;
    const base = { parentUuid: parent, isSidechain: false, userType: "external", cwd, sessionId: sid, version: "2.1.328", gitBranch: "", type: t.role, uuid, timestamp: now };
    parent = uuid;
    if (t.role === "user") return JSON.stringify({ ...base, message: { role: "user", content: t.text } });
    return JSON.stringify({ ...base, message: { id: `msg_${uuid.slice(0, 20)}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: t.text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  });
  writeFileSync(join(dir, `${sid}.jsonl`), `${lines.join("\n")}\n`);
  return dir;
}

/**
 * One `claude -p` call. The output is stream-json (with partial messages), so every token the model streams is a sign of life: the call is killed when
 * nothing arrives for `idleMs` (a stalled stream, 2026-11-19: it stopped after the first thinking chunk) or when it has run `totalMs` in all.
 */
export function claude(args, cwd, { idleMs, totalMs }) {
  return new Promise((done) => {
    const child = spawn("claude", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "", finished = false, idle, total;
    const end = (r) => { if (finished) return; finished = true; clearTimeout(idle); clearTimeout(total); done({ ...r, out, err }); };
    const kill = (error) => { child.kill("SIGKILL"); end({ ok: false, error }); };
    const touch = () => { clearTimeout(idle); idle = setTimeout(() => kill(`idle for ${idleMs / 1000}s`), idleMs); };
    total = setTimeout(() => kill(`timeout after ${totalMs / 1000}s`), totalMs);
    touch();
    child.stdout.on("data", (d) => { out += d; touch(); });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => end({ ok: code === 0, error: code === 0 ? null : `exit ${code}` }));
    child.on("error", (e) => end({ ok: false, error: String(e) }));
  });
}

/** The result of a call: the `result` event of the stream (the last one), or, for an older plain `--output-format json` reply, the one JSON object. */
export function parseResult(out) {
  let last = null;
  for (const line of String(out).split("\n")) {
    if (!line.startsWith("{")) continue;
    try { const o = JSON.parse(line); if (o?.type === "result") last = o; } catch { /* a partial line */ }
  }
  if (last) return last;
  const i = out.indexOf("{"), j = out.lastIndexOf("}");
  if (i < 0 || j < i) return null;
  try { const o = JSON.parse(out.slice(i, j + 1)); return o?.type === "system" ? null : o; } catch { return null; }
}

export function parseVariants(list) {
  return list.map((v) => {
    const m = /^([^=]+)=([^@]+)(?:@(.+))?$/.exec(v);
    if (!m) throw new Error(`--variant wants name=checkout[@salt], not "${v}"`);
    // `checkout+v2` (or `+legacy`) asks that checkout for the v2 prompt layout (dump-prompt.mjs --layout): the same code, two prompts, so legacy and v2 compare in one run.
    const layout = /\+(legacy|v2)$/.exec(m[2]);
    return { name: m[1], root: resolve(layout ? m[2].slice(0, -layout[0].length) : m[2]), salt: m[3] ?? "", layout: layout ? layout[1] : null };
  });
}

/** The html_render calls of a call's stream (`--html-tools`): tool_use blocks of the assistant's messages, each counted once. */
export function renderCallsOf(out) {
  let n = 0;
  for (const line of String(out).split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const o = JSON.parse(line);
      if (o?.type === "assistant") n += (o.message?.content ?? []).filter((b) => b?.type === "tool_use" && /(^|__)html_render$/.test(b.name ?? "")).length;
    } catch { /* a partial line */ }
  }
  return n;
}

const WORKER_ID = "00000000-0000-4000-8000-000000000000";
/**
 * The message that began a case's turn, framed as the variant's app frames it: a user's words, a worker's interim note, or (kind "result")
 * a finished worker's <app_task_result> with the sentence the app puts after it; `before` is what the app put ahead of it (turn notes).
 */
export function saidOf(message, framing) {
  const { kind, text, name = "worker", before } = message;
  const said = kind === "note" ? framing.note({ id: WORKER_ID, run: 1, kind: "report", name, message: text, files: [] })
    : kind === "result" ? framing.report({ id: WORKER_ID, run: 1, engine: "claude", status: "completed", report: text })
      : text;
  return before ? `${before}\n\n${said}` : said;
}

/** The features of a sample, read again from its text with today's scorer (a scorer change then applies to the samples already paid for). */
const rescored = (s) => {
  if (typeof s.text !== "string") return s.features;
  const f = scoreReply(s.text);
  return s.renderCalls ? { ...f, renderCalls: s.renderCalls, shape: shapeOf({ ...f, renderCalls: s.renderCalls }) } : f;
};

function table(agg, title, engine = "claude") {
  const cols = engine === "codex"
    ? ["cases", "runs", "toolAttempts", "passPct", "showRecallPct", "showJsonPct", "falseShowPct", "falseCardPct", "choicesPct", "tablePct", "bulletsPct", "same3Pct", "langMatchPct", "artifactPct", "meanChars", "medianChars"]
    : engine === "agy"
      ? ["cases", "runs", "toolAttempts", "passPct", "falseCardPct", "falseShowPct", "choicesPct", "tablePct", "bulletsPct", "same3Pct", "langMatchPct", "artifactPct", "monitorPct", "meanChars", "medianChars"]
      : ["cases", "runs", "toolAttempts", "passPct", "cardRecallPct", "falseCardPct", "showPct", "choicesPct", "tablePct", "renderPct", "bulletsPct", "same3Pct", "langMatchPct", "meanChars", "medianChars"];
  const rows = [`### ${title}`, "", `| class | ${cols.join(" | ")} |`, `|---|${cols.map(() => "---").join("|")}|`];
  for (const [k, v] of Object.entries(agg)) rows.push(`| ${k} | ${cols.map((c) => v[c] ?? "–").join(" | ")} |`);
  return rows.join("\n");
}

async function main() {
  const args = process.argv.slice(2);
  const all = (name) => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));
  const opt = (name, def) => all(name)[0] ?? def;
  const casesFiles = all("cases").length ? all("cases") : [join(DATA_DIR, "cases.json")], outDir = opt("out", join(DATA_DIR, "run1"));
  if (!all("variant").length) { process.stderr.write("usage: run.mjs [--cases cases.json] [--out dir] --variant name=checkout[@salt] ... [--engine claude|codex|agy] [--runs 3] [--model opus] [--effort medium] [--concurrency 4] [--budget 50] [--idle 25] [--timeout 150] [--attempts 4] [--tools-note] [--cwd dir] [--limit n] [--only ids] [--data dir] [--dry]\n"); process.exit(2); }
  const engine = opt("engine", "claude");
  if (!["claude", "codex", "agy"].includes(engine)) { process.stderr.write(`--engine must be claude, codex or agy, not "${engine}"\n`); process.exit(2); }
  const runs = Number(opt("runs", 3)), model = opt("model", "opus"), effort = opt("effort", "medium");
  const concurrency = Number(opt("concurrency", 4)), budget = Number(opt("budget", 50)), idleMs = Number(opt("idle", 25)) * 1000, totalMs = Number(opt("timeout", 150)) * 1000, attempts = Number(opt("attempts", args.includes("--control") ? 8 : 4)), retryFailed = args.includes("--retry-failed");
  const dry = args.includes("--dry"), toolsNote = args.includes("--tools-note"), control = args.includes("--control"), htmlTools = args.includes("--html-tools");
  // --setting-sources: which claude settings apply (default "user", as before). "project" with the bench's own cwd leaves the user's
  // ~/.claude/CLAUDE.md out, as the app's heads do (--setting-sources project,local): a "reply in Chinese" there decides every language case.
  const settingSources = opt("setting-sources", "user");
  if (toolsNote && control) { process.stderr.write("--tools-note and --control are two different settings: pick one\n"); process.exit(2); }
  const only = opt("only") ? new Set(opt("only").split(",")) : null;
  const variants = parseVariants(all("variant"));
  let cases = casesFiles.flatMap((file) => JSON.parse(readFileSync(resolve(file), "utf8")).cases).filter((c) => !only || only.has(c.id));
  if (opt("limit")) cases = cases.slice(0, Number(opt("limit")));
  const out = resolve(outDir);
  assertPrivate(join(out, "samples.jsonl"));
  mkdirSync(out, { recursive: true });
  const cwd = opt("cwd") ? resolve(opt("cwd")) : join(out, "cwd"); // --cwd: a folder outside any repo, so the model is not told it sits in the bench's own checkout (its working folder and git status are part of what claude puts in its system text)
  mkdirSync(cwd, { recursive: true });
  const realCwd = realpathSync(cwd);
  const samplesFile = join(out, "samples.jsonl");
  const done = new Map(); // finished calls, and failed ones too (skipped on a rerun unless --retry-failed)
  if (existsSync(samplesFile)) for (const line of readFileSync(samplesFile, "utf8").split("\n")) if (line.trim()) { const s = JSON.parse(line); if (s.ok || !retryFailed) done.set(s.key, s); }

  // 1. The system text of every (variant, bot), from the variant's own prompt code.
  const data = opt("data");
  const texts = new Map(); // `${variant}|${botId}` -> { text, sha, framing }
  if (opt("texts")) {
    // --texts: the texts a --dump-texts run wrote (on a machine that has the dependencies to build them), with the graphic note,
    // the html tools and a worker note framed around a placeholder (NOTE_SLOT) instead of the framing functions.
    const saved = JSON.parse(readFileSync(resolve(opt("texts")), "utf8"));
    for (const v of variants) for (const botId of new Set(cases.map((c) => c.botId))) {
      const t = saved.variants?.[v.name]?.[botId];
      if (!t) throw new Error(`--texts has no text for ${v.name} / ${botId}`);
      const note = (n) => {
        if (typeof t.noteFrame !== "string" || !t.noteFrame.includes(NOTE_SLOT)) throw new Error(`--texts has no worker-note framing for ${v.name}`);
        return t.noteFrame.replace(NOTE_SLOT, () => n.message);
      };
      const report = (w) => {
        if (typeof t.reportFrame !== "string" || !t.reportFrame.includes(NOTE_SLOT)) throw new Error(`--texts has no worker-report framing for ${v.name}`);
        return t.reportFrame.replace(NOTE_SLOT, () => w.report);
      };
      texts.set(`${v.name}|${botId}`, { text: t.text, sha: sha(t.text).slice(0, 16), framing: { graphicNote: t.graphicNote, htmlTools: t.htmlTools, note, report } });
    }
  } else {
    for (const v of variants) {
      const built = await bundle(v.root);
      try {
        const framing = built.module.framing();
        for (const botId of [...new Set(cases.map((c) => c.botId))]) {
          const o = { ...dumpArgs([botId, "--engine", engine, ...(data ? ["--data", data] : []), "--root", v.root, ...(v.layout ? ["--layout", v.layout] : [])]), mode: "json" };
          const r = await built.module.run(o);
          if (r.error) throw new Error(`${v.name}: bot ${botId}: ${r.error}`);
          texts.set(`${v.name}|${botId}`, { text: r.prompts.system, sha: sha(r.prompts.system).slice(0, 16), framing });
        }
      } finally { built.cleanup(); }
    }
  }
  if (opt("dump-texts")) {
    // --dump-texts: write the texts (and the graphic note and html tools of each variant) for a --texts run elsewhere, and stop.
    const file = assertPrivate(resolve(opt("dump-texts")));
    const variantsOut = {};
    for (const [key, t] of texts) {
      const [name, botId] = key.split("|");
      const noteFrame = t.framing.note({ id: "00000000-0000-4000-8000-000000000000", run: 1, kind: "report", name: "worker", message: NOTE_SLOT, files: [] });
      (variantsOut[name] ??= {})[botId] = { text: t.text, graphicNote: t.framing.graphicNote ?? null, htmlTools: t.framing.htmlTools ?? null, noteFrame, reportFrame: t.framing.report({ id: WORKER_ID, run: 1, engine: "claude", status: "completed", report: NOTE_SLOT }) };
    }
    writeFileSync(file, JSON.stringify({ variants: variantsOut }, null, 1));
    process.stdout.write(`wrote ${texts.size} texts to ${file}\n`);
    return;
  }
  // --html-tools: Claude's html_preview and html_render as the variant's checkout describes them, served by a stand-in (html-stub.mjs).
  const mcpOf = new Map();
  if (htmlTools) for (const v of variants) {
    const tools = texts.get(`${v.name}|${cases[0].botId}`).framing.htmlTools;
    if (!tools?.length) throw new Error(`${v.name}: its checkout gives no html tools`);
    const toolsFile = join(out, `html-tools-${v.name}.json`), config = join(out, `mcp-${v.name}.json`);
    writeFileSync(toolsFile, JSON.stringify(tools));
    const stub = join(fileURLToPath(new URL(".", import.meta.url)), "html-stub.mjs");
    writeFileSync(config, JSON.stringify({ mcpServers: { botling: { type: "stdio", command: process.execPath, args: [stub, toolsFile] } } }));
    mcpOf.set(v.name, { config, sha: sha(JSON.stringify(tools)).slice(0, 12) });
  }

  // 2. The jobs: one per (prompt text, case, run, salt); variants with the same text share them.
  const jobs = new Map();
  const plan = [];
  for (const v of variants) for (const c of cases) {
    const t = texts.get(`${v.name}|${c.botId}`);
    for (let run = 0; run < runs; run++) {
      const mcp = mcpOf.get(v.name);
      const graphic = c.graphic ? `|graphic:${sha(t.framing.graphicNote ?? "").slice(0, 12)}` : "";
      const frame = c.message.kind === "result" ? `|frame:${sha(saidOf(c.message, t.framing)).slice(0, 12)}` : "";
      const key = sha(`${t.sha}|${c.id}|${run}|${v.salt}|${model}|${effort}${engine !== "claude" ? `|${engine}` : ""}${toolsNote ? `|note${c.harnessNote ? `:${sha(c.harnessNote).slice(0, 12)}` : ""}` : ""}${control ? "|ctl" : ""}${opt("cwd") ? "|cwd" : ""}${mcp ? `|html:${mcp.sha}` : ""}${graphic}${frame}${settingSources !== "user" ? `|ss:${settingSources}` : ""}`).slice(0, 20);
      plan.push({ variant: v.name, caseId: c.id, run, key });
      if (!jobs.has(key)) jobs.set(key, { key, c, run, system: toolsNote ? t.text + (c.harnessNote ? `\n\n${c.harnessNote}` : TOOLS_NOTE) : t.text, promptSha: t.sha, framing: t.framing, mcp });
    }
  }
  // Ordered by case and run, not by variant, so a run stopped at the budget has every variant for the cases it reached.
  const todo = [...jobs.values()].filter((j) => !done.has(j.key)).sort((a, b) => (a.run - b.run) || (a.c.id < b.c.id ? -1 : 1));
  const spent0 = [...done.values()].reduce((a, s) => a + (s.cost ?? 0) + (s.lostEstimate ?? 0), 0);
  process.stdout.write(`engine ${engine}; variants ${variants.map((v) => v.name).join(", ")}; ${cases.length} cases x ${runs} runs; ${jobs.size} distinct calls (${plan.length} before sharing), ${done.size} done, ${todo.length} to do; spent so far $${spent0.toFixed(2)} of $${budget}\n`);
  for (const v of variants) process.stdout.write(`  ${v.name}: ${[...new Set(cases.map((c) => texts.get(`${v.name}|${c.botId}`).sha))].length} distinct prompts, e.g. ${texts.get(`${v.name}|${cases[0].botId}`).sha}\n`);
  if (dry) { process.stdout.write(`dry run: estimated $${(todo.length * (/haiku/i.test(model) ? 0.012 : 0.04)).toFixed(2)} more\n`); return; }

  // 3. The calls, with a ledger: no call starts when the spend so far plus every call in flight (at the dearest call yet) could pass the budget.
  const transcripts = new Map();
  const sessionOf = (c, framing) => {
    if (transcripts.has(c.id)) return transcripts.get(c.id);
    const turns = turnsOf(c.history, (h) => framing.note({ id: "00000000-0000-4000-8000-000000000000", run: 1, kind: "report", name: h.name ?? "worker", message: h.text, files: [] }));
    let sid = null;
    if (turns.length) { sid = createHash("sha1").update(`m0:${c.id}`).digest("hex"); sid = `${sid.slice(0, 8)}-${sid.slice(8, 12)}-4${sid.slice(13, 16)}-8${sid.slice(17, 20)}-${sid.slice(20, 32)}`; writeTranscript(realCwd, turns, sid); }
    transcripts.set(c.id, sid);
    return sid;
  };
  // The dearest call so far also counts across reruns, so a rerun near the budget does not start on the 0.06 guess.
  let spent = spent0, inflight = 0, maxCost = [...done.values()].reduce((a, s) => Math.max(a, Number.isFinite(s.cost) ? s.cost : 0), 0.06), stopped = false, next = 0, finished = 0;
  const finishedCosts = [...done.values()].filter((x) => x.ok && x.model === model && Number.isFinite(x.cost)).map((x) => x.cost);
  const log = (s) => process.stdout.write(`${s}\n`);
  const worker = async () => {
    while (!stopped) {
      const job = todo[next++];
      if (!job) return;
      if (!mayStart({ spent, inflight, maxCost, budget })) { stopped = true; log(`budget: stopping before $${budget} (spent $${spent.toFixed(2)}, ${inflight} in flight)`); return; }
      inflight++;
      const { c, framing } = job;
      const sid = sessionOf(c, framing);
      const said = saidOf(c.message, framing);
      // A case of a user who turned on visual replies: the turn starts with the app's note, as bot/delivery.ts writes it.
      const prompt = c.graphic ? `${framing.graphicNote}\n\n${said}` : said;
      const base = ["-p", "--model", model, "--effort", effort, "--tools", "", "--append-system-prompt", job.system, "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--setting-sources", settingSources, "--strict-mcp-config", "--disable-slash-commands",
        ...(job.mcp ? ["--mcp-config", job.mcp.config, "--allowedTools", "mcp__botling__html_preview,mcp__botling__html_render"] : [])];
      const argv = sid ? [...base, "--resume", sid, "--fork-session", prompt] : [...base, prompt];
      let sample = null;
      let lost = 0, toolRetries = 0;
      for (let attempt = 0; attempt < attempts && !sample; attempt++) {
        const t0 = Date.now();
        const r = await claude(argv, cwd, { idleMs, totalMs });
        const parsed = r.ok ? parseResult(r.out) : null;
        if (parsed && typeof parsed.result === "string" && !parsed.is_error) {
          const cost = costOf(parsed);
          spent += cost; maxCost = Math.max(maxCost, cost); finishedCosts.push(cost);
          // The control: a made-up tool call is no answer to score; ask again (the cost stays in the sample's `lostEstimate`, so a rerun counts it).
          if (control && attempt < attempts - 1 && scoreReply(parsed.result).toolAttempt) { toolRetries++; lost += cost; continue; }
          const renderCalls = job.mcp ? renderCallsOf(r.out) : 0;
          sample = { key: job.key, ok: true, model, caseId: c.id, run: job.run, promptSha: job.promptSha, text: parsed.result, cost, ms: Date.now() - t0, features: scoreReply(parsed.result), usage: parsed.usage ?? null, ...(renderCalls ? { renderCalls } : {}) };
        } else {
          // A killed call reports no cost: it is counted at the mean of the finished calls (lostCostOf) so the ledger errs on the high side.
          const cost = costOf(parsed, lostCostOf(finishedCosts, model)); spent += cost; lost += cost; // kept in the sample's lostEstimate, so a rerun counts it too
          log(`  retry ${c.id}#${job.run} attempt ${attempt + 1}: ${r.error ?? parsed?.subtype ?? "no result"} ${r.err.slice(0, 120).replace(/\s+/g, " ")}`);
        }
      }
      inflight--;
      if (!sample) sample = { key: job.key, ok: false, model, caseId: c.id, run: job.run, promptSha: job.promptSha, cost: 0, lostEstimate: lost };
      else { if (lost) sample.lostEstimate = lost; if (toolRetries) sample.toolRetries = toolRetries; }
      { appendFileSync(samplesFile, `${JSON.stringify(sample)}\n`); done.set(job.key, sample); }
      finished++;
      if (finished % 10 === 0 || !sample.ok) log(`  ${finished}/${todo.length} calls, spent $${spent.toFixed(2)}`);
    }
  };
  // The transcripts made here hold chat text: they are deleted at the end, and when a worker fails too.
  try { await Promise.all(Array.from({ length: concurrency }, worker)); } finally { rmSync(join(homedir(), ".claude", "projects", slugOf(realCwd)), { recursive: true, force: true }); }
  writeFileSync(join(out, "ledger.json"), JSON.stringify({ engine, budget, spent: Number(spent.toFixed(4)), calls: done.size, stopped, maxCallCost: maxCost, model, effort }, null, 1));

  // 4. The report.
  const byCase = new Map(cases.map((c) => [c.id, c]));
  const botIds = [...new Set(cases.map((c) => c.botId))];
  const sections = [`# Trigger bench: ${new Date().toISOString().slice(0, 10)}`, "", `${engine !== "claude" ? `engine ${engine}, ` : ""}model ${model}, effort ${effort}, ${runs} runs a case, tools off${control ? ", control (no harness note)" : toolsNote ? ", with the no-tools note" : ""}. Spend $${spent.toFixed(2)} of $${budget}${stopped ? " (stopped at the budget: incomplete)" : ""}.`, ""];
  const failed = new Map();
  for (const p of plan) if (done.has(p.key) && !done.get(p.key).ok) failed.set(p.caseId, (failed.get(p.caseId) ?? 0) + 1);
  if (failed.size) sections.push(`Calls that stalled or timed out (${attempts} tries each, idle ${idleMs / 1000}s / ${totalMs / 1000}s in all, then skipped): ${[...failed].map(([id, n]) => `${id} x${n}`).join(", ")}`, "");
  const results = { engine, model, effort, runs, toolsNote, control, ledger: { budget, spent, stopped }, failed: Object.fromEntries(failed), variants: {} };
  for (const v of variants) {
    const records = plan.filter((p) => p.variant === v.name && done.get(p.key)?.ok).map((p) => ({ class: byCase.get(p.caseId).class, caseId: p.caseId, botId: byCase.get(p.caseId).botId, expect: byCase.get(p.caseId).expect, features: rescored(done.get(p.key)) }));
    const agg = aggregate(records, engine);
    const byBot = {};
    if (botIds.length > 1 && botIds.length <= 4) {
      for (const bid of botIds) {
        const botRecs = records.filter((r) => r.botId === bid);
        byBot[bid] = {
          ...(aggregate(botRecs, engine).ALL ?? {}),
          toolRetries: plan.filter((p) => p.variant === v.name && byCase.get(p.caseId).botId === bid).reduce((n, p) => n + (done.get(p.key)?.toolRetries ?? 0), 0),
        };
      }
    }
    const perCase = {};
    for (const p of plan) if (p.variant === v.name && done.get(p.key)?.ok) (perCase[p.caseId] ??= []).push(rescored(done.get(p.key)).shape);
    results.variants[v.name] = { toolRetries: plan.filter((p) => p.variant === v.name).reduce((n, p) => n + (done.get(p.key)?.toolRetries ?? 0), 0), prompts: [...new Set(cases.map((c) => texts.get(`${v.name}|${c.botId}`).sha))].length, aggregate: agg, ...(Object.keys(byBot).length ? { byBot } : {}), perCase };
    sections.push(table(agg, `${v.name} (${v.root})`, engine), ...(Object.keys(byBot).length ? ["", table(byBot, `${v.name} by bot`, engine)] : []), ...(control ? [`${v.name}: ${results.variants[v.name].toolRetries} replies that were a made-up tool call were asked again.`, ""] : []));
  }
  // Cases whose most common shape differs between the first variant and each other one (with the same text the samples are shared, so none).
  const names = Object.keys(results.variants);
  const major = (shapes = []) => { const n = {}; for (const x of shapes) n[x] = (n[x] ?? 0) + 1; return Object.entries(n).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "–"; };
  for (const other of names.slice(1)) {
    const diff = cases.filter((c) => major(results.variants[names[0]].perCase[c.id]) !== major(results.variants[other].perCase[c.id]));
    sections.push(`Cases whose majority shape differs, ${names[0]} vs ${other}: ${diff.length ? diff.map((c) => `${c.id} (${results.variants[names[0]].perCase[c.id]?.join("/")} vs ${results.variants[other].perCase[c.id]?.join("/")})`).join("; ") : "none"}`, "");
  }
  writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 1));
  writeFileSync(join(out, "report.md"), `${sections.join("\n")}\n`);
  log(sections.join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
