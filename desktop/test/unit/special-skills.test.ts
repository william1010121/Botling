// M8b: special skills, the skills one bot is given by name besides the common set (src/core/special-skills.ts; settings.json `botSkills`).
// What these tests pin:
//  - the setting: by folder (project bot or bot of its own, never its sub bots) and by id; a malformed or unsafe value is none;
//  - the skills are found in the sources in order, only with a SKILL.md; the Claude plugin folder is made for the bot that has them and no other;
//  - the text: the special skills are the very last lines of a v2 text, everything before them is byte for byte the text without them, and without
//    skills (or for any other engine) nothing about them is in the text;
//  - the default common skill list agrees with the seed script.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { composeSystem, fragmentById, makeContext, normalize } from "../../src/core/prompt-arch";
import { Core } from "../../src/core/server";
import type { Bot } from "../../src/core/bot";
import { saveProjectRow } from "../../src/core/projects";
import { Layout } from "../../src/core/store/workspace";
import { tempDir } from "../helpers";
import { SPECIAL_SKILLS_CLAUDE_PLUGIN, specialSkillsText } from "../../src/core/prompt-arch/words";
import { botPrompts, CORE_SLOT_ENTRIES, desktopPrompts } from "../../src/core/prompts";
import { DEFAULT_ORCHESTRATION_RULES } from "../../src/core/orchestration/default-rules";
import { COMMON_SKILLS_DEFAULT, claudePluginName } from "../../src/core/plugins/engine-skills";
import { CoreSend } from "../../src/core/server/send";
import { SPECIAL_SKILLS_MAX, SPECIAL_SKILLS_PLUGIN, resolveSpecialSkills, specialSkillDirs, specialSkillNames, specialSkillSources, specialSkillsStamp } from "../../src/core/special-skills";

vi.mock("../../src/core/agent/agy-capabilities", () => ({ agyWorkerRuntimeEnabled: () => true }));

