// Settings → Skills (M8b follow-up). What the page reads and writes, over the two lists M8b already has:
//   - a bot's special skills: settings.json `botSkills` (special-skills.ts), written here by `setBotSkill`;
//   - the shared set every bot has: the folder `<data>/common-skills` (engine-skills.ts), changed here by `markCommon` + `applyCommon`.
// The shared set is in every bot's skill list, so a change of it costs every running bot its prompt cache: an edit is only marked
// pending (settings.json `skillsPending`) until the user says when it may be applied (now, with the bots that run named; or when no bot
// runs; or by itself at once when none does). The special skills never touch the cached prefix (they are the last section).
// `SkillsService` has no `Core` in it: what it needs from the core (the bots, the plugins' skill folders) is handed in, so a test runs it on a temp dir.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ContractError, type SkillCategory, type SkillEngine, type SkillView, type SkillsView, SKILL_CATEGORIES } from "../contract";
import { codexHome, type CodexSkillInventory } from "./agent/codex-skills";
import { skillRootEntries } from "./plugins/agent-contributions";
import { agySkillSources, commonSkillsRoot, skillFoldersIn } from "./plugins/engine-skills";
import { realFolder } from "./real-folder";
import { SPECIAL_SKILL_NAME } from "./prompt-arch/words";
import { writeSettings, type RawSettings } from "./settings";
import { SPECIAL_SKILLS_MAX, SPECIAL_SKILLS_SETTING, specialSkillNames, specialSkillSources, specialSkillsOf, type SpecialSkillsBot } from "./special-skills";

/** The settings.json key of the shared list's edits not applied yet. */
export const SKILLS_PENDING_SETTING = "skillsPending";
const PENDING_MAX = 200;
const BOT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DESCRIPTION_MAX = 400;

export interface Pending { add: string[]; remove: string[]; whenIdle: boolean }
export type CommonOp = "add" | "remove" | "undo";
const NO_PENDING = (): Pending => ({ add: [], remove: [], whenIdle: false });

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const names = (value: unknown): string[] => (Array.isArray(value) ? [...new Set(value.filter((name): name is string => typeof name === "string" && SPECIAL_SKILL_NAME.test(name)))] : []);
const badName = (name: string) => new ContractError("bad_request", `“${name.replace(/[^\x20-\x7e]/g, "?").slice(0, 80)}” is not a skill name.`);

/** The pending edits as settings.json has them: safe, distinct names; a skill is never both added and removed. */
export function readPending(raw: RawSettings): Pending {
  const value = raw[SKILLS_PENDING_SETTING];
  if (!isRecord(value)) return NO_PENDING();
  const added = names(value.add), removed = names(value.remove);
  // A skill named in both lists is no edit at all.
  const out = { add: added.filter((name) => !removed.includes(name)).slice(0, PENDING_MAX), remove: removed.filter((name) => !added.includes(name)).slice(0, PENDING_MAX), whenIdle: value.whenIdle === true };
  return out.add.length || out.remove.length ? out : NO_PENDING();
}

/** settings.json with these edits (the key leaves when none): the other keys as they were. */
export function writePending(raw: RawSettings, pending: Pending): RawSettings {
  const { [SKILLS_PENDING_SETTING]: _old, ...rest } = raw;
  return pending.add.length || pending.remove.length ? { ...rest, [SKILLS_PENDING_SETTING]: { add: [...pending.add], remove: [...pending.remove], whenIdle: pending.whenIdle } } : rest;
}

/**
 * settings.json with this skill given to this bot (`on`) or taken from it: by its id, and, when it was also given through the bot's folder, from
 * there too (`specialSkillNames` reads both). The other keys and bots are kept; an emptied list leaves. A skill the bot has already is no change; a
 * 13th is refused. The id is a key of data (`Object.hasOwn`, never `table[id]`).
 */
