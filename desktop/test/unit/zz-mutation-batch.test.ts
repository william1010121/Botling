// TEMPORARY (L-010 batch mutation check for the bot/skills-ui review; removed in the next commit).
// Copies the worktree, then for each mutant patches one src file in the copy, rebuilds out/ and runs vitest on that mutant's related files there.
// MUT_DRY=1: only counts that every patch finds its text exactly once (no copy, no run).
import { it } from "vitest";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const root = dirname(desktop);
const T = (name: string) => `test/unit/${name}.test.ts`;
const SV = T("skills-service"), ST = T("skills-settings"), CS = T("core-split-characterization");
const ALL = [SV, ST, CS];

const SS = "src/core/skills-service.ts";
const CK = "src/core/server/skills.ts";
const ES = "src/core/plugins/engine-skills.ts";
const BS = "src/core/server/bots.ts";
const UI = "src/renderer/SkillsSettings.tsx";
const BK = "src/renderer/BotSkills.tsx";
const BP = "src/renderer/BotPanelSettings.tsx";
const SM = "src/renderer/skills-model.ts";
const CT = "src/contract/skills.ts";
const CC = "src/contract/commands.ts";
const TCS = "test/unit/core-split-characterization.test.ts";

// [name, file, find, replace, related files]
const M: [string, string, string, string, string[]][] = [
  ["S1 a skill both added and removed stays added", SS, "add: added.filter((name) => !removed.includes(name)).slice(0, PENDING_MAX)", "add: added.slice(0, PENDING_MAX)", [SV]],
  ["S2 no 12-skill cap", SS, "if (current.length >= max) throw", "if (false) throw", [SV]],
  ["S3 setBotSkill takes a bad name", SS, "  if (!SPECIAL_SKILL_NAME.test(skill)) throw badName(skill);\n  if (!bot.id", "  if (!bot.id", [SV]],
  ["S4 setBotSkill takes a bad bot id", SS, "if (!bot.id || !BOT_ID.test(bot.id)) throw", "if (!bot.id) throw", [SV]],
  ["S5 own list read without hasOwn", SS, "const own = Object.hasOwn(table, bot.id) ? names(table[bot.id]) : [];", "const own = names(table[bot.id]);", [SV]],
  ["S6 markCommon shares what no folder has", SS, "if (!state.addable.includes(skill)) throw", "if (false) throw", [SV]],
  ["S7 no 200-edit cap", SS, "if (add.length > PENDING_MAX || remove.length > PENDING_MAX) throw", "if (false) throw", [SV]],
  ["S8 remove: a link is not unlinked", SS, "if (stat.isSymbolicLink()) { unlinkSync(entry); done.remove.push(name); continue; }", "", [SV]],
  ["S9 a copy is moved over what special-skills has", SS, "if (linked(keepRoot) || lstatSync(keep, { throwIfNoEntry: false })) { fail(name); continue; }", "if (linked(keepRoot)) { fail(name); continue; }", [SV]],
  ["S10 a copy is moved into a linked special-skills", SS, "if (linked(keepRoot) || lstatSync(keep,", "if (lstatSync(keep,", [SV]],
  ["S11 a linked common-skills is followed", SS, "  if (linked(common)) return { add: [], remove: [], failed: [...new Set([...input.pending.remove, ...input.pending.add])] };\n", "", [SV]],
  ["S12 add: any entry there counts as done", SS, "if (there && isSkillFolder(entry)) { done.add.push(name); continue; }", "if (there) { done.add.push(name); continue; }", [SV]],
  ["S13 add: a folder without SKILL.md is not refused", SS, "      if (there && !there.isSymbolicLink()) { fail(name); continue; }\n", "", [SV]],
  ["S14 add: a dead link is not removed first", SS, "      if (there) unlinkSync(entry);\n", "", [SV]],
  ["S15 remove: a bad name reaches the file system", SS, "  for (const name of input.pending.remove) {\n    if (!SPECIAL_SKILL_NAME.test(name)) { fail(name); continue; }", "  for (const name of input.pending.remove) {", [SV]],
  ["S16 setBot gives a plugin's skill", SS, "if (entry.source === \"common\" || entry.source === \"plugin\") throw", "if (entry.source === \"common\") throw", [SV, ST]],
  ["S17 setBot gives a shared skill", SS, "if (entry.source === \"common\" || entry.source === \"plugin\") throw", "if (entry.source === \"plugin\") throw", [SV, ST]],
  ["S18 common applies while a bot runs", SS, "if ((next.add.length || next.remove.length) && !this.running().length) this.applyNow(true);", "if (next.add.length || next.remove.length) this.applyNow(true);", [SV, ST]],
  ["S19 apply now with nothing pending applies", SS, "    if (!pending.add.length && !pending.remove.length) return this.view();\n    if (mode === \"whenIdle\")", "    if (mode === \"whenIdle\")", [SV]],
  ["S20 apply now ignores unseen bots", SS, "if (unseen.length) throw", "if (false) throw", [SV, ST]],
  ["S21 a sub bot is not seen through its parent", SS, " && !(bot.parent && seen?.includes(bot.parent))", "", [SV]],
  ["S22 tick ignores whenIdle", SS, "if (!pending.whenIdle || this.running().length) return;", "if (this.running().length) return;", [SV]],
  ["S23 tick ignores running bots", SS, "if (!pending.whenIdle || this.running().length) return;", "if (!pending.whenIdle) return;", [SV]],
  ["S24 no settings file throws", SS, "if ((error as NodeJS.ErrnoException).code === \"ENOENT\") return {}; throw", "throw", [SV, ST]],
  ["S25 unreadable settings read as none (written over)", SS, "if (!isRecord(value)) throw new ContractError(\"conflict\", \"settings.json cannot be read, so skills cannot be changed now.\");\n    return value;", "return isRecord(value) ? value : {};", [SV]],
  ["S26 every edit writes", SS, "if (JSON.stringify(readPending(raw)) !== JSON.stringify(readPending(writePending({}, pending)))) writeSettings", "writeSettings", [SV]],
  ["S27 resume throws into the start", SS, "try { raw = this.raw(); } catch (error) { this.options.log?.(`skills: ${(error as Error).message}`); return; }", "raw = this.raw();", [SV]],
  ["S28 view throws on unreadable settings", SS, "try { raw = this.raw(); } catch { raw = {}; }", "raw = this.raw();", [SV]],
  ["S29 resume does not wait for idle", SS, "    this.savePending(raw, { ...pending, whenIdle: true });\n    this.ensureTimer();\n  }", "    this.ensureTimer();\n  }", [SV]],
  ["S30 the clock is not stopped after applying", SS, "    this.applyNow(true);\n    this.stop();", "    this.applyNow(true);", [SV]],
  ["S31 a second wait starts a second clock", SS, "if (this.timer || this.options.timers === false) return;", "if (this.options.timers === false) return;", [SV]],
  ["S32 bots are not told after setBot", SS, "if (next !== raw) { writeSettings(this.options.settingsFile, next); this.options.changed?.(); }", "if (next !== raw) { writeSettings(this.options.settingsFile, next); }", [SV]],
  ["S33 bots are not told after applying", SS, "    this.options.changed?.();\n    this.options.log?.(`skills: shared list applied", "    this.options.log?.(`skills: shared list applied", [SV]],
  ["S34 description keeps control characters", SS, "const clean = (text: string) => text.replace(/[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+/g, \" \")", "const clean = (text: string) => text", [SV]],
  ["S35 listSkills keeps duplicates", SS, "    if (seen.has(skill.name)) continue;\n", "", [SV]],
  ["K1 running is the owner's turn only", CK, "member.working || member.subagents.running.length > 0", "member.working", [SV]],
  ["K2 CoreSkills wires bot.working", CK, "working: botAtWork(bot) })),", "working: bot.working })),", [SV]],
  ["K3 CoreSkills tells no bot", CK, "changed: () => { for (const bot of host.bots.values()) bot.reloadPlugins(); },", "changed: () => {},", [SV]],
  ["E1 stamp without real folders", ES, "try { real = realpathSync.native(real); } catch { /* the plain path */ }", "", [SV]],
  ["E2 stamp counts folders without SKILL.md", ES, ".filter((entry) => !entry.name.startsWith(\".\") && existsSync(join(folder, entry.name, \"SKILL.md\")))\n      .map((entry) => { let real", ".filter((entry) => !entry.name.startsWith(\".\"))\n      .map((entry) => { let real", [SV]],
  ["B1 pluginStamp without the shared set", BS, "...commonSkillsStamp(join(this.options.dataDir, \"common-skills\")), ", "", [ST]],
  ["U1 polls with nothing pending", UI, "    if (!waiting) return;\n", "", [ST]],
  ["U2 polling never stops", UI, "return () => clearInterval(poll);", "return () => {};", [ST]],
  ["U3 page double tap sends twice", UI, "    if (inFlight.current) return;\n", "", [ST]],
  ["U4 apply now sends no seen list", UI, "seen: view.running.map((bot) => bot.id)", "seen: []", [ST]],
  ["U5 apply now does not ask with bots running", UI, "view.running.length > 0 ? setConfirming(true) : void apply(\"now\")", "void apply(\"now\")", [ST]],
  ["U6 toast for what applied before the page opened", UI, "view.lastApplied.at >= openedAt && ", "", [ST]],
  ["U7 page draws a non-view answer", UI, "if (isSkillsView(answer)) setView(answer); else setFailed(words.unavailable);", "setView(answer as SkillsView);", [ST]],
  ["U8 Dismiss does nothing", UI, "onClick={() => setDismissed(done.at)}", "onClick={() => {}}", [ST]],
  ["U9 a plugin's skill gets a shared switch", SM, "export const canShare = (skill: Pick<SkillView, \"source\">): boolean => skill.source !== \"plugin\";", "export const canShare = (skill: Pick<SkillView, \"source\">): boolean => true;", [ST]],
  ["U10 shared switch stays on for a leaving skill", SM, "(skill.source === \"common\" && skill.pending !== \"remove\")", "(skill.source === \"common\")", [ST]],
  ["U11 a bot's choices list shared skills", SM, "const listed = view.skills.filter((skill) => (skill.source === \"folder\" || skill.source === \"user\"));", "const listed = view.skills.filter((skill) => skill.source !== \"plugin\");", [ST]],
  ["U12 a missing name is not listed", SM, "return [...listed, ...gone];", "return [...listed];", [ST]],
  ["U13 runningNames has no +n", SM, "names.length > max ?", "false ?", [ST]],
  ["U14 BotSkills double tap gives twice", BK, "    if (inFlight.current) return;\n", "", [ST]],
  ["U15 BotSkills switches stay on at the cap", BK, "disabled={busy || (!special.has(skill.name) && full)}", "disabled={busy}", [ST]],
  ["U16 BotSkills draws a non-view answer", BK, "setView(isSkillsView(answer) ? answer : null)", "setView(answer as SkillsView)", [ST]],
  ["U17 block shows for a bot with no Claude head", BP, "{view.engines.includes(\"claude\") && <BotSkills", "{<BotSkills", [ST]],
  ["C1 contract skill name takes a path", CT, "export const SkillName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);", "export const SkillName = z.string();", [ST]],
  ["C2 seen has no cap", CC, "seen: z.array(botId).max(500).optional()", "seen: z.array(botId).optional()", [ST]],
  ["T1 core-split as main had it (without componentsStamp)", TCS, "\"components\", \"componentsStamp\", \"doctor\"", "\"components\", \"doctor\"", [CS]],
];