const roots: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "botling-special-skills-")); roots.push(dir); return dir; };
afterAll(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });
const skill = (root: string, name: string) => { mkdirSync(join(root, name), { recursive: true }); writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n`); return join(root, name); };

describe("the botSkills setting", () => {
  const folder = temp();
  const raw = { botSkills: { [folder]: ["colab-ops"], "SUB-ID": ["ego-browser", "colab-ops"] } };
  it("a folder key is the project bot (or the bot of its own) working there; an id key is that one bot, a sub bot too", () => {
    expect(specialSkillNames(raw, { id: "PROJECT-ID", folder })).toEqual(["colab-ops"]);
    expect(specialSkillNames(raw, { id: "SUB-ID", folder, parent: "PROJECT-ID" })).toEqual(["ego-browser", "colab-ops"]);
    // A sub bot shares the project's folder but is not given the project bot's skills by it.
    expect(specialSkillNames(raw, { id: "OTHER-SUB", folder, parent: "PROJECT-ID" })).toEqual([]);
    expect(specialSkillNames(raw, { id: "OTHER", folder: temp() })).toEqual([]);
  });
  it("a symlink to the folder is the folder; a relative key never matches", () => {
    const link = join(temp(), "link");
    symlinkSync(folder, link);
    expect(specialSkillNames({ botSkills: { [link]: ["colab-ops"] } }, { id: "A", folder })).toEqual(["colab-ops"]);
    expect(specialSkillNames({ botSkills: { colab: ["colab-ops"] } }, { id: "A", folder: "colab" })).toEqual([]);
  });
  it("none without the setting, and none from a malformed one", () => {
    for (const value of [undefined, null, 7, "colab-ops", ["colab-ops"], { [folder]: "colab-ops" }, { [folder]: { 0: "colab-ops" } }]) {
      expect(specialSkillNames(value === undefined ? {} : { botSkills: value }, { id: "A", folder }), JSON.stringify(value)).toEqual([]);
    }
    expect(specialSkillNames(undefined, { id: "A", folder })).toEqual([]);
  });
  it("only folder-name-safe names, once each, at most SPECIAL_SKILLS_MAX; keys that are built-ins are no key (CS-01)", () => {
    const many = Array.from({ length: SPECIAL_SKILLS_MAX + 5 }, (_, i) => `skill-${i}`);
    expect(specialSkillNames({ botSkills: { A: ["../etc", "a/b", ".", "..", "", " x", "a b", "x\ny", 3, null, "ok", "ok", "Ok.v2_1"] } }, { id: "A" })).toEqual(["ok", "Ok.v2_1"]);
    expect(specialSkillNames({ botSkills: { A: many } }, { id: "A" })).toHaveLength(SPECIAL_SKILLS_MAX);
    for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty"]) expect(specialSkillNames({ botSkills: {} }, { id }), id).toEqual([]);
  });
  it("a folder key and an id key for the same bot are one list", () => {
    expect(specialSkillNames({ botSkills: { A: ["one", "two"], [folder]: ["two", "three"] } }, { id: "A", folder })).toEqual(["one", "two", "three"]);
  });
});

describe("finding the skills", () => {
  it("looks in the sources in order and needs a folder with a SKILL.md (a link to one counts; its real folder is given)", () => {
    const first = temp(), second = temp(), outside = temp();
    skill(first, "in-first"); skill(second, "in-first"); skill(second, "in-second");
    mkdirSync(join(first, "no-skill-file"));
    const real = skill(outside, "owner-folder");
    symlinkSync(real, join(second, "linked"));
    const found = resolveSpecialSkills(["in-first", "in-second", "linked", "no-skill-file", "missing", "../x"], [first, second]);
    expect(found.map((entry) => entry.name)).toEqual(["in-first", "in-second", "linked"]);
    expect(found[0]!.folder).toBe(realpathSync.native(join(first, "in-first")));
    expect(found[2]!.folder.endsWith("owner-folder")).toBe(true);
  });
  it("the sources are the app's own folder, then the user's Claude skills, then ~/.agents/skills", () => {
    expect(specialSkillSources("/data", {}, "/home/u")).toEqual(["/data/special-skills", "/home/u/.claude/skills", "/home/u/.agents/skills"]);
    expect(specialSkillSources("/data", { CLAUDE_CONFIG_DIR: " /cfg " }, "/home/u")[1]).toBe("/cfg/skills");
  });
  it("the stamp names each skill and where it is, so a change restarts the head", () => {
    expect(specialSkillsStamp([])).toEqual([]);
    expect(specialSkillsStamp([{ name: "a", folder: "/x/a" }])).toEqual(["special:a=/x/a"]);
  });
});

describe("the Claude plugin folder of a bot's special skills", () => {
  it("is a plugin named botling-special whose skills are links to the found folders, one folder per bot", () => {
    const data = temp(), sources = temp();
    const colab = skill(sources, "colab-ops");
    const made = specialSkillDirs(data, "BOT-A", [{ name: "colab-ops", folder: colab }]);
    const [dir, ...rest] = made.dirs;
    expect(made.linked).toEqual(["colab-ops"]);
    expect(rest).toEqual([]);
    expect(dir).toBe(join(data, "plugin-skills", "special", "BOT-A", "claude", SPECIAL_SKILLS_PLUGIN));
    expect(JSON.parse(readFileSync(join(dir!, ".claude-plugin", "plugin.json"), "utf8")).name).toBe(SPECIAL_SKILLS_CLAUDE_PLUGIN);
    expect(readFileSync(join(dir!, "skills", "colab-ops", "SKILL.md"), "utf8")).toContain("name: colab-ops");
    expect(specialSkillDirs(data, "BOT-B", [])).toEqual({ dirs: [], linked: [] });
    expect(existsSync(join(data, "plugin-skills", "special", "BOT-B"))).toBe(false);
  });
  it("the prompt's plugin name is the one Claude gives the plugin", () => {
    expect(claudePluginName(SPECIAL_SKILLS_PLUGIN)).toBe(SPECIAL_SKILLS_CLAUDE_PLUGIN);
  });
  it("a skill taken out of the setting loses its link (only links are removed), and a bot with none gets no folder", () => {
    const data = temp(), sources = temp();
    const a = skill(sources, "a"), b = skill(sources, "b");
    specialSkillDirs(data, "BOT", [{ name: "a", folder: a }, { name: "b", folder: b }]);
    const root = join(data, "plugin-skills", "special", "BOT", "skills");
    writeFileSync(join(root, "keep.txt"), "mine");
    expect(readdirSync(root).sort()).toEqual(["a", "b", "keep.txt"]);
    expect(specialSkillDirs(data, "BOT", [{ name: "a", folder: a }]).dirs).toHaveLength(1);
    expect(readdirSync(root).sort()).toEqual(["a", "keep.txt"]);
    expect(specialSkillDirs(data, "BOT", []).dirs).toEqual([]);
    expect(readdirSync(root)).toEqual(["keep.txt"]);
    // The owner's folder is never touched by a removal.
    expect(lstatSync(a).isDirectory()).toBe(true);
  });
  it("an id that is not a safe path part gets nothing", () => {
    const data = temp();
    const a = skill(temp(), "a");
    for (const id of ["..", "a/b", "", null, undefined, "x y"]) expect(specialSkillDirs(data, id as never, [{ name: "a", folder: a }]), String(id)).toEqual({ dirs: [], linked: [] });
    expect(existsSync(join(data, "plugin-skills"))).toBe(false);
  });
});

describe("only the bot that has them gets them (CoreSend.agentWiring)", () => {
  const data = temp();
  const colabFolder = temp(), otherFolder = temp();
  skill(join(data, "special-skills"), "colab-ops");
  const registry = { claudeParts: () => [], plugins: [], skillRoots: () => [], contributions: () => [], secretEnvironments: () => [] };
  const settings = { botSkills: { [colabFolder]: ["colab-ops", "not-installed"] } };
  const fake = { host: { plugins: { registry, agentCommands: () => [] }, options: { dataDir: data } }, skillPlace: CoreSend.prototype.skillPlace, settingsFile: () => settings, specialSkills: CoreSend.prototype.specialSkills, specialSkillsReady: CoreSend.prototype.specialSkillsReady };
  const wire = (bot?: { id: string; folder: string; parent?: string | null }) => CoreSend.prototype.agentWiring.call(fake as never, bot);

  it("the colab bot's dirs end with its special skills; every other bot, a sub bot of it, and a call without a bot have none", () => {
    const colab = wire({ id: "COLAB-ID", folder: colabFolder });
    expect(colab.dirs).toEqual([join(data, "plugin-skills", "special", "COLAB-ID", "claude", SPECIAL_SKILLS_PLUGIN)]);
    expect(readdirSync(join(colab.dirs[0]!, "skills"))).toEqual(["colab-ops"]);
    expect(wire({ id: "OTHER-ID", folder: otherFolder }).dirs).toEqual([]);
    expect(wire({ id: "COLAB-SUB", folder: colabFolder, parent: "COLAB-ID" }).dirs).toEqual([]);
    expect(wire().dirs).toEqual([]);
    expect(existsSync(join(data, "plugin-skills", "special", "OTHER-ID"))).toBe(false);
  });
  it("the special folder comes after the common one and the plugins' own, so those dirs are the same as for a bot without special skills", () => {
    const common = join(data, "common-skills");
    skill(common, "ego-browser");
    const without = wire({ id: "OTHER-ID", folder: otherFolder }).dirs, withSpecial = wire({ id: "COLAB-ID", folder: colabFolder }).dirs;
    expect(without).toHaveLength(1);
    expect(withSpecial.slice(0, without.length)).toEqual(without);
    expect(withSpecial).toHaveLength(without.length + 1);
    // Codex's and Antigravity's roots are shared by every bot: nothing special in them.
    expect(wire({ id: "COLAB-ID", folder: colabFolder }).skillRoots).toEqual(wire({ id: "OTHER-ID", folder: otherFolder }).skillRoots);
  });
});

describe("the text", () => {
  const profile = { name: "colab", role: "manager" as const, folder: "/p/colab", memoryPath: ".bot/memory.md", job: null, instructions: "Prefer small diffs.\nKeep tests quick.", id: "mgr-id" };
  const base = botPrompts({ profile });
  const text = (specialSkills?: readonly string[], engine: "claude" | "codex" = "claude") =>
    desktopPrompts(engine === "claude" ? base : botPrompts({ profile, engine }), { ...profile, ...(specialSkills ? { specialSkills } : {}) }, engine, true, CORE_SLOT_ENTRIES, DEFAULT_ORCHESTRATION_RULES).system;
  const CLOSE = "\n</bot>";

  it("is absent when there are no special skills (none, an empty list, or another engine)", () => {
    const plain = text();
    expect(text([])).toBe(plain);
    expect(plain).not.toContain("special skills");
    expect(plain).not.toContain(SPECIAL_SKILLS_CLAUDE_PLUGIN);
    expect(text(["colab-ops"], "codex")).toBe(text(undefined, "codex"));
  });
  it("is the last thing in the text: after <bot>'s facts and the user's instructions, inside the last section", () => {
    const withSkills = text(["colab-ops"]);
    expect(withSkills.endsWith(`${specialSkillsText(["colab-ops"])}${CLOSE}`)).toBe(true);
    expect(withSkills.lastIndexOf("## Your special skills")).toBeGreaterThan(withSkills.indexOf("The user's instructions for this bot:"));
    expect(withSkills.lastIndexOf("<bot>")).toBeLessThan(withSkills.indexOf("## Your special skills"));
    expect(withSkills.match(/## Your special skills/g)).toHaveLength(1);
    expect(withSkills).toContain(`${SPECIAL_SKILLS_CLAUDE_PLUGIN}:<name>`);
    expect(withSkills).toContain("- colab-ops");
    const ctx = makeContext(normalize({ profile }), { profile: { ...profile, specialSkills: ["colab-ops"] }, engine: "claude", claudeWorkers: true, slots: CORE_SLOT_ENTRIES, rules: DEFAULT_ORCHESTRATION_RULES });
    const manifest = composeSystem(ctx).manifest;
    expect(manifest.at(-1)).toMatchObject({ id: "v2.bot-skills", section: "bot" });
    expect(manifest.slice(0, -1).every((entry) => entry.end <= manifest.at(-1)!.start)).toBe(true);
  });
  it("leaves everything before it byte for byte the text without special skills (the cacheable prefix), for one skill and for several", () => {
    const plain = text();
    expect(plain.endsWith(CLOSE)).toBe(true);
    const prefix = plain.slice(0, -CLOSE.length);
    for (const names of [["colab-ops"], ["colab-ops", "ego-browser", "clean-flowchart"]]) {
      const withSkills = text(names);
      expect(withSkills.startsWith(`${prefix}\n`), names.join()).toBe(true);
      expect(withSkills.slice(prefix.length)).toBe(`\n${specialSkillsText(names)}${CLOSE}`);
    }
    // Whatever the skills are, the part before <bot> is the same.
    expect(text(["a"]).slice(0, text(["a"]).indexOf("\n<bot>\n"))).toBe(plain.slice(0, plain.indexOf("\n<bot>\n")));
  });
  it("names only skill-folder-safe names, one per line", () => {
    const out = specialSkillsText(["ok", "bad name", "x\n- injected", "../up", "fine.v2"]);
    expect(out.split("\n").slice(2)).toEqual(["- ok", "- fine.v2"]);
  });
});

describe("the common skill default", () => {
  it("is ego-browser, clean-flowchart and crazy-scientist-hillclimb", () => {
    expect([...COMMON_SKILLS_DEFAULT]).toEqual(["ego-browser", "clean-flowchart", "crazy-scientist-hillclimb"]);
  });
  it("is what scripts/seed-common-skills.sh puts in <data>/common-skills (and no other skill name)", () => {
    const script = readFileSync(join(__dirname, "..", "..", "scripts", "seed-common-skills.sh"), "utf8");
    for (const name of COMMON_SKILLS_DEFAULT) expect(script).toContain(`/${name}`);
    expect([...new Set([...script.matchAll(/"\$target\/([A-Za-z0-9._-]+)"/g)].map((match) => match[1]))].sort()).toEqual([...COMMON_SKILLS_DEFAULT].sort());
  });
});


describe("the fragment's own conditions", () => {
  const ctx = (engine: "claude" | "codex", specialSkills: readonly string[]) => {
    const profile = { name: "colab", role: "manager" as const, folder: "/p/colab", memoryPath: ".bot/memory.md", job: null, instructions: null, id: "mgr-id" };
    const made = makeContext(normalize({ profile, engine }), { profile: { ...profile, specialSkills }, engine, claudeWorkers: true, slots: CORE_SLOT_ENTRIES, rules: DEFAULT_ORCHESTRATION_RULES });
    return { ...made, engine };
  };
  const told = (c: ReturnType<typeof ctx>) => fragmentById("v2.bot-skills")!.when!(c);
  it("is told to a Claude text that has a skill, and to no other text (another engine, no names, only names that are not folder names)", () => {
    expect(told(ctx("claude", ["colab-ops"]))).toBe(true);
    expect(told(ctx("codex", ["colab-ops"]))).toBe(false);
    expect(told(ctx("claude", []))).toBe(false);
    expect(told(ctx("claude", ["bad name", "../x", "a\nb"]))).toBe(false);
    expect(told(ctx("claude", ["bad name", "ok"]))).toBe(true);
    expect(composeSystem(ctx("claude", ["bad name"])).text).not.toContain("special skills");
  });
});

describe("through the real Core (CoreBotOptions builds each bot's options)", () => {
  const COLAB = "7320B010-0AD5-404E-823E-C18330424C17", OTHER = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
  async function withCore<T>(run: (core: Core, colab: Bot, other: Bot, dir: string) => T | Promise<T>): Promise<T> {
    const dir = tempDir("special-skills-core");
    const colabFolder = tempDir("special-skills-colab"), otherFolder = tempDir("special-skills-other");
    for (const folder of [colabFolder, otherFolder]) mkdirSync(join(folder, ".bot"), { recursive: true });
    skill(join(dir, "special-skills"), "colab-ops");
    saveProjectRow(dir, { id: COLAB, name: "colab", folder: colabFolder, avatar: "triangle" });
    saveProjectRow(dir, { id: OTHER, name: "other", folder: otherFolder, avatar: "circle" });
    writeFileSync(Layout.settings(dir), JSON.stringify({ botSkills: { [colabFolder]: ["colab-ops"] }, inlineBlockGuidance: "all" }));
    const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true, routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    try {
      const bots = (core as any).bots as Map<string, Bot>;
      return await run(core, bots.get(COLAB)!, bots.get(OTHER)!, dir);
    } finally { await core.shutdown(); }
  }

  it("the colab bot's launch has the special folder (last) and its stamp has the skill; another bot's has neither", async () => {
    await withCore((_core, colab, other, dir) => {
      const dirs = colab.options.plugins!().dirs;
      expect(dirs.at(-1)).toBe(join(dir, "plugin-skills", "special", COLAB, "claude", SPECIAL_SKILLS_PLUGIN));
      expect(other.options.plugins!().dirs.some((entry) => entry.includes(`${join("plugin-skills", "special")}`))).toBe(false);
      expect(colab.options.pluginStamp!().some((entry) => entry.startsWith("special:colab-ops="))).toBe(true);
      expect(other.options.pluginStamp!().some((entry) => entry.startsWith("special:"))).toBe(false);
      // The stamp of the colab bot is the other's plus the skill: nothing before it moves.
      expect(colab.options.pluginStamp!().slice(0, other.options.pluginStamp!().length)).toEqual(other.options.pluginStamp!());
    });
  });
  it("the colab bot's Claude text ends with its special skills, a Codex text of it and another bot's text say nothing of them, and the text before the skills is the other's", async () => {
    await withCore((_core, colab, other) => {
      const text = colab.options.prompts("claude", null).system;
      expect(text.startsWith("<role>")).toBe(true);
      expect(text.endsWith(`${specialSkillsText(["colab-ops"])}\n</bot>`)).toBe(true);
      expect(colab.options.prompts("codex", null).system).not.toContain("special skills");
      expect(other.options.prompts("claude", null).system).not.toContain("special skills");
      expect(text.slice(0, text.indexOf("\n<bot>\n"))).toBe(other.options.prompts("claude", null).system.slice(0, other.options.prompts("claude", null).system.indexOf("\n<bot>\n")));
    });
  });
  it("the prompt tells only a skill that linked: with the plugin folder unmakeable, the text has none", async () => {
    await withCore((_core, colab, _other, dir) => {
      // A file where the bot's plugin-skills folder must go: nothing can be linked there.
      mkdirSync(join(dir, "plugin-skills"), { recursive: true });
      writeFileSync(join(dir, "plugin-skills", "special"), "in the way");
      expect(colab.options.plugins!().dirs.some((entry) => entry.includes(join("plugin-skills", "special")))).toBe(false);
      expect(colab.options.prompts("claude", null).system).not.toContain("special skills");
    });
  });
});

describe("scripts/seed-common-skills.sh", () => {
  const script = join(__dirname, "..", "..", "scripts", "seed-common-skills.sh");
  const setup = () => {
    const home = temp(), data = temp();
    const owner = join(home, "owner");
    skill(owner, "ego-browser");
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    return { home, data, owner, run: (...args: string[]) => spawnSync("bash", [script, data, ...args], { env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") }, encoding: "utf8" }) };
  };
  it("links ego-browser through the owner's own link, also when that link is relative (resolved against the folder it sits in)", () => {
    const { home, data, owner, run } = setup();
    symlinkSync(join("..", "..", "owner", "ego-browser"), join(home, ".claude", "skills", "ego-browser"));
    const out = run();
    expect(out.status, out.stderr).toBe(0);
    const link = join(data, "common-skills", "ego-browser");
    expect(existsSync(join(link, "SKILL.md"))).toBe(true);
    expect(readlinkSync(link).startsWith("/")).toBe(true);
    expect(readFileSync(join(link, "SKILL.md"), "utf8")).toContain("name: ego-browser");
    expect(owner.length).toBeGreaterThan(0);
  });
  it("leaves existing entries as they are and adds the missing bundled skill", () => {
    const { home, data, run } = setup();
    symlinkSync(join(home, "owner", "ego-browser"), join(home, ".claude", "skills", "ego-browser"));
    mkdirSync(join(data, "common-skills", "clean-flowchart"), { recursive: true });
    writeFileSync(join(data, "common-skills", "clean-flowchart", "SKILL.md"), "mine");
    mkdirSync(join(home, ".claude", "skills", "synced", "x", "clean-flowchart"), { recursive: true });
    writeFileSync(join(home, ".claude", "skills", "synced", "x", "clean-flowchart", "SKILL.md"), "theirs");
    mkdirSync(join(data, "common-skills", "ego-browser"));
    writeFileSync(join(data, "common-skills", "ego-browser", "SKILL.md"), "kept");
    const out = run();
    expect(out.status, out.stderr).toBe(0);
    expect(readFileSync(join(data, "common-skills", "clean-flowchart", "SKILL.md"), "utf8")).toBe("mine");
    expect(readFileSync(join(data, "common-skills", "ego-browser", "SKILL.md"), "utf8")).toBe("kept");
    expect(readdirSync(join(data, "common-skills")).sort()).toEqual([...COMMON_SKILLS_DEFAULT].sort());
    const rel = join("crazy-scientist-hillclimb", "SKILL.md");
    const installed = join(data, "common-skills", rel);
    expect(readFileSync(installed)).toEqual(readFileSync(join(__dirname, "..", "..", "common-skills", rel)));
    writeFileSync(installed, "custom hillclimb");
    expect(run().status).toBe(0);
    expect(readFileSync(installed, "utf8")).toBe("custom hillclimb");
    expect(out.stdout).toContain("left as it is");
  });
  it("copies the account-synced clean-flowchart, and a dry run writes nothing", () => {
    const { home, data, run } = setup();
    symlinkSync(join(home, "owner", "ego-browser"), join(home, ".claude", "skills", "ego-browser"));
    mkdirSync(join(home, ".claude", "skills", "synced", "x", "clean-flowchart"), { recursive: true });
    writeFileSync(join(home, ".claude", "skills", "synced", "x", "clean-flowchart", "SKILL.md"), "theirs");
    expect(run("--dry-run").status).toBe(0);
    expect(existsSync(join(data, "common-skills"))).toBe(false);
    expect(run().status).toBe(0);
    expect(readFileSync(join(data, "common-skills", "clean-flowchart", "SKILL.md"), "utf8")).toBe("theirs");
    expect(lstatSync(join(data, "common-skills", "clean-flowchart")).isSymbolicLink()).toBe(false);
  });
  it("refuses an argument it does not know, and a data folder that is not there", () => {
    const { data, run } = setup();
    const bad = run("--dryrun");
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("unknown argument");
    expect(existsSync(join(data, "common-skills"))).toBe(false);
    expect(spawnSync("bash", [script, join(data, "missing")], { encoding: "utf8" }).status).toBe(2);
    expect(execFileSync("bash", ["-n", script]).length).toBe(0);
  });
  it("preserves a symlink entry and refuses to seed through a symlinked common folder", () => {
    const { data, run } = setup();
    const common = join(data, "common-skills"), elsewhere = temp();
    symlinkSync(elsewhere, common, "dir");
    expect(run().status).toBe(1);
    expect(readdirSync(elsewhere)).toEqual([]);
    rmSync(common);
    mkdirSync(common);
    const dangling = join(common, "crazy-scientist-hillclimb");
    const missing = join(elsewhere, "missing");
    symlinkSync(missing, dangling, "dir");
    expect(run().status).toBe(0);
    expect(readlinkSync(dangling)).toBe(missing);
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});
