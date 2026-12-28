// The common skill set every bot of every engine has (`<data>/common-skills`): its default names, and scripts/seed-common-skills.sh, which
// fills the folder without touching what is there.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { COMMON_SKILLS_DEFAULT } from "../../src/core/plugins/engine-skills";

const roots: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "botling-common-skills-")); roots.push(dir); return dir; };
afterAll(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });
const skill = (root: string, name: string) => { mkdirSync(join(root, name), { recursive: true }); writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n`); return join(root, name); };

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