const env = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST"))) as NodeJS.ProcessEnv;

function build(cwd: string) {
  const r = spawnSync(process.execPath, ["build.mjs"], { cwd, env: env(), encoding: "utf8", timeout: 300_000 });
  return r.status === 0 ? "" : `BUILD FAILED ${r.status}: ${`${r.stdout}\n${r.stderr}`.slice(-800)}`;
}

function runVitest(cwd: string, filters: string[]) {
  const out = join(cwd, "mutant-report.json");
  rmSync(out, { force: true });
  const r = spawnSync(process.execPath, [join(desktop, "node_modules/vitest/vitest.mjs"), "run", "--reporter=json", `--outputFile=${out}`, "--maxWorkers=2", ...filters], { cwd, env: env(), encoding: "utf8", timeout: 900_000 });
  let json: any = null;
  try { json = JSON.parse(readFileSync(out, "utf8")); } catch { /* no report */ }
  const failed: string[] = json ? json.testResults.flatMap((f: any) => f.assertionResults.filter((a: any) => a.status === "failed").map((a: any) => a.title)) : [];
  return { code: r.status, total: json?.numTotalTests ?? 0, failed, files: json?.testResults?.length ?? 0, tail: json ? "" : `${r.stdout}\n${r.stderr}`.slice(-1500) };
}