export function setBotSkill(raw: RawSettings, bot: SpecialSkillsBot, skill: string, on: boolean, max = SPECIAL_SKILLS_MAX): RawSettings {
  if (!SPECIAL_SKILL_NAME.test(skill)) throw badName(skill);
  if (!bot.id || !BOT_ID.test(bot.id)) throw new ContractError("bad_request", "Not a bot id.");
  const table = isRecord(raw[SPECIAL_SKILLS_SETTING]) ? raw[SPECIAL_SKILLS_SETTING] as Record<string, unknown> : {};
  const current = specialSkillNames(raw, bot);
  const here = !bot.parent && bot.folder ? realFolder(bot.folder) : null;
  const ours = (key: string) => key === bot.id || (here !== null && isAbsolute(key) && realFolder(key) === here);
  let entries = Object.entries(table);
  if (on) {
    if (current.includes(skill)) return raw;
    if (current.length >= max) throw new ContractError("conflict", `A bot has at most ${max} special skills.`);
    const own = Object.hasOwn(table, bot.id) ? names(table[bot.id]) : [];
    entries = entries.filter(([key]) => key !== bot.id);
    entries.push([bot.id, [...own, skill]]);
  } else {
    entries = entries.map(([key, value]): [string, unknown] => (ours(key) && Array.isArray(value) ? [key, names(value).filter((name) => name !== skill)] : [key, value]))
      .filter(([key, value]) => !(ours(key) && Array.isArray(value) && value.length === 0));
  }
  const { [SPECIAL_SKILLS_SETTING]: _old, ...rest } = raw;
  return entries.length ? { ...rest, [SPECIAL_SKILLS_SETTING]: Object.fromEntries(entries) } : rest;
}

/**
 * The pending edits after one click on the shared list. `common` is the set in force, `addable` the skills some source has to link (not the plugins').
 * Adding what is shared already, or removing what is not, is no edit (and cancels the opposite mark); `undo` drops the mark.
 */
export function markCommon(pending: Pending, skill: string, op: CommonOp, state: { common: readonly string[]; addable: readonly string[] }): Pending {
  if (!SPECIAL_SKILL_NAME.test(skill)) throw badName(skill);
  let add = pending.add.filter((name) => name !== skill);
  let remove = pending.remove.filter((name) => name !== skill);
  if (op === "add") {
    if (!state.common.includes(skill)) {
      if (!state.addable.includes(skill)) throw new ContractError("not_found", `No skill named “${skill}” can be shared: it is in none of the skill folders.`);
      add = [...add, skill];
    }
  } else if (op === "remove") {
    if (state.common.includes(skill)) remove = [...remove, skill];
  }
  if (add.length > PENDING_MAX || remove.length > PENDING_MAX) throw new ContractError("conflict", "Too many edits are waiting. Apply them first.");
  return { add, remove, whenIdle: add.length || remove.length ? pending.whenIdle : false };
}

