// Plugins' skills for every engine (plugins/engine-skills.ts): Claude gets a small plugin folder per skill folder (--plugin-dir),
// Antigravity materialized skill folders in `<GEMINI_HOME>/config/skills/<name>` (where ACP 1.4.3 scans and allows view_file),
// Codex the folders over the app-server (codex.test.ts); Claude and Codex point through the stable <data>/plugin-guides/<plugin> link.
import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { tempDir } from "../helpers";
import { claudePluginName, claudeSkillFolders, placedSkillRoot } from "../../src/core/plugins/engine-skills";
import { writeAgySkills } from "../../src/core/agent/agy-acp";

const DOCS = "skills/report/report-blocks.md";
const report = (root: string, text: string) => {
  const folder = join(root, "botling.report");
  mkdirSync(join(folder, "skills", "report"), { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "botling.report", version: "1.0.0", ccb: { contributes: { skills: "skills", agentCommands: [{ id: "botling.report.render", script: "report.cjs", flag: "--render-report", docs: DOCS }] } } }));
  writeFileSync(join(folder, "report.cjs"), "");
  writeFileSync(join(folder, "skills", "report", "SKILL.md"), `---\nname: report\ndescription: ${text}\n---\n`);
  writeFileSync(join(folder, DOCS), text);
  return folder;
};

describe("placedSkillRoot", () => {
  it("names the skill folder through the guide link, which follows an override and comes back", () => {
    const shipped = report(tempDir("skills-shipped"), "shipped"), overrides = tempDir("skills-overrides"), guides = join(tempDir("skills-data"), "plugin-guides");
    const command = { plugin: "botling.report", folder: shipped, flag: "--render-report" };
    const placed = placedSkillRoot(join(shipped, "skills"), command, guides, overrides);
    expect(placed).toBe(join(guides, "botling.report", "skills"));
    expect(readFileSync(join(placed, "report", "SKILL.md"), "utf8")).toContain("shipped");
    // A rebuilt override: the same path, its files.
    report(overrides, "rebuilt");
    expect(placedSkillRoot(join(shipped, "skills"), command, guides, overrides)).toBe(placed);
    expect(readFileSync(join(placed, "report", "SKILL.md"), "utf8")).toContain("rebuilt");
    expect(readFileSync(join(guides, "botling.report", DOCS), "utf8")).toBe("rebuilt");
  });

  it("leaves a folder as it is without a command, or outside the command's plugin", () => {
    const guides = join(tempDir("skills-data-2"), "plugin-guides");
    expect(placedSkillRoot("/lib/other/skills", undefined, guides)).toBe("/lib/other/skills");
    expect(placedSkillRoot("/lib/other/skills", { plugin: "botling.report", folder: "/lib/botling.report", flag: "--render-report" }, guides)).toBe("/lib/other/skills");
    expect(existsSync(guides)).toBe(false);
  });
});

describe("claudeSkillFolders", () => {
  it("makes a Claude plugin folder whose skills link to the plugin's own, and keeps it as it is next time", () => {
    const shipped = report(tempDir("skills-claude"), "shipped"), base = join(tempDir("skills-claude-data"), "plugin-skills", "claude");
    const [folder, ...rest] = claudeSkillFolders([{ plugin: "botling.report", root: join(shipped, "skills") }], base);
    expect(rest).toEqual([]);
    expect(folder).toBe(join(base, "botling.report"));
    expect(JSON.parse(readFileSync(join(folder!, ".claude-plugin", "plugin.json"), "utf8"))).toMatchObject({ name: "botling-report" });
    expect(readlinkSync(join(folder!, "skills"))).toBe(join(shipped, "skills"));
    expect(readFileSync(join(folder!, "skills", "report", "SKILL.md"), "utf8")).toContain("shipped");
    const written = statSync(join(folder!, ".claude-plugin", "plugin.json")).mtimeMs;
    expect(claudeSkillFolders([{ plugin: "botling.report", root: join(shipped, "skills") }], base)).toEqual([folder]);
    expect(statSync(join(folder!, ".claude-plugin", "plugin.json")).mtimeMs).toBe(written);
    // Another root: the link is pointed there.
    const other = report(tempDir("skills-claude-2"), "other");
    claudeSkillFolders([{ plugin: "botling.report", root: join(other, "skills") }], base);
    expect(readlinkSync(join(folder!, "skills"))).toBe(join(other, "skills"));
  });

  it("gives each further folder of one plugin a folder of its own, and leaves out one it cannot make", () => {
    const base = join(tempDir("skills-claude-3"), "claude");
    expect(claudeSkillFolders([{ plugin: "a.b", root: "/x/one" }, { plugin: "a.b", root: "/x/two" }], base)).toEqual([join(base, "a.b"), join(base, "a.b.2")]);
    expect(JSON.parse(readFileSync(join(base, "a.b.2", ".claude-plugin", "plugin.json"), "utf8")).name).toBe("a-b-2");
    // Something that is not a link where `skills` goes: left out.
    mkdirSync(join(base, "c", "skills"), { recursive: true });
    expect(claudeSkillFolders([{ plugin: "c", root: "/x/three" }], base)).toEqual([]);
    expect(claudePluginName("Botling.Report")).toBe("botling-report");
  });
});