it("batch mutation check", () => {
  if (process.env.MUT_DRY) {
    for (const [name, file, find] of M) console.log(`DRY ${name}: ${readFileSync(join(desktop, file), "utf8").split(find).length - 1}x`);
    return;
  }
  const tmp = mkdtempSync(join(tmpdir(), "mut-"));
  try {
    cpSync(root, tmp, { recursive: true, filter: (src) => ![".git", "node_modules", "out", "dist", ".bot", "release"].includes(basename(src)) });
    for (const dir of ["desktop", "Web", ""]) if (existsSync(join(root, dir, "node_modules"))) symlinkSync(join(root, dir, "node_modules"), join(tmp, dir, "node_modules"));
    const cwd = join(tmp, "desktop");
    rmSync(join(cwd, "test/unit/zz-mutation-batch.test.ts"), { force: true });
    const built = build(cwd);
    const base = runVitest(cwd, ALL);
    console.log(`MUTANT baseline(copy): ${built || "built"}, exit ${base.code}, ${base.files} files, ${base.total} tests, failed ${base.failed.length} ${base.failed.join(" | ")}${base.tail}`);
    if (base.code !== 0 || base.failed.length || base.files < ALL.length) throw new Error("baseline in the copy does not pass: mutation results void");
    const originals = new Map<string, string>();
    let survived = 0;
    for (const [name, file, find, replace, filters] of M) {
      const target = join(cwd, file);
      if (!originals.has(file)) originals.set(file, readFileSync(target, "utf8"));
      const original = originals.get(file)!;
      const n = original.split(find).length - 1;
      if (n !== 1) { console.log(`MUTANT ${name}: PATCH FAILED (found ${n}x)`); continue; }
      writeFileSync(target, original.replace(find, () => replace));
      const failedBuild = file.startsWith("src/") ? build(cwd) : "";
      const r = failedBuild ? { code: -1, total: 0, failed: [] as string[], files: 0, tail: failedBuild } : runVitest(cwd, filters);
      writeFileSync(target, original);
      const verdict = r.total === 0 ? "NOT EVALUATED" : r.failed.length ? "KILLED" : r.code === 0 ? "SURVIVED" : "KILLED(exit only)";
      if (verdict === "SURVIVED") survived += 1;
      console.log(`MUTANT ${name}: ${verdict} (${r.total} tests, failed ${r.failed.length}: ${r.failed.slice(0, 3).join(" | ")})${r.tail}`);
    }
    console.log(`MUTANT summary: ${M.length} mutants, ${survived} survived`);
    build(cwd);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}, 3_300_000);