/** What a skill's SKILL.md says about itself: its one-line description (clean, at most 400 characters) and a category it declares, if it is one of ours. */
export function parseSkillFile(text: string): { description: string; category: SkillCategory | null } {
  const lines = text.split(/\r?\n/);
  const out = { description: "", category: null as SkillCategory | null };
  if (lines[0]?.trim() !== "---") return out;
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  const head = lines.slice(1, end < 0 ? Math.min(lines.length, 60) : end);
  for (let i = 0; i < head.length; i++) {
    const found = /^(description|category)\s*:\s*(.*)$/.exec(head[i]!);
    if (!found) continue;
    let value = found[2]!.trim();
    if (/^[>|][+-]?$/.test(value)) {
      const folded: string[] = [];
      while (i + 1 < head.length && /^\s+\S/.test(head[i + 1]!)) folded.push(head[++i]!.trim());
      value = folded.join(" ");
    }
    value = value.replace(/^(["'])(.*)\1$/, "$2");
    if (found[1] === "description") out.description = clean(value);
    else { const wanted = value.trim().toLowerCase(); out.category = (SKILL_CATEGORIES as readonly string[]).includes(wanted) ? wanted as SkillCategory : null; }
  }
  return out;
}

/** One clean line (L-004): control characters and runs of blanks become one space. */
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
const words = new Intl.Segmenter(undefined, { granularity: "word" });
function clean(text: string): string {
  const line = oneLine(text);
  if (line.length <= DESCRIPTION_MAX) return line;
  let end = 0;
  for (const { index, segment } of words.segment(line)) {
    if (index + segment.length >= DESCRIPTION_MAX) break;
    end = index + segment.length;
  }
  return line.slice(0, end).trimEnd() + "…";
}

/** The skills the app ships or knows by name; any other skill goes by its words. A category a skill declares in its own front matter wins over both. */
const KNOWN = new Map<string, SkillCategory>([
  ["ego-browser", "browser"], ["clean-flowchart", "charts"], ["colab-ops", "cloud"],
]);
const WORDS: [SkillCategory, RegExp][] = [
  ["browser", /browser|chrome|playwright|puppeteer|web ?(page|site|automation)|scrap/],
  ["charts", /chart|graph|diagram|flowchart|plot|dataviz|visuali[sz]/],
  ["cloud", /colab|cloud|\baws\b|\bgcp\b|azure|kubernetes|docker|deploy|\bssh\b|server/],
  ["research", /research|paper|arxiv|citation|literature|survey/],
  ["media", /image|video|audio|music|photo|\bpdf\b|podcast|speech|voice|screenshot/],
  ["writing", /\bwrit(e|ing)\b|prose|blog|e-?mail|summar|translat|slides|presentation|\bdocs?\b|document/],
  ["dev", /\bcode\b|\bgit\b|\btests?\b|debug|refactor|\blint|\bapi\b|\bsdk\b|commit|review|compile|build/],
];
export function skillCategory(name: string, description: string, declared: SkillCategory | null): SkillCategory {
  if (declared) return declared;
  const known = KNOWN.get(name);
  if (known) return known;
  const text = `${name} ${description}`.toLowerCase();
  return WORDS.find(([, words]) => words.test(text))?.[0] ?? "other";
}

interface Found { name: string; source: SkillView["source"]; where: string; folder: string }
interface SkillRoot { source: SkillView["source"]; where: string; root: string }
interface PluginRoot { plugin: string; root: string; engineRoot?: string }

function commonRoot(dataDir: string): SkillRoot {
  return { source: "common", where: "common-skills", root: join(dataDir, "common-skills") };
}
function pluginRoot(entry: PluginRoot): SkillRoot {
  return { ...entry, source: "plugin", where: oneLine(entry.plugin).slice(0, 300) };
}

function skillsIn(root: SkillRoot): Found[] {
  return [...skillFoldersIn(root.root)].filter(({ name }) => SPECIAL_SKILL_NAME.test(name))
    .map(skill => ({ ...skill, source: root.source, where: root.where }));
}

const skillFile = (folder: string) => realFolder(join(folder, "SKILL.md")).replace(/^\/System\/Volumes\/Data(?=\/)/, "");

export interface ListInput {
  dataDir: string; env?: NodeJS.ProcessEnv; home?: string; pluginRoots: readonly PluginRoot[]; pending: Pending;
  codex?: CodexSkillInventory | null;
}

/** Retain all sources until availability is known, and keep one row per name for the sharing controls. */
export function listSkills(input: ListInput): SkillView[] {
  const env = input.env ?? process.env, home = input.home ?? homedir();
  const [special, claude, agents] = specialSkillSources(input.dataDir, env, home);
  const common = commonRoot(input.dataDir);
  const plugins = input.pluginRoots.map(pluginRoot);
  const shareable: SkillRoot[] = [
    { source: "folder", where: "special-skills", root: special! },
    { source: "user", where: "~/.claude/skills", root: claude! },
    { source: "user", where: "~/.agents/skills", root: agents! },
  ];
  const codexPersonal: SkillRoot = { source: "user", where: env.CODEX_HOME ? "$CODEX_HOME/skills" : "~/.codex/skills", root: join(codexHome(env, home), "skills") };
  const enginePlugins = skillRootEntries(input.pluginRoots, entry => entry.engineRoot ?? entry.root).map(pluginRoot);
  const managed = [common, ...plugins].flatMap(skillsIn);
  const personal = [codexPersonal, shareable[2]!].flatMap(skillsIn);
  const all = [...managed, ...enginePlugins.flatMap(skillsIn), ...shareable.flatMap(skillsIn), ...skillsIn(codexPersonal)];

  const availability = new Map<string, NonNullable<SkillView["availableFrom"]>>();
  const add = (name: string, engine: SkillEngine, where: string) => {
    const matrix = availability.get(name) ?? {};
    const sources = matrix[engine] ??= [];
    if (sources.length < 20 && !sources.includes(where)) sources.push(where);
    availability.set(name, matrix);
  };
  for (const { name, where } of managed) add(name, "claude", where);
  const portable = [...enginePlugins, common];
  for (const { name, root } of agySkillSources(portable, root => root.root)) add(name, "agy", root.where);
  if (input.codex) {
    const native = new Set([...input.codex.native].map(file => realFolder(file).replace(/^\/System\/Volumes\/Data(?=\/)/, "")));
    const mounted = new Set([...input.codex.mounted].map(file => realFolder(file).replace(/^\/System\/Volumes\/Data(?=\/)/, "")));
    for (const { name, folder, where } of personal) if (native.has(skillFile(folder))) add(name, "codex", where);
    for (const { name, folder, where } of portable.flatMap(skillsIn)) {
      if (!native.has(skillFile(folder)) && mounted.has(skillFile(folder))) add(name, "codex", where);
    }
  }

  const rows = new Map<string, SkillView>();
  for (const skill of all) {
    if (rows.has(skill.name)) continue;
    let text = "";
    try { text = readFileSync(join(skill.folder, "SKILL.md"), "utf8").slice(0, 8_000); } catch { /* listed without words */ }
    const about = parseSkillFile(text);
    rows.set(skill.name, {
      name: skill.name, source: skill.source, where: skill.where, description: about.description, category: skillCategory(skill.name, about.description, about.category),
      availableFrom: availability.get(skill.name) ?? {},
      ...(input.pending.add.includes(skill.name) ? { pending: "add" } : input.pending.remove.includes(skill.name) ? { pending: "remove" } : {}),
    });
  }
  return [...rows.values()];
}

function shareable(skill: SkillView): boolean {
  return skill.source !== "plugin" && skill.where !== "~/.codex/skills" && skill.where !== "$CODEX_HOME/skills";
}

export interface Applied { add: string[]; remove: string[]; failed: string[] }

/** A folder (links followed) with a SKILL.md. */
const isSkillFolder = (folder: string) => { try { return statSync(folder).isDirectory() && existsSync(join(folder, "SKILL.md")); } catch { return false; } };

/**
 * Makes the shared folder what the pending edits say. Nothing is deleted that is not a link: an added skill is a link to the folder it was found in
 * (the user's own link, so its updates flow through), a removed link goes, and a removed copy moves to `<data>/special-skills` (where it is still a
 * skill one bot can be given), never over what is there. A skill already as wanted is done; one that cannot be is `failed`.
 */
export function applyCommon(input: { dataDir: string; env?: NodeJS.ProcessEnv; home?: string; pending: Pending }): Applied {
  const env = input.env ?? process.env, home = input.home ?? homedir();
  const sources = specialSkillSources(input.dataDir, env, home);
  const common = join(input.dataDir, "common-skills");
  const done: Applied = { add: [], remove: [], failed: [] };
  const fail = (name: string) => { if (!done.failed.includes(name)) done.failed.push(name); };
  // The shared folder and special-skills are the app's own real folders: one that is a link (to the user's ~/.claude/skills, say) is not followed to
  // move or link anything inside it (L-002), and every edit that needs it fails.
  const linked = (folder: string) => { try { const stat = lstatSync(folder, { throwIfNoEntry: false }); return !!stat && !stat.isDirectory(); } catch { return true; } };
  if (linked(common)) return { add: [], remove: [], failed: [...new Set([...input.pending.remove, ...input.pending.add])] };
  const keepRoot = join(input.dataDir, "special-skills");
  for (const name of input.pending.remove) {
    if (!SPECIAL_SKILL_NAME.test(name)) { fail(name); continue; }
    const entry = join(common, name);
    try {
      const stat = lstatSync(entry, { throwIfNoEntry: false });
      if (!stat) { done.remove.push(name); continue; }
      if (stat.isSymbolicLink()) { unlinkSync(entry); done.remove.push(name); continue; }
      if (!stat.isDirectory()) { fail(name); continue; }
      const keep = join(keepRoot, name);
      if (linked(keepRoot) || lstatSync(keep, { throwIfNoEntry: false })) { fail(name); continue; }
      mkdirSync(keepRoot, { recursive: true });
      renameSync(entry, keep);
      done.remove.push(name);
    } catch { fail(name); }
  }
  for (const name of input.pending.add) {
    if (!SPECIAL_SKILL_NAME.test(name)) { fail(name); continue; }
    try {
      const where = sources.map((source) => join(source, name)).find(isSkillFolder);
      const entry = join(common, name);
      const there = lstatSync(entry, { throwIfNoEntry: false });
      // A skill folder there already is done (a copy is never replaced). A link that leads to no skill any more is only a link: it gives way.
      if (there && isSkillFolder(entry)) { done.add.push(name); continue; }
      if (there && !there.isSymbolicLink()) { fail(name); continue; }
      if (!where) { fail(name); continue; }
      if (there) unlinkSync(entry);
      mkdirSync(common, { recursive: true });
      try { symlinkSync(where, entry, "dir"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      done.add.push(name);
    } catch { fail(name); }
  }
  return done;
}

/** What the service knows of a bot (the core's rows; `working`: a turn or a subagent is at work). */
export interface SkillsBotRow { id: string; name: string; folder: string; parent: string | null; role: "main" | "manager" | "bot"; working: boolean }

export interface SkillsServiceOptions {
  dataDir: string; settingsFile: string;
  bots: () => readonly SkillsBotRow[];
  pluginRoots: () => readonly PluginRoot[];
  codex?: (roots: readonly string[]) => Promise<CodexSkillInventory | null>;
  env?: NodeJS.ProcessEnv; home?: string; now?: () => number; log?: (line: string) => void;
  /** Look again every few seconds while edits wait for idle (default); a test calls `tick` itself. */
  timers?: boolean;
  /** Told after a change a bot's head must follow (its special skills, or the shared set): the core asks every bot to look at its stamp. */
  changed?: () => void;
}

export class SkillsService {
  private lastApplied: SkillsView["lastApplied"] = null;
  private timer: NodeJS.Timeout | null = null;
  constructor(private readonly options: SkillsServiceOptions) {}

  /**
   * settings.json as it is. One that is there but cannot be read refuses (fail closed, L-009): every write here keeps the other keys, and writing over
   * a file it could not read would drop them all. No file is no settings.
   */
  private raw(): RawSettings {
    let text: string;
    try { text = readFileSync(this.options.settingsFile, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw new ContractError("conflict", "settings.json cannot be read, so skills cannot be changed now."); }
    let value: unknown;
    try { value = JSON.parse(text); } catch { value = null; }
    if (!isRecord(value)) throw new ContractError("conflict", "settings.json cannot be read, so skills cannot be changed now.");
    return value;
  }
  /** Writes the pending edits, only when they differ from what the file has. */
  private savePending(raw: RawSettings, pending: Pending) {
    if (JSON.stringify(readPending(raw)) !== JSON.stringify(readPending(writePending({}, pending)))) writeSettings(this.options.settingsFile, writePending(raw, pending));
  }
  private sources() { return { dataDir: this.options.dataDir, ...(this.options.env ? { env: this.options.env } : {}), ...(this.options.home ? { home: this.options.home } : {}) }; }
  private list(pending: Pending) { return listSkills({ ...this.sources(), pluginRoots: this.options.pluginRoots(), pending }); }
  private codexPending = new Map<string, Promise<CodexSkillInventory | null>>();
  private codexCache?: { key: string; until: number; inventory: CodexSkillInventory | null };

  private codexStamp(paths: readonly string[]): string {
    const env = this.options.env ?? process.env;
    const home = this.options.home ?? homedir();
    const profile = codexHome(env, home);
    const stamp = (path: string) => {
      try { const file = statSync(path); return [path, file.dev, file.ino, file.mtimeMs, file.ctimeMs]; }
      catch { return [path]; }
    };
    const skills = [join(profile, "skills"), join(home, ".agents", "skills"), ...paths];
    return JSON.stringify([paths, stamp(join(profile, "config.toml")), ...skills.map(root => [
      stamp(root), ...Array.from(skillFoldersIn(root), ({ folder }) => stamp(join(folder, "SKILL.md"))),
    ])]);
  }

  async readView(fallback?: SkillsView): Promise<SkillsView> {
    const probe = this.options.codex;
    if (!probe) return fallback ?? this.view();
    const roots = this.options.pluginRoots();
    const common = commonSkillsRoot(commonRoot(this.options.dataDir).root);
    const pluginPaths = skillRootEntries(roots, entry => entry.engineRoot ?? entry.root).map(entry => entry.root);
    const paths = [...new Set([...pluginPaths, ...(common ? [common] : [])])];
    const key = this.codexStamp(paths);
    const now = this.options.now ?? Date.now;
    if (this.codexCache?.key === key && this.codexCache.until > now()) return this.view(this.codexCache.inventory);
    let query = this.codexPending.get(key);
    if (!query) {
      query = Promise.resolve().then(() => probe(paths)).catch(() => null).then(inventory => {
        if (this.codexStamp(paths) === key) this.codexCache = { key, until: now() + 30_000, inventory };
        return inventory;
      }).finally(() => this.codexPending.delete(key));
      this.codexPending.set(key, query);
    }
    return this.view(await query ?? null);
  }
  private running() { return this.options.bots().filter((bot) => bot.working); }

  view(codex?: CodexSkillInventory | null): SkillsView {
    // Reading only: a settings.json that cannot be read shows as none (the changes refuse, see `raw`).
    let raw: RawSettings;
    try { raw = this.raw(); } catch { raw = {}; }
    const pending = readPending(raw);
    const running = this.running();
    const bots = this.options.bots().filter((bot) => !bot.parent).map((bot) => ({ id: bot.id, name: bot.name.slice(0, 200), folder: bot.folder.slice(0, 4_000), role: bot.role, running: running.some((one) => one.id === bot.id || one.parent === bot.id), special: specialSkillNames(raw, bot) }));
    const assigned = new Map<string, { ids: string[]; where: string }>();
    const sources = specialSkillSources(this.options.dataDir, this.options.env, this.options.home);
    for (const bot of bots) {
      for (const skill of specialSkillsOf(raw, bot, this.options.dataDir, this.options.env, this.options.home)) {
        let assignment = assigned.get(skill.name);
        if (!assignment) {
          const root = sources.findIndex(source => realFolder(join(source, skill.name)) === skill.folder);
          const where = ["special-skills", "~/.claude/skills", "~/.agents/skills"][root];
          if (!where) continue;
          assignment = { ids: [], where };
          assigned.set(skill.name, assignment);
        }
        assignment.ids.push(bot.id);
      }
    }
    const skills = listSkills({ ...this.sources(), pluginRoots: this.options.pluginRoots(), pending, codex }).map(skill => {
      const assignment = assigned.get(skill.name);
      if (!assignment) return skill;
      const from = skill.availableFrom?.claude ?? [];
      return {
        ...skill, claudeBots: assignment.ids,
        availableFrom: { ...skill.availableFrom, claude: [...new Set([...from, assignment.where])].slice(0, 20) },
      };
    }).slice(0, 2_000);
    return {
      skills,
      ...(codex !== undefined ? { codexChecked: codex !== null } : {}),
      bots,
      common: skills.filter((skill) => skill.source === "common").map((skill) => skill.name),
      pending,
      running: running.map((bot) => ({ id: bot.id, name: bot.name.slice(0, 200) })),
      max: SPECIAL_SKILLS_MAX,
      lastApplied: this.lastApplied,
    };
  }

  /** Gives a bot a special skill or takes it away (read by the bot's head at its next start). */
  setBot(botId: string, skill: string, on: boolean): SkillsView {
    const bot = this.options.bots().find((one) => one.id === botId);
    if (!bot) throw new ContractError("not_found", "No such bot.");
    const raw = this.raw();
    if (on) {
      const entry = this.list(readPending(raw)).find((one) => one.name === skill);
      if (!entry || (entry.source === "user" && !shareable(entry))) throw new ContractError("not_found", `No skill named “${skill.slice(0, 80)}” is in the skill folders.`);
      if (entry.source === "common" || entry.source === "plugin") throw new ContractError("conflict", entry.source === "common" ? "Every bot has this skill already." : "A plugin's skill follows the plugin's switch.");
    }
    const next = setBotSkill(raw, bot, skill, on);
    if (next !== raw) { writeSettings(this.options.settingsFile, next); this.options.changed?.(); }
    return this.view();
  }

  /** One edit of the shared list: marked pending; with no bot at work the pending edits apply at once (`auto`). */
  common(skill: string, op: CommonOp): SkillsView {
    const raw = this.raw();
    const pending = readPending(raw);
    const skills = this.list(pending);
    const next = markCommon(pending, skill, op, { common: skills.filter((one) => one.source === "common").map((one) => one.name), addable: skills.filter((one) => one.source !== "common" && shareable(one)).map((one) => one.name) });
    this.savePending(raw, next);
    if ((next.add.length || next.remove.length) && !this.running().length) this.applyNow(true);
    return this.view();
  }

  /**
   * `now`: apply every pending edit; refused unless every bot at work now is one the page showed (`seen`: the page asks again with the new list).
   * `whenIdle`: apply by itself once no bot is at work. `cancel`: drop every pending edit.
   */
  apply(mode: "now" | "whenIdle" | "cancel", seen?: readonly string[]): SkillsView {
    const raw = this.raw();
    const pending = readPending(raw);
    if (mode === "cancel") { this.savePending(raw, NO_PENDING()); return this.view(); }
    if (!pending.add.length && !pending.remove.length) return this.view();
    if (mode === "whenIdle") {
      this.savePending(raw, { ...pending, whenIdle: true });
      this.ensureTimer();
      return this.view();
    }
    const unseen = this.running().filter((bot) => !seen?.includes(bot.id) && !(bot.parent && seen?.includes(bot.parent)));
    if (unseen.length) throw new ContractError("conflict", `${unseen.length === 1 ? "A bot has" : "Some bots have"} started working since you looked: ${unseen.slice(0, 5).map((bot) => bot.name.slice(0, 60)).join(", ")}. Look again.`);
    this.applyNow(false);
    return this.view();
  }

  /** Pending edits left by an earlier run (or never confirmed) wait for idle: nobody is asked after a restart. */
  resume() {
    // Called while the core starts: a settings.json that cannot be read is said in the log, never thrown into the start.
    let raw: RawSettings;
    try { raw = this.raw(); } catch (error) { this.options.log?.(`skills: ${(error as Error).message}`); return; }
    const pending = readPending(raw);
    if (!pending.add.length && !pending.remove.length) return;
    this.savePending(raw, { ...pending, whenIdle: true });
    this.ensureTimer();
  }

  /** One look: pending edits the user asked to wait with apply when no bot is at work (the state is read again here: CS-02). */
  tick() {
    const pending = readPending(this.raw());
    if (!pending.add.length && !pending.remove.length) { this.stop(); return; }
    if (!pending.whenIdle || this.running().length) return;
    this.applyNow(true);
    this.stop();
  }

  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  private ensureTimer() {
    if (this.timer || this.options.timers === false) return;
    this.timer = setInterval(() => { try { this.tick(); } catch (error) { this.options.log?.(`skills: ${(error as Error).message}`); } }, 3_000);
    this.timer.unref?.();
  }

  private applyNow(auto: boolean) {
    const raw = this.raw();
    const pending = readPending(raw);
    const done = applyCommon({ ...this.sources(), pending });
    this.savePending(raw, NO_PENDING());
    this.lastApplied = { at: (this.options.now ?? Date.now)(), add: done.add, remove: done.remove, failed: done.failed, bots: this.options.bots().length, auto };
    this.options.changed?.();
    this.options.log?.(`skills: shared list applied (+${done.add.length} −${done.remove.length}, ${done.failed.length} failed${auto ? ", by itself" : ""})`);
  }
}
