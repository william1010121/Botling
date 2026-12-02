// Settings → Skills (M8b follow-up): the settings writer for a bot's special skills, the shared list's pending edits and how they are
// applied to `<data>/common-skills`, the skill list with its categories, and the service (auto-apply when no bot runs, confirm when
// one does, the `seen` guard). Real folders under a temp dir; no bots, no window.
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContractError, SkillsView } from "../../src/contract";
import { codexExtraRoots, discoverCodexSkills } from "../../src/core/agent/codex-skills";
import { writeAgySkills } from "../../src/core/agent/agy-acp-skills";
import { commonSkillsStamp } from "../../src/core/plugins/engine-skills";
import { specialSkillNames } from "../../src/core/special-skills";
import {
  SkillsService, applyCommon, listSkills, markCommon, parseSkillFile, readPending, setBotSkill, skillCategory, writePending, type SkillsBotRow,
} from "../../src/core/skills-service";
import { CoreSkills, botAtWork } from "../../src/core/server/skills";
import { tempDir } from "../helpers";

/** A skill folder: SKILL.md with a front matter. */
function skill(root: string, name: string, description = `${name} skill`, extra = "") {
  const folder = join(root, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\nBody.\n`);
  return folder;
}
/** A data dir and a home with their skill folders, the way the app's sources are laid out. */
function world() {
  const dir = tempDir("skills-service");
  const data = join(dir, "data"), home = join(dir, "home");
  mkdirSync(data, { recursive: true });
  return { dir, data, home, env: { CLAUDE_CONFIG_DIR: join(home, ".claude") } as NodeJS.ProcessEnv, user: join(home, ".claude", "skills"), agents: join(home, ".agents", "skills"), common: join(data, "common-skills"), special: join(data, "special-skills"), settings: join(data, "settings.json") };
}

describe("readPending / writePending", () => {
  it("reads only safe, distinct names; a skill cannot be both added and removed", () => {
    expect(readPending({})).toEqual({ add: [], remove: [], whenIdle: false });
    expect(readPending({ skillsPending: "x" })).toEqual({ add: [], remove: [], whenIdle: false });
    expect(readPending({ skillsPending: { add: ["a", "a", "../b", "c d", 3, "e"], remove: ["a", "f"], whenIdle: true } })).toEqual({ add: ["e"], remove: ["f"], whenIdle: true });
    expect(readPending({ skillsPending: { add: ["a"], remove: ["a"] } })).toEqual({ add: [], remove: [], whenIdle: false });
  });
  it("writes nothing when nothing is pending and keeps the other keys", () => {
    expect(writePending({ language: "en", skillsPending: { add: ["a"], remove: [], whenIdle: false } }, { add: [], remove: [], whenIdle: true })).toEqual({ language: "en" });
    expect(writePending({ language: "en" }, { add: ["a"], remove: ["b"], whenIdle: true })).toEqual({ language: "en", skillsPending: { add: ["a"], remove: ["b"], whenIdle: true } });
  });
});

describe("setBotSkill (the settings writer for botSkills)", () => {
  const bot = { id: "BOT1", folder: "/nowhere/project", parent: null };
  it("adds to the bot's own list by its id and keeps the other keys and bots", () => {
    const raw = { language: "en", botSkills: { OTHER: ["x"] } };
    const next = setBotSkill(raw, bot, "colab-ops", true);
    expect(next).toEqual({ language: "en", botSkills: { OTHER: ["x"], BOT1: ["colab-ops"] } });
    expect(raw).toEqual({ language: "en", botSkills: { OTHER: ["x"] } }); // not changed in place
    expect(specialSkillNames(next, bot)).toEqual(["colab-ops"]);
  });
  it("is the same value again when set twice", () => {
    const once = setBotSkill({}, bot, "a", true);
    expect(setBotSkill(once, bot, "a", true)).toEqual(once);
  });
  it("takes a skill away from the id's list and from a folder key that also gave it", () => {
    const raw = { botSkills: { BOT1: ["a", "b"], [bot.folder]: ["b", "c"] } };
    const next = setBotSkill(raw, bot, "b", false) as { botSkills: Record<string, string[]> };
    expect(next.botSkills).toEqual({ BOT1: ["a"], [bot.folder]: ["c"] });
    expect(specialSkillNames(next, bot)).toEqual(["a", "c"]);
  });
  it("drops an empty list and an empty table", () => {
    expect(setBotSkill({ botSkills: { BOT1: ["a"] } }, bot, "a", false)).toEqual({});
    expect(setBotSkill({ x: 1, botSkills: { BOT1: ["a"], O: ["z"] } }, bot, "a", false)).toEqual({ x: 1, botSkills: { O: ["z"] } });
  });
  it("turning off a skill the bot never had changes nothing", () => {
    expect(setBotSkill({ botSkills: { BOT1: ["a"] } }, bot, "zzz", false)).toEqual({ botSkills: { BOT1: ["a"] } });
  });
  it("refuses a 13th skill, a bad name and a bad bot id", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => `s${i}`);
    expect(() => setBotSkill({ botSkills: { BOT1: twelve } }, bot, "s12", true)).toThrow(ContractError);
    expect(setBotSkill({ botSkills: { BOT1: twelve } }, bot, "s3", true)).toEqual({ botSkills: { BOT1: twelve } }); // already there: not counted again
    for (const name of ["../x", "a/b", "", ".", "..", " x", "x\ny"]) expect(() => setBotSkill({}, bot, name, true), name).toThrow(ContractError);
    for (const id of ["../x", "", "a/b", "x".repeat(65)]) expect(() => setBotSkill({}, { id, folder: null, parent: null }, "a", true), id).toThrow(ContractError);
  });
  it("a prototype key is just a bot id: nothing leaks from Object", () => {
    for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const next = setBotSkill({}, { id, folder: null, parent: null }, "a", true) as { botSkills: Record<string, string[]> };
      expect(Object.hasOwn(next.botSkills, id), id).toBe(true);
      expect(Object.getPrototypeOf(next.botSkills)).toBe(Object.prototype);
      expect(({} as Record<string, unknown>).a).toBeUndefined();
      expect(specialSkillNames(next, { id, folder: null })).toEqual(["a"]);
    }
    // A malformed table is replaced, not extended.
    expect(setBotSkill({ botSkills: ["x"] }, bot, "a", true)).toEqual({ botSkills: { BOT1: ["a"] } });
    expect(setBotSkill({ botSkills: { BOT1: "x" } }, bot, "a", true)).toEqual({ botSkills: { BOT1: ["a"] } });
  });
});

describe("markCommon (pending edits of the shared list)", () => {
  const none = { add: [], remove: [], whenIdle: false };
  const state = { common: ["ego"], addable: ["x", "y"] };
  it("add and remove mark the skill, undo drops the mark", () => {
    expect(markCommon(none, "x", "add", state)).toEqual({ add: ["x"], remove: [], whenIdle: false });
    expect(markCommon(none, "ego", "remove", state)).toEqual({ add: [], remove: ["ego"], whenIdle: false });
    expect(markCommon({ add: ["x"], remove: ["ego"], whenIdle: true }, "x", "undo", state)).toEqual({ add: [], remove: ["ego"], whenIdle: true });
  });
  it("adding a skill already shared, or removing one that is not, is no edit (and drops the opposite mark)", () => {
    expect(markCommon(none, "ego", "add", state)).toEqual(none);
    expect(markCommon(none, "x", "remove", state)).toEqual(none);
    expect(markCommon({ add: [], remove: ["ego"], whenIdle: false }, "ego", "add", state)).toEqual(none);
    expect(markCommon({ add: ["x"], remove: [], whenIdle: false }, "x", "remove", state)).toEqual(none);
  });
  it("refuses a skill that has no source to link, and a bad name", () => {
    expect(() => markCommon(none, "nowhere", "add", state)).toThrow(ContractError);
    expect(() => markCommon(none, "../x", "add", state)).toThrow(ContractError);
    expect(() => markCommon(none, "constructor", "add", state)).toThrow(ContractError);
  });
  it("at most 200 edits wait on each side: one more is refused", () => {
    const many = Array.from({ length: 200 }, (_, i) => `k${i}`);
    const full = { add: many, remove: [], whenIdle: false };
    expect(() => markCommon(full, "x", "add", { common: [], addable: [...many, "x"] })).toThrow(ContractError);
    expect(markCommon({ add: many.slice(1), remove: [], whenIdle: false }, "x", "add", { common: [], addable: [...many, "x"] }).add).toHaveLength(200);
    expect(() => markCommon({ add: [], remove: many, whenIdle: false }, "x", "remove", { common: [...many, "x"], addable: [] })).toThrow(ContractError);
  });
  it("is the same state when marked twice", () => {
    const once = markCommon(none, "x", "add", state);
    expect(markCommon(once, "x", "add", state)).toEqual(once);
  });
});

describe("parseSkillFile / skillCategory", () => {
  it("reads a one-line, a quoted and a folded description and a declared category", () => {
    expect(parseSkillFile("---\nname: a\ndescription: Does a thing.\n---\n")).toEqual({ description: "Does a thing.", category: null });
    expect(parseSkillFile("---\ndescription: \"Quoted: yes\"\ncategory: charts\n---\n")).toEqual({ description: "Quoted: yes", category: "charts" });
    expect(parseSkillFile("---\ndescription: >\n  one\n  two\nname: z\n---\n").description).toBe("one two");
    expect(parseSkillFile("---\ncategory: nonsense\n---\n").category).toBeNull();
    expect(parseSkillFile("no front matter")).toEqual({ description: "", category: null });
  });
  it("one clean line, control characters out, at most 400 characters", () => {
    const text = parseSkillFile(`---\ndescription: a\u001b[31m b\tc\u0085d ${"x".repeat(600)}\n---\n`).description;
    expect(text).not.toMatch(/[\u0000-\u001f]/);
    expect(text.length).toBeLessThanOrEqual(400);
  });
  it("keeps complete words before the ellipsis within the 400-character limit", () => {
    const prefix = "abcd ".repeat(79).trimEnd();
    expect(parseSkillFile(`---\ndescription: ${prefix} unfinishedword tail\n---\n`).description).toBe(prefix + "…");
    const capped = parseSkillFile(`---\ndescription: ${"技能".repeat(240)}\n---\n`).description;
    expect(capped.endsWith("…")).toBe(true);
    expect(capped.length).toBeLessThanOrEqual(400);
  });

  it("a declared category wins, then the name's, then the words, else other", () => {
    expect(skillCategory("ego-browser", "", null)).toBe("browser");
    expect(skillCategory("clean-flowchart", "", null)).toBe("charts");
    expect(skillCategory("whatever", "", "media")).toBe("media");
    expect(skillCategory("x", "Draw a chart or graph", null)).toBe("charts");
    expect(skillCategory("x", "Deploy to Google Colab and cloud runtimes", null)).toBe("cloud");
    expect(skillCategory("x", "nothing to see", null)).toBe("other");
    for (const name of ["constructor", "__proto__", "toString"]) expect(skillCategory(name, "", null)).toBe("other");
  });
});

describe("listSkills", () => {
  it("lists each source, the shared ones first, one entry per name, with where, category and pending marks", () => {
    const w = world();
    skill(w.common, "ego-browser", "Drive a browser");
    skill(w.user, "colab-ops", "Run notebooks on cloud Colab");
    skill(w.user, "ego-browser", "Same name, another copy");
    skill(w.agents, "paper-notes", "Read research papers");
    skill(w.special, "my-own", "Mine");
    skill(join(w.dir, "plugin-skills"), "botling-report", "Make a report");
    mkdirSync(join(w.user, "no-skill-md"), { recursive: true });
    const list = listSkills({ dataDir: w.data, env: w.env, home: w.home, pluginRoots: [{ plugin: "botling.report", root: join(w.dir, "plugin-skills") }], pending: { add: ["colab-ops"], remove: ["ego-browser"], whenIdle: false } });
    const by = Object.fromEntries(list.map((entry) => [entry.name, entry]));
    expect(Object.keys(by).sort()).toEqual(["botling-report", "colab-ops", "ego-browser", "my-own", "paper-notes"]);
    expect(list.filter((entry) => entry.name === "ego-browser")).toHaveLength(1);
    expect(by["ego-browser"]).toMatchObject({ source: "common", where: "common-skills", category: "browser", pending: "remove" });
    expect(by["colab-ops"]).toMatchObject({ source: "user", where: "~/.claude/skills", category: "cloud", pending: "add", description: "Run notebooks on cloud Colab" });
    expect(by["paper-notes"]).toMatchObject({ source: "user", where: "~/.agents/skills", category: "research" });
    expect(by["my-own"]).toMatchObject({ source: "folder", where: "special-skills" });
    expect(by["botling-report"]).toMatchObject({ source: "plugin", where: "botling.report" });
    expect(by["botling-report"]!.pending).toBeUndefined();
    expect(list[0]!.source).toBe("common");
  });
  it("mirrors legacy Claude plugin mounts, Codex personal precedence, and first AGY copy", async () => {
    const w = world();
    const codex = join(w.home, ".codex", "skills");
    const name = "crazy-scientist-hillclimb";
    const shared = skill(w.common, name, "Botling copy");
    const personal = skill(codex, name, "Codex copy");
    const onlyPersonal = skill(codex, "codex-only");
    skill(w.user, "codex-only", "Different source with the same name");
    skill(w.user, "claude-personal");
    const nativeClaude = join(w.dir, "claude-plugin");
    skill(nativeClaude, "review");
    const portable = join(w.dir, "portable");
    const report = skill(portable, "report", "Plugin wins on AGY");
    skill(w.common, "report", "Different common copy");
    const roots = [portable, nativeClaude, w.common];
    const review = join(nativeClaude, "review", "SKILL.md");
    skill(codex, "undiscovered");
    skill(portable, "unmounted");
    const codexPath = join(personal, "SKILL.md");
    const native = { data: [{ skills: [{ name, path: codexPath, scope: "user", enabled: true }] }] };
    const extra = codexExtraRoots(roots, w.common, native);
    expect(extra).not.toContain(shared);
    expect(extra).toEqual([portable, nativeClaude, join(w.common, "report")]);

    const profile = join(w.dir, "gemini");
    writeAgySkills(profile, roots);
    expect(readFileSync(join(profile, "config", "skills", "report", "SKILL.md"), "utf8")).toContain("Plugin wins on AGY");
    expect(readFileSync(join(profile, "config", "skills", name, "SKILL.md"), "utf8")).toContain("Botling copy");

    const probe = vi.fn(async () => ({
      native: new Set([codexPath, join(onlyPersonal, "SKILL.md")]),
      mounted: new Set([review, join(report, "SKILL.md")]),
    }));
    const service = new SkillsService({
      dataDir: w.data, settingsFile: w.settings, env: w.env, home: w.home, bots: () => [],
      pluginRoots: () => [{ plugin: "portable", root: portable }, { plugin: "native-claude", root: nativeClaude }],
      codex: probe,
    });
    const view = SkillsView.parse(await service.readView());
    const matrix = new Map(view.skills.map(row => [row.name, row.availableFrom]));
    expect(probe).toHaveBeenCalledWith(roots);
    expect(view.codexChecked).toBe(true);
    expect(matrix.get("review")).toEqual({ claude: ["native-claude"], codex: ["native-claude"], agy: ["native-claude"] });
    expect(readFileSync(join(profile, "config", "skills", "review", "SKILL.md"), "utf8")).toContain("review skill");
    expect(matrix.get("undiscovered")).toEqual({});
    expect(matrix.get("unmounted")).toEqual({ claude: ["portable"], agy: ["portable"] });
    expect(matrix.get(name)).toEqual({ claude: ["common-skills"], codex: ["~/.codex/skills"], agy: ["common-skills"] });
    expect(matrix.get("codex-only")).toEqual({ codex: ["~/.codex/skills"] });
    expect(matrix.get("report")).toEqual({ claude: ["common-skills", "portable"], codex: ["portable"], agy: ["portable"] });
    expect(matrix.get("claude-personal")).toEqual({});
  });

  it.skipIf(process.platform === "win32")("asks Codex about linked personal skills from an isolated home and keeps their source", async () => {
    const w = world();
    const name = "crazy-scientist-hillclimb";
    const userHome = join(w.home, ".codex");
    const personal = skill(join(userHome, "skills"), name, "Personal hillclimb");
    const userOnly = skill(join(userHome, "skills"), "only-native");
    const shared = skill(w.common, name, "Bundled hillclimb");
    const commonOnly = skill(w.common, "common-only");
    const hidden = [skill(join(userHome, "skills"), ".system"), skill(join(userHome, "skills"), ".hidden")];
    const toml = 'model = "test"';
    writeFileSync(join(userHome, "config.toml"), toml);
    const rpc = join(w.dir, "codex-fixture");
    writeFileSync(rpc, String.raw`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const home = process.env.CODEX_HOME;
const original = ${JSON.stringify(userHome)};
if (home === original || home === process.env.HOME || process.env.CODEX_SQLITE_HOME !== home) process.exit(2);
if (fs.realpathSync(process.cwd()) !== fs.realpathSync(home)) process.exit(5);
if (fs.readFileSync(path.join(home, "config.toml"), "utf8") !== ${JSON.stringify(toml)}) process.exit(6);
let roots = [];
let mountSeen = false;
const discover = folder => {
  const file = path.join(folder, "SKILL.md");
  return { name: path.basename(folder), path: fs.realpathSync(file), scope: "user", enabled: true };
};
readline.createInterface({ input: process.stdin }).on("line", line => {
  const req = JSON.parse(line);
  let result = {};
  if (req.method === "skills/extraRoots/set") {
    roots = req.params.extraRoots;
    if (roots.length !== 1 || roots[0] !== ${JSON.stringify(commonOnly)}) process.exit(3);
    mountSeen = true;
  }
  if (req.method === "skills/list") {
    if (req.params.cwds.length !== 1 || req.params.cwds[0] !== home) process.exit(7);
    if (req.params.forceReload && !mountSeen) process.exit(4);
    const dir = path.join(home, "skills");
    const names = fs.readdirSync(dir);
    if (names.some(name => name.startsWith("."))) process.exit(8);
    const personal = names.map(name => path.join(dir, name));
    result = { data: [{ skills: [...personal, ...roots].map(discover) }] };
  }
  if (req.id) process.stdout.write(JSON.stringify({ id: req.id, result }) + "\n");
});
`);
    chmodSync(rpc, 0o700);
    for (let run = 0; run < 10; run++) {
      const inventory = await discoverCodexSkills(rpc, [w.common], w.env, w.home, { scratchDir: w.dir });
      expect(inventory?.native).toEqual(new Set([personal, userOnly].map(path => realpathSync.native(join(path, "SKILL.md")))));
      expect(inventory?.mounted).not.toContain(realpathSync.native(join(shared, "SKILL.md")));
      expect(inventory?.mounted).toContain(realpathSync.native(join(commonOnly, "SKILL.md")));
      expect(readdirSync(w.dir).filter(name => name.startsWith("botling-skills-"))).toEqual([]);
      const list = listSkills({ dataDir: w.data, env: w.env, home: w.home, pluginRoots: [], pending: { add: [], remove: [], whenIdle: false }, codex: inventory });
      expect(list.find(row => row.name === name)?.availableFrom).toEqual({
        claude: ["common-skills"], codex: ["~/.codex/skills"], agy: ["common-skills"],
      });
      expect(list.find(row => row.name === "only-native")?.availableFrom).toEqual({ codex: ["~/.codex/skills"] });
    }
    for (const folder of hidden) expect(existsSync(join(folder, "SKILL.md"))).toBe(true);
  }, 15_000);

  it("caps distinct sources in a schema-valid matrix row", () => {
    const w = world();
    const pluginRoots = Array.from({ length: 21 }, (_, i) => {
      const root = join(w.dir, `plugin-${i}`);
      skill(root, "duplicate");
      return { plugin: `plugin-${i}`, root };
    });
    const list = listSkills({ dataDir: w.data, env: w.env, home: w.home, pluginRoots, pending: readPending({}) });
    expect(list[0]?.availableFrom?.claude).toEqual(pluginRoots.slice(0, 20).map(root => root.plugin));
  });

  it("a missing source and a link to nowhere are skipped", () => {
    const w = world();
    mkdirSync(w.user, { recursive: true });
    symlinkSync(join(w.dir, "gone"), join(w.user, "dangling"));
    expect(listSkills({ dataDir: w.data, env: w.env, home: w.home, pluginRoots: [], pending: { add: [], remove: [], whenIdle: false } })).toEqual([]);
  });
  it("a link to a skill folder is listed under its own name", () => {
    const w = world();
    const real = skill(join(w.dir, "elsewhere"), "linked", "Through a link");
    mkdirSync(w.common, { recursive: true });
    symlinkSync(real, join(w.common, "linked"));
    expect(listSkills({ dataDir: w.data, env: w.env, home: w.home, pluginRoots: [], pending: { add: [], remove: [], whenIdle: false } }).map((entry) => entry.name)).toEqual(["linked"]);
  });
});

describe("applyCommon (the shared folder)", () => {
  it("links an added skill to where it lives (the folder it was found in, not a copy)", () => {
    const w = world();
    const real = skill(w.user, "colab-ops");
    const done = applyCommon({ dataDir: w.data, env: w.env, home: w.home, pending: { add: ["colab-ops"], remove: [], whenIdle: false } });
    expect(done).toEqual({ add: ["colab-ops"], remove: [], failed: [] });
    expect(lstatSync(join(w.common, "colab-ops")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(w.common, "colab-ops"))).toBe(real);
    expect(existsSync(join(w.common, "colab-ops", "SKILL.md"))).toBe(true);
  });
  it("an added skill that is already there is left as it is (done, nothing replaced)", () => {
    const w = world();
    skill(w.user, "a");
    skill(w.common, "a", "the copy that is there");
    expect(applyCommon({ dataDir: w.data, env: w.env, home: w.home, pending: { add: ["a"], remove: [], whenIdle: false } })).toEqual({ add: ["a"], remove: [], failed: [] });
    expect(lstatSync(join(w.common, "a")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(w.common, "a", "SKILL.md"), "utf8")).toContain("the copy that is there");
  });
  it("an added skill with no source fails and nothing is made", () => {
    const w = world();
    expect(applyCommon({ dataDir: w.data, env: w.env, home: w.home, pending: { add: ["nope"], remove: [], whenIdle: false } })).toEqual({ add: [], remove: [], failed: ["nope"] });
    expect(existsSync(join(w.common, "nope"))).toBe(false);
  });
  it("removing a link removes only the link; the skill it pointed at stays", () => {
    const w = world();
    const real = skill(w.user, "a");
    mkdirSync(w.common, { recursive: true });
    symlinkSync(real, join(w.common, "a"));
    expect(applyCommon({ dataDir: w.data, env: w.env, home: w.home, pending: { add: [], remove: ["a"], whenIdle: false } })).toEqual({ add: [], remove: ["a"], failed: [] });
    expect(existsSync(join(w.common, "a"))).toBe(false);
    expect(existsSync(join(real, "SKILL.md"))).toBe(true);
  });
  it("removing a copy moves it to special-skills: still a skill a bot can be given, nothing deleted", () => {
    const w = world();
    skill(w.common, "clean-flowchart", "the copy");
    expect(applyCommon({ dataDir: w.data, env: w.env, home: w.home, pending: { add: [], remove: ["clean-flowchart"], whenIdle: false } })).toEqual({ add: [], remove: ["clean-flowchart"], failed: [] });
    expect(existsSync(join(w.common, "clean-flowchart"))).toBe(false);
    expect(readFileSync(join(w.special, "clean-flowchart", "SKILL.md"), "utf8")).toContain("the copy");
  });
  it("a copy whose name special-skills already has is not moved over it: failed, left in place", () => {
    const w = world();
    skill(w.common, "dup", "in common");
    skill(w.special, "dup", "in special");
    expect(applyCommon({ dataDir: w.data, env: w.env, home: w.home, pending: { add: [], remove: ["dup"], whenIdle: false } })).toEqual({ add: [], remove: [], failed: ["dup"] });
    expect(readFileSync(join(w.common, "dup", "SKILL.md"), "utf8")).toContain("in common");
    expect(readFileSync(join(w.special, "dup", "SKILL.md"), "utf8")).toContain("in special");
  });
  it("removing a skill that is not in the folder is done (nothing to do)", () => {
    const w = world();
    expect(applyCommon({ dataDir: w.data, env: w.env, home: w.home, pending: { add: [], remove: ["ghost"], whenIdle: false } })).toEqual({ add: [], remove: ["ghost"], failed: [] });
  });
  it("a name with a path in it never reaches the file system", () => {
    const w = world();
    skill(w.dir, "outside");
    const done = applyCommon({ dataDir: w.data, env: w.env, home: w.home, pending: { add: ["../outside"], remove: ["../outside", "."], whenIdle: false } });
    expect(done.add).toEqual([]); expect(done.remove).toEqual([]);
    expect(existsSync(join(w.dir, "outside", "SKILL.md"))).toBe(true);
  });
  it("the shared folder being a link elsewhere (the user's own skills) is not followed: every edit fails, nothing there is moved or linked", () => {
    const w = world();
    const mine = join(w.dir, "my-skills");
    skill(mine, "keep-me", "the user's own folder");
    skill(w.user, "colab-ops");
    symlinkSync(mine, w.common);
    const done = applyCommon({ dataDir: w.data, env: w.env, home: w.home, pending: { add: ["colab-ops"], remove: ["keep-me"], whenIdle: false } });
    expect(done).toEqual({ add: [], remove: [], failed: ["keep-me", "colab-ops"] });
    expect(readFileSync(join(mine, "keep-me", "SKILL.md"), "utf8")).toContain("the user's own folder");
    expect(existsSync(join(mine, "colab-ops"))).toBe(false);
    expect(existsSync(join(w.special, "keep-me"))).toBe(false);
  });
  it("a copy is not moved into a special-skills folder that is a link elsewhere", () => {
    const w = world();
    skill(w.common, "c", "the copy");
    const elsewhere = join(w.dir, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(elsewhere, w.special);
    expect(applyCommon({ dataDir: w.data, env: w.env, home: w.home, pending: { add: [], remove: ["c"], whenIdle: false } })).toEqual({ add: [], remove: [], failed: ["c"] });
    expect(readFileSync(join(w.common, "c", "SKILL.md"), "utf8")).toContain("the copy");
    expect(existsSync(join(elsewhere, "c"))).toBe(false);
  });
  it("a link in the shared folder that leads to no skill any more gives way to the new link", () => {
    const w = world();
    const real = skill(w.user, "ego-browser");
    mkdirSync(w.common, { recursive: true });
    symlinkSync(join(w.dir, "moved-away"), join(w.common, "ego-browser"));
    expect(applyCommon({ dataDir: w.data, env: w.env, home: w.home, pending: { add: ["ego-browser"], remove: [], whenIdle: false } })).toEqual({ add: ["ego-browser"], remove: [], failed: [] });
    expect(readlinkSync(join(w.common, "ego-browser"))).toBe(real);
    expect(existsSync(join(w.common, "ego-browser", "SKILL.md"))).toBe(true);
  });
  it("a dangling link with no source to link stays (failed), and a folder without SKILL.md is never replaced", () => {
    const w = world();
    mkdirSync(w.common, { recursive: true });
    symlinkSync(join(w.dir, "moved-away"), join(w.common, "gone"));
    skill(w.user, "half");
    mkdirSync(join(w.common, "half", "notes"), { recursive: true });
    expect(applyCommon({ dataDir: w.data, env: w.env, home: w.home, pending: { add: ["gone", "half"], remove: [], whenIdle: false } })).toEqual({ add: [], remove: [], failed: ["gone", "half"] });
    expect(lstatSync(join(w.common, "gone")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(w.common, "half")).isDirectory()).toBe(true);
    expect(existsSync(join(w.common, "half", "notes"))).toBe(true);
  });
});

/** A service over the world, with the bots we say and no timer of its own. */
function service(w: ReturnType<typeof world>, bots: SkillsBotRow[], plugins: { plugin: string; root: string }[] = []) {
  let now = 1_000;
  const logs: string[] = [];
  const changes = { n: 0 };
  const svc = new SkillsService({ dataDir: w.data, settingsFile: w.settings, env: w.env, home: w.home, bots: () => bots, pluginRoots: () => plugins, now: () => (now += 1), log: (line) => logs.push(line), timers: false, changed: () => { changes.n += 1; } });
  const raw = () => JSON.parse(existsSync(w.settings) ? readFileSync(w.settings, "utf8") : "{}") as Record<string, unknown>;
  return { svc, bots, logs, raw, changes };
}
const row = (id: string, over: Partial<SkillsBotRow> = {}): SkillsBotRow => ({ id, name: `Bot ${id}`, folder: `/nowhere/${id}`, parent: null, role: "bot", working: false, ...over });

describe("SkillsService", () => {
  it.each(["absent", "null", "rejected", "throws"])("keeps Codex unknown when the probe is %s", async kind => {
    const w = world();
    skill(w.common, "shared");
    const codex = kind === "absent" ? undefined : () => {
      if (kind === "throws") throw new Error("probe failed");
      return kind === "rejected" ? Promise.reject(new Error("probe failed")) : Promise.resolve(null);
    };
    const svc = new SkillsService({ dataDir: w.data, settingsFile: w.settings, env: w.env, home: w.home, pluginRoots: () => [], bots: () => [], codex });
    const view = await svc.readView();
    expect(view.codexChecked).not.toBe(true);
    expect(view.skills[0]?.availableFrom).toEqual({ claude: ["common-skills"], agy: ["common-skills"] });
  });

  it("joins in-flight reads and caches by roots and personal skill changes for 30 seconds", async () => {
    const w = world();
    const roots: { plugin: string; root: string }[] = [];
    const inventory = { native: new Set<string>(), mounted: new Set<string>() };
    let release!: (value: typeof inventory) => void;
    const pending = new Promise<typeof inventory>(resolve => { release = resolve; });
    const codex = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(inventory);
    let now = 1000;
    const svc = new SkillsService({ dataDir: w.data, settingsFile: w.settings, env: w.env, home: w.home,
      pluginRoots: () => roots, bots: () => [], codex, now: () => now });
    const first = svc.readView(), second = svc.readView();
    release(inventory);
    expect((await Promise.all([first, second])).map(view => view.codexChecked)).toEqual([true, true]);
    expect(codex).toHaveBeenCalledTimes(1);
    await svc.readView();
    expect(codex).toHaveBeenCalledTimes(1);
    skill(join(w.home, ".codex", "skills"), "new");
    await svc.readView();
    expect(codex).toHaveBeenCalledTimes(2);
    roots.push({ plugin: "extra", root: join(w.dir, "extra") });
    await svc.readView();
    expect(codex).toHaveBeenCalledTimes(3);
    now += 30_000;
    await svc.readView();
    expect(codex).toHaveBeenCalledTimes(4);
  });

  it("refuses to share or assign skills installed only for Codex", () => {
    const w = world();
    skill(join(w.home, ".codex", "skills"), "native");
    const { svc } = service(w, [row("A")]);
    expect(() => svc.setBot("A", "native", true)).toThrow(ContractError);
    expect(() => svc.common("native", "add")).toThrow(ContractError);
    expect(existsSync(w.settings)).toBe(false);
  });

  it("uses the direct Claude root and the placed root for Codex and Antigravity", async () => {
    const w = world();
    const direct = join(w.dir, "direct");
    const placed = join(w.dir, "placed");
    skill(direct, "direct-only");
    const file = join(skill(placed, "placed-only"), "SKILL.md");
    const codexSkills = vi.fn(async () => ({ native: new Set<string>(), mounted: new Set([file]) }));
    const skillPlace = vi.fn(() => placed);
    const host = {
      options: { dataDir: w.data, skills: { codex: codexSkills } }, bots: new Map(), skillPlace,
      plugins: { registry: { skillRoots: () => [{ plugin: "native-plugin", root: direct, claude: true }] } },
    };
    const view = await new CoreSkills(host as never).service.readView();
    expect(skillPlace).toHaveBeenCalledWith("native-plugin", direct, false);
    expect(codexSkills).toHaveBeenCalledWith([placed]);
    expect(view.skills.find(skill => skill.name === "direct-only")?.availableFrom).toEqual({ claude: ["native-plugin"] });
    expect(view.skills.find(skill => skill.name === "placed-only")?.availableFrom).toEqual({ agy: ["native-plugin"], codex: ["native-plugin"] });
  });

  it("view: bots with their special skills (including ones no source has), what runs, the cap and the common names", () => {
    const w = world();
    skill(w.common, "ego-browser");
    skill(w.user, "colab-ops");
    writeFileSync(w.settings, JSON.stringify({ botSkills: { A: ["colab-ops", "lost-skill"] } }));
    const { svc } = service(w, [row("A"), row("B", { working: true, role: "manager" })]);
    const view = svc.view();
    expect(view.common).toEqual(["ego-browser"]);
    expect(view.max).toBe(12);
    expect(view.bots.map((bot) => [bot.id, bot.running, bot.special, bot.role])).toEqual([["A", false, ["colab-ops", "lost-skill"], "bot"], ["B", true, [], "manager"]]);
    expect(view.running).toEqual([{ id: "B", name: "Bot B" }]);
    expect(view.pending).toEqual({ add: [], remove: [], whenIdle: false });
    expect(view.lastApplied).toBeNull();
    expect(() => SkillsView.parse(view)).not.toThrow();
  });

  it("setBot writes botSkills for that bot only, refusing an unknown bot, a skill no source has, and a skill that is shared already", () => {
    const w = world();
    skill(w.user, "colab-ops");
    skill(w.common, "ego-browser");
    const { svc, raw } = service(w, [row("A"), row("B")]);
    const view = svc.setBot("A", "colab-ops", true);
    expect(raw().botSkills).toEqual({ A: ["colab-ops"] });
    expect(view.bots.find((bot) => bot.id === "A")!.special).toEqual(["colab-ops"]);
    expect(view.bots.find((bot) => bot.id === "B")!.special).toEqual([]);
    expect(() => svc.setBot("Z", "colab-ops", true)).toThrow(ContractError);
    expect(() => svc.setBot("A", "not-installed", true)).toThrow(ContractError);
    expect(() => svc.setBot("A", "ego-browser", true)).toThrow(ContractError);
    svc.setBot("A", "colab-ops", false);
    expect(raw().botSkills).toBeUndefined();
    // A skill that has gone from every source can still be taken away.
    writeFileSync(w.settings, JSON.stringify({ botSkills: { A: ["lost"] } }));
    svc.setBot("A", "lost", false);
    expect(raw().botSkills).toBeUndefined();
  });

  it("the bots are told to look at their stamp after a special skill changes and after the shared list is applied, not after a mere mark", () => {
    const w = world();
    skill(w.user, "s1");
    skill(w.user, "s2");
    const { svc, changes, bots } = service(w, [row("A")]);
    svc.setBot("A", "s1", true);
    expect(changes.n).toBe(1);
    svc.setBot("A", "s1", true); // the same again: no change
    expect(changes.n).toBe(1);
    bots[0]!.working = true;
    svc.common("s2", "add");
    expect(changes.n).toBe(1);
    svc.apply("now", ["A"]);
    expect(changes.n).toBe(2);
  });

  it("setBot keeps the other keys of settings.json", () => {
    const w = world();
    skill(w.user, "s1");
    writeFileSync(w.settings, JSON.stringify({ language: "zh-Hant", other: { deep: [1] } }));
    service(w, [row("A")]).svc.setBot("A", "s1", true);
    expect(JSON.parse(readFileSync(w.settings, "utf8"))).toEqual({ language: "zh-Hant", other: { deep: [1] }, botSkills: { A: ["s1"] } });
  });

  it("common add with no bot running applies at once and says it did by itself", () => {
    const w = world();
    skill(w.user, "colab-ops");
    const { svc, raw } = service(w, [row("A")]);
    const view = svc.common("colab-ops", "add");
    expect(existsSync(join(w.common, "colab-ops", "SKILL.md"))).toBe(true);
    expect(view.common).toEqual(["colab-ops"]);
    expect(view.pending).toEqual({ add: [], remove: [], whenIdle: false });
    expect(raw().skillsPending).toBeUndefined();
    expect(view.lastApplied).toMatchObject({ add: ["colab-ops"], remove: [], failed: [], bots: 1, auto: true });
  });

  it("common add with a bot running only marks it pending: the folder is untouched", () => {
    const w = world();
    skill(w.user, "colab-ops");
    const { svc, raw } = service(w, [row("A"), row("B", { working: true })]);
    const view = svc.common("colab-ops", "add");
    expect(existsSync(join(w.common, "colab-ops"))).toBe(false);
    expect(view.pending).toEqual({ add: ["colab-ops"], remove: [], whenIdle: false });
    expect(view.skills.find((entry) => entry.name === "colab-ops")!.pending).toBe("add");
    expect(raw().skillsPending).toEqual({ add: ["colab-ops"], remove: [], whenIdle: false });
    // undo drops the mark
    expect(svc.common("colab-ops", "undo").pending).toEqual({ add: [], remove: [], whenIdle: false });
    expect(raw().skillsPending).toBeUndefined();
  });

  it("apply now is refused when a running bot is not among those the page showed; fails closed without `seen`", () => {
    const w = world();
    skill(w.user, "colab-ops");
    const { svc, bots } = service(w, [row("A", { working: true })]);
    svc.common("colab-ops", "add");
    expect(() => svc.apply("now")).toThrow(ContractError);
    expect(() => svc.apply("now", [])).toThrow(ContractError);
    expect(() => svc.apply("now", ["other"])).toThrow(ContractError);
    expect(existsSync(join(w.common, "colab-ops"))).toBe(false);
    // A second bot started after the page looked: refused again.
    bots.push(row("B", { working: true }));
    expect(() => svc.apply("now", ["A"])).toThrow(ContractError);
    const view = svc.apply("now", ["A", "B"]);
    expect(existsSync(join(w.common, "colab-ops", "SKILL.md"))).toBe(true);
    expect(view.pending).toEqual({ add: [], remove: [], whenIdle: false });
    expect(view.lastApplied).toMatchObject({ add: ["colab-ops"], bots: 2, auto: false });
  });

  it("a running sub bot is seen when the page showed it or its parent", () => {
    const w = world();
    skill(w.user, "a");
    const { svc } = service(w, [row("P"), row("S", { parent: "P", working: true })]);
    svc.common("a", "add");
    expect(() => svc.apply("now", ["X"])).toThrow(ContractError);
    expect(svc.view().bots.find((bot) => bot.id === "P")!.running).toBe(true); // the page shows the parent as running
    expect(svc.apply("now", ["P"]).lastApplied).toMatchObject({ add: ["a"], auto: false });
  });

  it("apply now with nothing running needs no `seen`, and with nothing pending is no change", () => {
    const w = world();
    skill(w.user, "a");
    const { svc } = service(w, [row("A")]);
    expect(svc.apply("now").lastApplied).toBeNull();
    expect(svc.apply("whenIdle").pending.whenIdle).toBe(false); // nothing to wait for
  });

  it("whenIdle waits, then applies by itself on the first tick with no bot running (auto)", () => {
    const w = world();
    skill(w.user, "colab-ops");
    const { svc, bots, raw } = service(w, [row("A", { working: true })]);
    svc.common("colab-ops", "add");
    expect(svc.apply("whenIdle").pending).toEqual({ add: ["colab-ops"], remove: [], whenIdle: true });
    expect(raw().skillsPending).toMatchObject({ whenIdle: true });
    svc.tick();
    expect(existsSync(join(w.common, "colab-ops"))).toBe(false);
    bots[0]!.working = false;
    svc.tick();
    expect(existsSync(join(w.common, "colab-ops", "SKILL.md"))).toBe(true);
    expect(svc.view().lastApplied).toMatchObject({ add: ["colab-ops"], auto: true });
    expect(svc.view().pending.whenIdle).toBe(false);
  });

  it("a tick does nothing unless the user chose to wait", () => {
    const w = world();
    skill(w.user, "a");
    const { svc, bots } = service(w, [row("A", { working: true })]);
    svc.common("a", "add");
    bots[0]!.working = false;
    svc.tick();
    expect(existsSync(join(w.common, "a"))).toBe(false);
  });

  it("the state is checked again at the tick: a bot that started after the check holds the apply back", () => {
    const w = world();
    skill(w.user, "a");
    const { svc, bots } = service(w, [row("A", { working: true })]);
    svc.common("a", "add");
    svc.apply("whenIdle");
    bots[0]!.working = false;
    bots.push(row("B", { working: true }));
    svc.tick();
    expect(existsSync(join(w.common, "a"))).toBe(false);
  });

  it("cancel drops every pending edit and the wait", () => {
    const w = world();
    skill(w.user, "a");
    skill(w.common, "b");
    const { svc, raw } = service(w, [row("A", { working: true })]);
    svc.common("a", "add"); svc.common("b", "remove"); svc.apply("whenIdle");
    const view = svc.apply("cancel");
    expect(view.pending).toEqual({ add: [], remove: [], whenIdle: false });
    expect(raw().skillsPending).toBeUndefined();
    expect(existsSync(join(w.common, "b", "SKILL.md"))).toBe(true);
  });

  it("an edit that fails is reported in lastApplied and dropped from the pending list", () => {
    const w = world();
    skill(w.user, "a");
    const { svc } = service(w, [row("A", { working: true })]);
    svc.common("a", "add");
    // The skill goes away between the mark and the apply.
    rmSync(join(w.user, "a"), { recursive: true, force: true });
    const view = svc.apply("now", ["A"]);
    expect(view.lastApplied).toMatchObject({ add: [], failed: ["a"] });
    expect(view.pending).toEqual({ add: [], remove: [], whenIdle: false });
  });

  it("resume: pending edits left from an earlier run wait for idle", () => {
    const w = world();
    skill(w.user, "a");
    writeFileSync(w.settings, JSON.stringify({ skillsPending: { add: ["a"], remove: [], whenIdle: false } }));
    const { svc, raw } = service(w, [row("A")]);
    svc.resume();
    expect(raw().skillsPending).toMatchObject({ whenIdle: true });
    svc.tick();
    expect(existsSync(join(w.common, "a", "SKILL.md"))).toBe(true);
  });

  it("a settings.json that is there but cannot be read refuses every change and is left as it was (never written over)", () => {
    for (const text of ["{ not json", "[1, 2]", "null"]) {
      const w = world();
      skill(w.user, "a");
      skill(w.common, "b");
      writeFileSync(w.settings, text);
      const { svc, changes } = service(w, [row("A")]);
      expect(() => svc.common("a", "add"), text).toThrow(ContractError);
      expect(() => svc.apply("cancel"), text).toThrow(ContractError);
      expect(() => svc.apply("whenIdle"), text).toThrow(ContractError);
      expect(() => svc.setBot("A", "a", true), text).toThrow(ContractError);
      expect(() => svc.resume(), text).not.toThrow(); // the core's start is never stopped by it
      expect(svc.view().common, text).toEqual(["b"]); // the page still shows what there is
      expect(readFileSync(w.settings, "utf8")).toBe(text);
      expect(existsSync(join(w.common, "a"))).toBe(false);
      expect(changes.n).toBe(0);
    }
  });

  it("no settings.json is no settings, and an edit that changes nothing writes nothing", () => {
    const w = world();
    skill(w.user, "a");
    skill(w.common, "b");
    const { svc } = service(w, [row("A", { working: true })]);
    expect(svc.view().pending).toEqual({ add: [], remove: [], whenIdle: false });
    svc.apply("cancel");
    svc.common("a", "undo");
    svc.common("b", "add"); // shared already
    svc.resume();
    expect(existsSync(w.settings)).toBe(false);
    svc.common("a", "add");
    expect(JSON.parse(readFileSync(w.settings, "utf8"))).toEqual({ skillsPending: { add: ["a"], remove: [], whenIdle: false } });
  });

  it("a plugin's skill is listed but cannot be made shared or given to one bot", () => {
    const w = world();
    skill(join(w.dir, "plug"), "botling-report");
    const { svc } = service(w, [row("A")], [{ plugin: "botling.report", root: join(w.dir, "plug") }]);
    expect(svc.view().skills.map((entry) => [entry.name, entry.source])).toEqual([["botling-report", "plugin"]]);
    expect(() => svc.common("botling-report", "add")).toThrow(ContractError);
    expect(() => svc.setBot("A", "botling-report", true)).toThrow(ContractError);
  });
});

describe("SkillsService clock", () => {
  afterEach(() => { vi.useRealTimers(); });
  const timed = (w: ReturnType<typeof world>, bots: SkillsBotRow[]) => new SkillsService({ dataDir: w.data, settingsFile: w.settings, env: w.env, home: w.home, bots: () => bots, pluginRoots: () => [] });

  it("a wait for idle looks again by itself and stops looking once applied", () => {
    vi.useFakeTimers();
    const w = world();
    skill(w.user, "a");
    const bots = [row("A", { working: true })];
    const svc = timed(w, bots);
    svc.common("a", "add");
    svc.apply("whenIdle");
    vi.advanceTimersByTime(9_000);
    expect(existsSync(join(w.common, "a"))).toBe(false);
    bots[0]!.working = false;
    vi.advanceTimersByTime(3_000);
    expect(existsSync(join(w.common, "a", "SKILL.md"))).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stop ends the clock and a second wait does not start a second one", () => {
    vi.useFakeTimers();
    const w = world();
    skill(w.user, "a"); skill(w.user, "b");
    const svc = timed(w, [row("A", { working: true })]);
    svc.common("a", "add"); svc.apply("whenIdle");
    svc.common("b", "add"); svc.apply("whenIdle");
    expect(vi.getTimerCount()).toBe(1);
    svc.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("botAtWork (what running means for Settings → Skills)", () => {
  const member = (working = false, subagents = 0) => ({ working, subagents: { running: Array.from({ length: subagents }) } });
  it("a turn of any head, or a subagent still running, is at work; nothing else is", () => {
    expect(botAtWork({ members: [member()] })).toBe(false);
    expect(botAtWork({ members: [member(), member()] })).toBe(false);
    expect(botAtWork({ members: [member(true)] })).toBe(true);
    expect(botAtWork({ members: [member(), member(true)] })).toBe(true); // the partner head's turn
    expect(botAtWork({ members: [member(false, 1)] })).toBe(true); // a subagent with no turn
    expect(botAtWork({ members: [member(), member(false, 2)] })).toBe(true);
  });
});

describe("CoreSkills (the core's wiring)", () => {
  it("hands the service the bots with what running means (a partner head's turn, a subagent), the plugins' skill folders, and tells every bot to look at its stamp", () => {
    const w = world();
    skill(w.user, "s1");
    skill(join(w.dir, "plug"), "botling-report");
    const reloads: string[] = [];
    const bot = (id: string, members: { working: boolean; subagents: { running: unknown[] } }[], parent: string | null = null) => {
      const self = { profile: { id, name: `Bot ${id}`, folder: `/nowhere/${id}`, parent, role: "bot" }, members, working: members[0]!.working, subagents: members[0]!.subagents, reloadPlugins: () => reloads.push(id) };
      return self;
    };
    const quiet = { working: false, subagents: { running: [] } };
    const bots = new Map<string, unknown>([
      ["A", bot("A", [quiet])],
      ["B", bot("B", [quiet, { working: true, subagents: { running: [] } }])], // its partner head has a turn
      ["C", bot("C", [{ working: false, subagents: { running: [{}] } }])], // a subagent, no turn
      ["S", bot("S", [quiet], "A")],
    ]);
    const host = { options: { dataDir: w.data }, bots, skillPlace: (_plugin: string, root: string) => root, plugins: { registry: { skillRoots: () => [{ plugin: "botling.report", root: join(w.dir, "plug"), extra: 1 }] } }, log: () => {} };
    const saved = { home: process.env.HOME, claude: process.env.CLAUDE_CONFIG_DIR };
    process.env.HOME = w.home; process.env.CLAUDE_CONFIG_DIR = w.env.CLAUDE_CONFIG_DIR;
    try {
      const { service: svc } = new CoreSkills(host as never);
      const view = svc.view();
      expect(view.running.map((one) => one.id)).toEqual(["B", "C"]);
      expect(view.bots.map((one) => one.id)).toEqual(["A", "B", "C"]); // a sub bot is in its parent's row
      expect(view.skills.find((one) => one.name === "botling-report")).toMatchObject({ source: "plugin", where: "botling.report" });
      svc.setBot("A", "s1", true);
      expect(reloads.sort()).toEqual(["A", "B", "C", "S"]);
    } finally {
      if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home;
      if (saved.claude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.claude;
    }
  });
});

describe("commonSkillsStamp", () => {
  it("names each shared skill with its real folder, sorted; nothing for no folder, a hidden entry or a folder without SKILL.md", () => {
    const w = world();
    expect(commonSkillsStamp(w.common)).toEqual([]);
    const real = skill(w.user, "b-skill");
    skill(w.common, "a-skill");
    mkdirSync(w.common, { recursive: true });
    symlinkSync(real, join(w.common, "b-skill"));
    mkdirSync(join(w.common, "empty"));
    skill(w.common, ".hidden");
    expect(commonSkillsStamp(w.common)).toEqual([`common:a-skill=${realpathSync.native(join(w.common, "a-skill"))}`, `common:b-skill=${realpathSync.native(real)}`]);
  });
});
