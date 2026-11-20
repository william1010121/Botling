#!/usr/bin/env node
// dump-prompt.mjs: print the exact system text Botling gives a bot, through the real `CoreSend.prompts()`
// (desktop/src/core/server/send.ts), plus a manifest (blocks and sizes).
//
//   node desktop/scripts/dump-prompt.mjs <bot> [--engine claude|codex|agy]   manifest, a line, then the system text
//   node desktop/scripts/dump-prompt.mjs <bot> --text                         the system text only, byte for byte
//   node desktop/scripts/dump-prompt.mjs <bot> --manifest                     the manifest only
//   node desktop/scripts/dump-prompt.mjs <bot> --json                         everything as JSON (system, wake, tidy, handoff,
//                                                                              resume, codexWorkerSystem, headsRule, manifest)
//   node desktop/scripts/dump-prompt.mjs --list                               the bots of the data folder
//
//   <bot>             a bot's name (case-insensitive), an id or an id prefix, "main" (the main bot) or "maintainer"
//   --engine          claude (default), codex or agy
//   --data <dir>      the server data folder (default: this Mac's "Botling 3/server"; settings.json, projects.json and
//                     plugins.json are read from it, nothing is written)
//   --root <dir>      the checkout whose source builds the text (default: this one); `--root <worktree of 355b0149f^>` gives
//                     that commit's prompt. Dependencies come from this checkout's desktop/node_modules.
//   --language <en|zh-Hant>   override the app language (default: settings.json's, else the system's, as the app does)
//   --worktree <dir>  the app worktree the session starts in (adds the worktree line)
//   --app <path>      the app binary named in the report command (default: ~/Applications/Botling 3.app, when it is there)
//   --no-plugins      leave plugin prompt sections out
//   --layout <legacy|v2>   the prompt layout (default: settings.json `promptLayout`, else the BOTLING_PROMPT_LAYOUT environment variable, else legacy). `v2` asks for the v2 layout
//                     for this bot whatever the settings say, and turns the inline block guidance on (v2 writes Claude heads with app workers,
//                     including project heads, own bots, sub bots, the main bot, and Maintainer, as well as Codex/Antigravity project/own/sub heads
//                     and M6 worker/card-worker/editor/summarizer roles; non-Claude main/Maintainer and native/onRequest Claude bots still get legacy).
//                     A v2 text is reported with the size of each section.
//
// Read only. The text is made by bundling the checkout's own TypeScript with esbuild into a temp folder (removed at the
// end) and calling `CoreSend.prompts()` on a stub host that has only what `prompts()` reads: the options, the profiles
// and the enabled built-in plugins' prompt sections. Nothing under the data folder is written: the guide link the live
// app re-points is not made here (the path is the same one the app gives bots).
// Exit codes: 0 ok, 1 bot not found or ambiguous, 2 bad arguments, 3 build failure.

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const DESKTOP = resolve(HERE, "..");
const DEFAULT_DATA = join(homedir(), "Library", "Application Support", "Botling 3", "server");
const DEFAULT_APP = join(homedir(), "Applications", "Botling 3.app", "Contents", "MacOS", "Botling 3");

class Usage extends Error {}