describe("writeAgySkills", () => {
  it("materializes skill folders into <home>/config/skills/<name> as real files inside GEMINI_HOME, removes legacy skills.json, and cleans up when empty", () => {
    const home = tempDir("agy-skills-home");
    mkdirSync(join(home, "config"), { recursive: true });
    const legacy = join(home, "config", "skills.json");
    writeFileSync(legacy, "{\"entries\":[]}\n");

    const shipped = report(tempDir("agy-skills-shipped"), "shipped");
    const externalSkill = join(tempDir("agy-skills-ext"), "ego-browser");
    mkdirSync(join(externalSkill, "references"), { recursive: true });
    mkdirSync(join(externalSkill, "scripts"), { recursive: true });
    writeFileSync(join(externalSkill, "SKILL.md"), "---\nname: ego-browser\ndescription: Browser automation\n---\n");
    writeFileSync(join(externalSkill, "references", "guide.md"), "guide");
    const srcScript = join(externalSkill, "scripts", "run.sh");
    writeFileSync(srcScript, "#!/bin/sh\necho ok\n");
    if (process.platform !== "win32") chmodSync(srcScript, 0o755);

    const commonRoot = tempDir("agy-skills-common");
    symlinkSync(externalSkill, join(commonRoot, "ego-browser"), "dir");

    writeAgySkills(home, [join(shipped, "skills"), commonRoot]);

    const skillsDir = join(home, "config", "skills");
    expect(existsSync(legacy)).toBe(false);
    expect(readFileSync(join(skillsDir, "report", "SKILL.md"), "utf8")).toContain("shipped");
    expect(readFileSync(join(skillsDir, "report", "report-blocks.md"), "utf8")).toBe("shipped");
    expect(readFileSync(join(skillsDir, "ego-browser", "SKILL.md"), "utf8")).toContain("ego-browser");
    expect(readFileSync(join(skillsDir, "ego-browser", "references", "guide.md"), "utf8")).toBe("guide");
    expect(readFileSync(join(skillsDir, "ego-browser", "scripts", "run.sh"), "utf8")).toContain("echo ok");

    // ACP 1.4.3 make_safe_view_file checks realpath containment inside <GEMINI_HOME>/config/skills; symlinks escaping home would fail.
    const realRoot = realpathSync.native(skillsDir);
    for (const rel of ["report", "ego-browser", join("ego-browser", "SKILL.md"), join("ego-browser", "references", "guide.md")]) {
      const target = join(skillsDir, rel);
      expect(lstatSync(target).isSymbolicLink()).toBe(false);
      expect(realpathSync.native(target).startsWith(realRoot + sep)).toBe(true);
    }
    if (process.platform !== "win32") {
      expect(statSync(skillsDir).mode & 0o777).toBe(0o700);
      expect(statSync(join(skillsDir, "ego-browser", "SKILL.md")).mode & 0o777).toBe(0o600);
      expect(statSync(join(skillsDir, "ego-browser", "scripts", "run.sh")).mode & 0o777).toBe(0o700);
    }

    // Re-running with a smaller root set drops removed skills rather than leaving stale copies behind.
    writeAgySkills(home, [join(shipped, "skills")]);
    expect(existsSync(join(skillsDir, "report", "SKILL.md"))).toBe(true);
    expect(existsSync(join(skillsDir, "ego-browser"))).toBe(false);

    // Clearing all roots removes <home>/config/skills completely.
    writeAgySkills(home, []);
    expect(existsSync(skillsDir)).toBe(false);
  });

  it("skips missing roots, hidden entries, non-skill folders, broken symlinks, and symlink loops while keeping first-root precedence", () => {
    const home = tempDir("agy-skills-edge");
    const root1 = tempDir("agy-skills-r1");
    const root2 = tempDir("agy-skills-r2");

    mkdirSync(join(root1, ".hidden"), { recursive: true });
    writeFileSync(join(root1, ".hidden", "SKILL.md"), "---\nname: hidden\ndescription: skip\n---\n");
    mkdirSync(join(root1, "not-a-skill"), { recursive: true });
    writeFileSync(join(root1, "not-a-skill", "README.md"), "nope");
    writeFileSync(join(root1, "README.md"), "plain file");
    symlinkSync(join(root1, "missing-target"), join(root1, "broken"), "dir");

    mkdirSync(join(root1, "dup"), { recursive: true });
    writeFileSync(join(root1, "dup", "SKILL.md"), "---\nname: dup\ndescription: from-root1\n---\n");
    mkdirSync(join(root2, "dup"), { recursive: true });
    writeFileSync(join(root2, "dup", "SKILL.md"), "---\nname: dup\ndescription: from-root2\n---\n");

    mkdirSync(join(root1, "looped", "sub"), { recursive: true });
    writeFileSync(join(root1, "looped", "SKILL.md"), "---\nname: looped\ndescription: loop-safe\n---\n");
    symlinkSync(join(root1, "looped"), join(root1, "looped", "sub", "back"), "dir");

    writeAgySkills(home, [join(home, "does-not-exist"), root1, root2]);

    const skillsDir = join(home, "config", "skills");
    expect(existsSync(join(skillsDir, ".hidden"))).toBe(false);
    expect(existsSync(join(skillsDir, "not-a-skill"))).toBe(false);
    expect(existsSync(join(skillsDir, "README.md"))).toBe(false);
    expect(existsSync(join(skillsDir, "broken"))).toBe(false);
    expect(readFileSync(join(skillsDir, "dup", "SKILL.md"), "utf8")).toContain("from-root1");
    expect(readFileSync(join(skillsDir, "looped", "SKILL.md"), "utf8")).toContain("loop-safe");
    expect(existsSync(join(skillsDir, "looped", "sub", "back"))).toBe(false);
  });
});