export function parseArgs(argv) {
  const opts = { bot: null, role: "head", engine: "claude", specLocked: false, data: DEFAULT_DATA, root: resolve(DESKTOP, ".."), language: null, worktree: null, app: null, plugins: true, mode: "both", list: false, layout: process.env.BOTLING_PROMPT_LAYOUT || null };
  const value = (i, flag) => { if (i + 1 >= argv.length) throw new Usage(`${flag} needs a value`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--role") { opts.role = value(i++, a); if (!["head", "worker", "card-worker", "editor", "summarizer"].includes(opts.role)) throw new Usage(`--role must be head, worker, card-worker, editor or summarizer, not "${opts.role}"`); }
    else if (a === "--spec-locked") opts.specLocked = true;
    else if (a === "--engine") { opts.engine = value(i++, a); if (!["claude", "codex", "agy"].includes(opts.engine)) throw new Usage(`--engine must be claude, codex or agy, not "${opts.engine}"`); }
    else if (a === "--data") opts.data = resolve(value(i++, a));
    else if (a === "--root") opts.root = resolve(value(i++, a));
    else if (a === "--language") { opts.language = value(i++, a); if (!["en", "zh-Hant"].includes(opts.language)) throw new Usage('--language must be en or zh-Hant'); }
    else if (a === "--worktree") opts.worktree = resolve(value(i++, a));
    else if (a === "--app") opts.app = resolve(value(i++, a));
    else if (a === "--no-plugins") opts.plugins = false;
    else if (a === "--layout") { opts.layout = value(i++, a); }
    else if (a === "--text") opts.mode = "text";
    else if (a === "--manifest") opts.mode = "manifest";
    else if (a === "--json") opts.mode = "json";
    else if (a === "--list") opts.list = true;
    else if (a.startsWith("--")) throw new Usage(`unknown option ${a}`);
    else if (opts.bot === null) opts.bot = a;
    else throw new Usage(`unexpected argument ${a}`);
  }
  if (opts.layout !== null && !["legacy", "v2"].includes(opts.layout)) throw new Usage(`--layout (or BOTLING_PROMPT_LAYOUT) must be legacy or v2, not "${opts.layout}"`);
  if (!opts.list && opts.bot === null && opts.role !== "editor" && opts.role !== "summarizer") throw new Usage("which bot? (a name, an id, \"main\" or \"maintainer\"; --list shows them)");
  return opts;
}

const V2_SECTION_NAMES = ["role", "invariants", "reply", "work", "state", "actions", "engine", "bot"];
/** The sections of a v2 text (`<role>…</role>` …) with the characters inside each, or null for a text without them (the legacy layout). Pure. */
export function sectionsOf(text) {
  const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
  const body = fm ? text.slice(fm[0].length) : text;
  const sections = [];
  let at = 0;
  for (const name of V2_SECTION_NAMES) {
    const open = `<${name}>\n`, close = `\n</${name}>`;
    if (!body.startsWith(open, at)) { if (sections.length === 0) return null; continue; }
    const end = body.indexOf(close, at + open.length);
    if (end < 0) return null;
    sections.push({ name, chars: end - at - open.length });
    at = end + close.length;
    if (body.startsWith("\n\n", at)) at += 2;
  }
  return sections.length ? sections : null;
}

/**
 * The manifest of a system text: its size, a hash, and its top-level blocks (a "- " line plus its indented continuation lines;
 * any other unindented line starts a block too), with each block's start offset, size and head. Pure: the same text gives the same manifest.
 */
export function manifestOf(text) {
  const blocks = [];
  let offset = 0, cur = null;
  for (const line of text.split("\n")) {
    const size = Buffer.byteLength(line, "utf8") + 1;
    const chars = line.length + 1;
    const continues = cur !== null && !line.startsWith("- ") && (line.startsWith("  ") || line === "");
    if (!continues) { cur = { index: blocks.length, start: offset, chars: 0, bytes: 0, head: line.slice(0, 100) }; blocks.push(cur); }
    cur.chars += chars; cur.bytes += size; offset += chars;
  }
  // The split adds one newline after the last line, which the text may not have.
  if (blocks.length && !text.endsWith("\n")) { const last = blocks[blocks.length - 1]; last.chars -= 1; last.bytes -= 1; }
  return {
    chars: text.length,
    bytes: Buffer.byteLength(text, "utf8"),
    lines: text.split("\n").length,
    approxTokens: Math.round(text.length / 4),
    sha256: createHash("sha256").update(text).digest("hex").slice(0, 12),
    blocks,
  };
}

function entrySource(root) {
  const core = (p) => JSON.stringify(join(root, "desktop", "src", "core", p));
  return `
import { CoreSend } from ${core("server/send")};
import { loadProjects, mainProfile, projectProfile } from ${core("store/workspace")};
import { maintainerProfile } from ${core("maintainer")};
import { componentEditorAgent, maintainerInstructions, maintainerVisualToolRules } from ${core("maintainer-text")};
import { composeClaudeWorker, composeSummarizer } from ${core("prompt-arch")};
import { promptLayoutFor } from ${core("prompt-layout")};
import { cardSystemRules } from ${core("worker-cards")};
import { siteToolsFolder } from ${core("site-tools-guard")};
import { DEFAULT_ORCHESTRATION_RULES } from ${core("orchestration/default-rules")};
import { MAIN_BOT_ID, MAINTAINER_ID } from ${core("store/records")};
import { NOTE_TAIL, REPORT_TAIL, workerNoteText, workerReportText } from ${core("worker-core/report")};
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, relative } from "node:path";

export function framing() { return { noteTail: NOTE_TAIL, reportTail: REPORT_TAIL.none, note: (n) => workerNoteText(n), report: (w) => workerReportText(w, REPORT_TAIL.none) }; }

export function profilesOf(dataDir) {
  // Not loadProfiles: it makes the main bot folder (mkdirSync), and this tool only reads. The same list, without that call.
  const loaded = { profiles: [mainProfile(dataDir), ...loadProjects(dataDir).projects.map((project) => projectProfile(dataDir, project))] };
  const checkCommand = null, shotCommand = null;
  const maintainer = maintainerProfile(dataDir, maintainerInstructions(join(dataDir, "plugins"), checkCommand, shotCommand) + "\\n" + maintainerVisualToolRules(siteToolsFolder(dataDir, undefined)));
  return { all: [...loaded.profiles, maintainer], mainId: MAIN_BOT_ID, maintainerId: MAINTAINER_ID };
}

function readJson(file) { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } }

export async function run(o) {
  const { all } = profilesOf(o.data);
  if (o.list) return { bots: all.map((p) => ({ id: p.id, name: p.name, role: p.role, parent: p.parent ?? null, engineless: true })) };
  let profile = null;
  if (o.bot !== null) {
    const key = o.bot.toLowerCase();
    let hits = key === "main" ? all.filter((p) => p.role === "main") : key === "maintainer" ? all.filter((p) => p.id === MAINTAINER_ID) : all.filter((p) => p.name.toLowerCase() === key);
    if (!hits.length) hits = all.filter((p) => p.id.toLowerCase() === key);
    if (!hits.length) hits = all.filter((p) => p.id.toLowerCase().startsWith(key));
    if (hits.length !== 1) return { error: hits.length ? "ambiguous" : "not found", candidates: hits.map((p) => p.name + " (" + p.id.slice(0, 8) + ")") };
    profile = hits[0];
  }

  // The enabled built-in plugins' prompt slot lines (promptSlots; before prompt architecture M2 promptSections, which an older --root still reads) and commands, read from the checkout's own manifests.
  const builtIns = join(o.root, "desktop", "builtin-plugins");
  const disabled = new Set((readJson(join(o.data, "plugins.json")) || {}).disabled || []);
  const entries = [], slotEntries = [], commands = [];
  if (o.plugins && existsSync(builtIns)) {
    for (const name of readdirSync(builtIns).sort()) {
      if (disabled.has(name)) continue;
      const manifest = readJson(join(builtIns, name, "package.json"));
      const folder = join(builtIns, name), contributes = manifest?.ccb?.contributes ?? {};
      for (const s of contributes.promptSections ?? []) entries.push({ kind: "promptSection", plugin: name, id: s.id, text: s.text, after: s.after ?? "end", roles: s.roles ?? ["main", "manager", "bot"], ...(typeof s.command === "string" ? { command: s.command } : {}) });
      for (const s of contributes.promptSlots ?? []) slotEntries.push({ kind: "promptSlot", plugin: name, id: s.id, slot: s.slot, line: s.line, roles: s.roles ?? ["main", "manager", "bot"], ...(s.engines ? { engines: s.engines } : {}), ...(s.requires ? { requires: s.requires } : {}), ...(typeof s.skill === "string" ? { skill: s.skill } : {}), ...(typeof s.command === "string" ? { command: s.command } : {}) });
      for (const c of contributes.agentCommands ?? []) commands.push({ plugin: name, id: c.id, folder, script: join(folder, c.script), flag: c.flag, docs: c.docs == null ? null : join(folder, c.docs) });
    }
  }
  const app = o.app ?? (existsSync(${JSON.stringify(DEFAULT_APP)}) ? ${JSON.stringify(DEFAULT_APP)} : null);
  const quote = (t) => "'" + t.replaceAll("'", "'\\\\''") + "'";
  const runCommand = ({ script, flag }) => app ? "env -u ELECTRON_RUN_AS_NODE " + quote(app) + " " + flag : "node " + quote(script);
  const languages = process.env.BOTLING_LANGUAGES ? process.env.BOTLING_LANGUAGES.split(",").filter(Boolean) : undefined;
  const host = {
    maintainerId: MAINTAINER_ID,
    options: { dataDir: o.data, languages, plugins: existsSync(builtIns) ? { builtIns } : null, runCommand, pluginOverrides: null },
    profiles: all,
    plugins: { agentCommands: () => commands, promptSections: () => entries, promptSlots: () => slotEntries, registry: { plugin: () => undefined } },
  };
  class DumpSend extends CoreSend {
    // The live app re-points a link under <data>/plugin-guides here; this dump writes nothing and names the same path.
    commandGuide(c) { return join(o.data, "plugin-guides", c.plugin, relative(c.folder, c.docs)); }
    settings() {
      const s = super.settings();
      return o.language ? { ...s, language: o.language } : s;
    }
    // --layout v2 asks for the v2 layout for every bot (and the card guidance it is written for); legacy asks for none; otherwise settings.json's own.
    settingsFile() {
      const raw = super.settingsFile();
      if (o.layout === "v2") return { ...raw, promptLayout: { v2: "all" }, inlineBlockGuidance: raw?.inlineBlockGuidance === "off" ? "off" : "all" };
      if (o.layout === "legacy") { const { promptLayout, ...rest } = raw ?? {}; return rest; }
      return raw;
    }
  }
  const send = new DumpSend(host);
  // The rules plugin is asked off the turn in the app; here its answer is waited for, so the text is the one a later turn gets.
  await send.rulesBook.refresh();
  const role = o.role || "head";
  const emptyExtras = { codexWorkerSystem: "", headsRule: "", wake: "", tidy: "", handoff: "", resume: "" };
  let prompts;
  let botInfo;
  if (role === "head") {
    prompts = send.prompts(profile, o.engine, null, o.worktree);
    botInfo = { id: profile.id, name: profile.name, role: profile.role, parent: profile.parent ?? null, folder: profile.folder };
  } else if (role === "worker") {
    const layout = send.promptLayout(profile);
    const system = o.engine === "claude"
      ? composeClaudeWorker({ rules: send.orchestrationRules(), shotCommand: null, layout, coordinatorName: profile.name, workingFolder: o.worktree ?? profile.folder }).text
      : o.engine === "codex"
        ? send.codexWorkerPrompt(profile, o.worktree, o.specLocked === true)
        : send.agyWorkerPrompt(profile, o.worktree);
    prompts = { ...emptyExtras, system };
    botInfo = { id: profile.id, name: profile.name, role: "worker", parent: profile.parent ?? null, folder: profile.folder };
  } else if (role === "card-worker") {
    const layout = send.promptLayout(profile);
    prompts = { ...emptyExtras, system: cardSystemRules(join(profile.folder, ".bot", "card-scripts"), layout) };
    botInfo = { id: profile.id, name: profile.name, role: "card-worker", parent: profile.parent ?? null, folder: profile.folder };
  } else if (role === "editor") {
    const layout = promptLayoutFor(send.settingsFile(), join(o.data, "plugins"));
    prompts = { ...emptyExtras, system: componentEditorAgent("sonnet", layout) };
    botInfo = { id: "component-editor", name: "component-editor", role: "editor", parent: null, folder: join(o.data, "plugins") };
  } else {
    const layout = promptLayoutFor(send.settingsFile(), null);
    prompts = { ...emptyExtras, system: composeSummarizer({ language: send.language(), layout }).text };
    botInfo = { id: "catchup-summarizer", name: "catchup-summarizer", role: "summarizer", parent: null, folder: o.data };
  }
  const matchRole = profile ? profile.role : null;
  return {
    bot: botInfo,
    role,
    prompts,
    rules: send.orchestrationRules() === DEFAULT_ORCHESTRATION_RULES ? "core defaults" : "botling.orchestration rules.json",
    pluginSections: matchRole && role === "head" ? [
      ...entries.filter((e) => e.roles.includes(matchRole)).map((e) => ({ plugin: e.plugin, id: e.id, after: e.after, chars: e.text.length })),
      ...slotEntries.filter((e) => e.roles.includes(matchRole)).map((e) => ({ plugin: e.plugin, id: e.id, after: e.slot, chars: e.line.length })),
    ] : [],
    settings: send.settings(),
  };
}
`;
}

export async function bundle(root) {
  const require = createRequire(join(DESKTOP, "package.json"));
  const { build } = require("esbuild");
  const dir = mkdtempSync(join(tmpdir(), "dump-prompt-"));
  const outfile = join(dir, "entry.cjs");
  try {
    await build({
      stdin: { contents: entrySource(root), resolveDir: join(root, "desktop"), sourcefile: "dump-entry.ts", loader: "ts" },
      absWorkingDir: join(root, "desktop"), nodePaths: [join(DESKTOP, "node_modules")], preserveSymlinks: true,
      bundle: true, platform: "node", format: "cjs", target: "node22", logLevel: "silent", outfile,
      external: ["electron", "original-fs"],
    });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw Object.assign(new Error(`could not build ${root}'s prompt code: ${error.message ?? error}`), { code: 3 });
  }
  return { module: require(outfile), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Programmatic use (tests, the bench): `dumpPrompt({ bot, engine, data, root, ... })` gives `{ bot, prompts, manifest, ... }`. */
export async function dumpPrompt(options) {
  const baseArgs = options.role === "editor" || options.role === "summarizer" ? ["--role", options.role] : [options.bot ?? "x", "--role", options.role ?? "head"];
  const opts = { ...parseArgs([...baseArgs, "--engine", options.engine ?? "claude"]), ...options, mode: "json" };
  const built = await bundle(opts.root);
  try {
    const out = await built.module.run(opts);
    if (out.error || out.bots) return out;
    return { ...out, sections: sectionsOf(out.prompts.system), manifest: { system: manifestOf(out.prompts.system), extra: Object.fromEntries(["codexWorkerSystem", "headsRule", "wake", "tidy", "handoff", "resume"].map((k) => [k, out.prompts[k].length])) } };
  } finally { built.cleanup(); }
}

function report(out, opts) {
  const m = out.manifest.system;
  const lines = [];
  lines.push(`bot: ${out.bot.name} (${out.bot.id}) role=${out.bot.role}${out.bot.parent ? " sub bot of " + out.bot.parent : ""}`);
  lines.push(`engine: ${opts.engine}   checkout: ${opts.root}   rules: ${out.rules}   language: ${out.settings.language ?? "(system)"}`);
  lines.push(`system text: ${m.chars} chars, ${m.bytes} bytes, ${m.lines} lines, ~${m.approxTokens} tokens, sha256 ${m.sha256}, ${m.blocks.length} blocks`);
  if (out.sections) lines.push(`layout: v2, sections (chars): ${out.sections.map((s) => `${s.name} ${s.chars}`).join(", ")}`);
  else lines.push("layout: legacy");
  lines.push(`other texts (chars): ${Object.entries(out.manifest.extra).map(([k, v]) => `${k}=${v}`).join(" ")}`);
  lines.push(`plugin sections in it: ${out.pluginSections.length ? out.pluginSections.map((s) => `${s.id}(${s.after}, ${s.chars})`).join(", ") : "none"}`);
  lines.push("blocks (index  start  chars  head):");
  for (const b of m.blocks) lines.push(`  ${String(b.index).padStart(3)} ${String(b.start).padStart(6)} ${String(b.chars).padStart(6)}  ${b.head}`);
  return lines.join("\n");
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (error) {
    if (!(error instanceof Usage)) throw error;
    process.stderr.write(`dump-prompt: ${error.message}\n`);
    process.exit(2);
  }
  let out;
  try { out = await dumpPrompt(opts); } catch (error) {
    process.stderr.write(`dump-prompt: ${error.message}\n`);
    process.exit(error.code === 3 ? 3 : 2);
  }
  if (out.bots) { for (const b of out.bots) process.stdout.write(`${b.id}  ${b.role.padEnd(7)} ${b.name}${b.parent ? "  (sub bot)" : ""}\n`); return; }
  if (out.error) {
    process.stderr.write(`dump-prompt: "${opts.bot}" is ${out.error}${out.candidates.length ? ": " + out.candidates.join(", ") : ""}\n`);
    process.exit(1);
  }
  if (opts.mode === "text") process.stdout.write(out.prompts.system);
  else if (opts.mode === "manifest") process.stdout.write(report(out, opts) + "\n");
  else if (opts.mode === "json") process.stdout.write(JSON.stringify({ bot: out.bot, engine: opts.engine, rules: out.rules, layout: out.sections ? "v2" : "legacy", sections: out.sections, pluginSections: out.pluginSections, prompts: out.prompts, manifest: out.manifest }, null, 1) + "\n");
  else process.stdout.write(report(out, opts) + "\n" + "-".repeat(72) + "\n" + out.prompts.system + (out.prompts.system.endsWith("\n") ? "" : "\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
