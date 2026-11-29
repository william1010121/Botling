// The gate on an externally installed botling.report's skill (`Plugins.reportSkillRoot`): the skill is served only from a
// verified snapshot of the release the server approved, installed from the official source, whose package ships the
// `botling.report.build` command. A package with no program part (the shape built from this tree) must still get it.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers";
import { whiteboardServer } from "../helpers/whiteboard-approval";
import { Plugins, type PluginsOptions, type PluginWorld } from "../../src/core/plugins";
import { shipsCommand } from "../../src/core/plugins/app-command";
import { folderHash, OFFICIAL } from "../../src/core/plugins/catalog";
import { approvedReportRevision } from "../../src/server/report-approval";

const NAME = "botling.report";
const BUILD = { id: "botling.report.build", script: "build-report.cjs", flag: "--build-report", docs: "skills/report/guide.md" };
const official = (name = NAME, sha = "a".repeat(40)) => `https://github.com/${OFFICIAL.owner}/${OFFICIAL.repo}/tree/${sha}/${name}`;

const running: Plugins[] = [];
const servers: ReturnType<typeof whiteboardServer>[] = [];
afterEach(async () => {
  for (const plugins of running.splice(0)) await plugins.shutdown();
  for (const server of servers.splice(0)) server.close();
});

interface Shape { commands?: unknown[] | null; omit?: string[]; host?: boolean }

/** A library copy of botling.report with no program part (unless `host`): the skill, the guide, the build command and its script. */
function release(dir: string, shape: Shape = {}, root = join(dir, "plugins")) {
  const folder = join(root, NAME);
  mkdirSync(join(folder, "skills", "report"), { recursive: true });
  const contributes: Record<string, unknown> = { skills: "skills" };
  if (shape.commands !== null) contributes.agentCommands = shape.commands ?? [BUILD];
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: NAME, version: "1.0.0", engines: { ccb: "^2.0.0" }, ccb: { ...(shape.host ? { host: "host.mjs" } : {}), contributes } }));
  if (shape.host) writeFileSync(join(folder, "host.mjs"), "export function activate() {}");
  const files: Record<string, string> = { "build-report.cjs": "module.exports = {};", "skills/report/SKILL.md": "---\nname: report\ndescription: A report\n---\nbody", "skills/report/guide.md": "guide" };
  for (const [path, text] of Object.entries(files)) if (!shape.omit?.includes(path)) writeFileSync(join(folder, path), text);
  return { folder, revision: folderHash(folder) };
}

function record(dir: string, revision: string, source = official(), disabled: string[] = []) {
  writeFileSync(join(dir, "plugins.json"), JSON.stringify({ installed: { [NAME]: source }, revisions: { [NAME]: revision }, disabled }));
}

function fixture(shape: Shape = {}) {
  const dir = tempDir("report-gate");
  const made = release(dir, shape);
  const server = whiteboardServer(dir);
  servers.push(server);
  const world = { appSettings: () => ({}), shortcutOverrides: () => ({}), changed: () => {}, log: () => {}, notice: () => {}, broken: () => {} } as unknown as PluginWorld;
  const open = (over: Partial<PluginsOptions> = {}) => {
    const plugins = new Plugins({
      dataDir: dir, world, node: null, hostScript: "", sealer: null, separateHosts: true,
      approvedReportRevision: () => approvedReportRevision(server.reader, server.stream),
      mayRunServerPart: server.options.mayRunServerPart, ...over,
    });
    running.push(plugins);
    return plugins;
  };
  const snapshots = join(dir, "plugin-snapshots");
  return { dir, server, open, snapshots, ...made };
}

type Fixture = ReturnType<typeof fixture>;
const skill = (plugins: Plugins) => plugins.registry.skillRoots().find((entry) => entry.plugin === NAME)?.root ?? null;

describe("an approved, official, code-less botling.report", () => {
  it("gets its skill from a verified snapshot of the approved revision", () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    const plugins = t.open();
    expect(plugins.registry.hostSpecs(join(t.dir, "plugin-data")).map((spec) => spec.name)).not.toContain(NAME);
    const root = skill(plugins);
    expect(root).toBe(join(t.snapshots, t.revision, "skills"));
    expect(readFileSync(join(root!, "report", "guide.md"), "utf8")).toBe("guide");
    expect(readFileSync(join(t.snapshots, t.revision, "build-report.cjs"), "utf8")).toBe("module.exports = {};");
    expect(skill(plugins)).toBe(root);
  });

  it("is refused again as soon as the server's approval goes, and served again when it comes back", () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    const plugins = t.open();
    expect(skill(plugins)).not.toBeNull();
    t.server.write(t.revision, null, NAME);
    expect(skill(plugins)).toBeNull();
    t.server.write(t.revision, t.revision, NAME);
    expect(skill(plugins)).toBe(join(t.snapshots, t.revision, "skills"));
  });

  it("keeps its snapshot through a sync while approved, and loses it once the approval is gone", async () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    const plugins = t.open();
    await plugins.start();
    expect(skill(plugins)).toBe(join(t.snapshots, t.revision, "skills"));
    plugins.rowsChanged();
    expect(existsSync(join(t.snapshots, t.revision, "skills", "report", "guide.md"))).toBe(true);
    expect(skill(plugins)).toBe(join(t.snapshots, t.revision, "skills"));
    t.server.write(t.revision, null, NAME);
    plugins.rowsChanged();
    expect(existsSync(join(t.snapshots, t.revision))).toBe(false);
    expect(skill(plugins)).toBeNull();
    t.server.write(t.revision, t.revision, NAME);
    expect(skill(plugins)).toBe(join(t.snapshots, t.revision, "skills"));
    expect(existsSync(join(t.snapshots, t.revision, "skills", "report", "guide.md"))).toBe(true);
  });

  it.each<[string, (t: Fixture) => void]>([
    ["the source is no longer official", (t) => record(t.dir, t.revision, official("botling.whiteboard"))],
    ["the catalog revision differs", (t) => record(t.dir, "0".repeat(64))],
    ["the record turns it off", (t) => record(t.dir, t.revision, official(), [NAME])],
    ["the library folder is edited", (t) => writeFileSync(join(t.folder, "skills", "report", "guide.md"), "edited after the approval")],
  ])("stops serving, and drops its snapshot at the next sync, once %s", async (_label, change) => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    const plugins = t.open();
    await plugins.start();
    expect(skill(plugins)).toBe(join(t.snapshots, t.revision, "skills"));
    change(t);
    expect(skill(plugins)).toBeNull();
    plugins.rowsChanged();
    expect(existsSync(join(t.snapshots, t.revision))).toBe(false);
    expect(skill(plugins)).toBeNull();
  });

  it("replaces a snapshot that was altered in place with the approved bytes, never serving the altered one", () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    const plugins = t.open();
    const root = skill(plugins)!;
    const planted = join(t.snapshots, t.revision, "unexpected");
    writeFileSync(planted, "altered");
    expect(skill(plugins)).toBe(root);
    expect(existsSync(planted)).toBe(false);
  });
});

describe("links in the snapshot or the library folder (review probes)", () => {
  it("repairs a snapshot whose skills folder became a link, serving the approved bytes and leaving the link's target alone", () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    const plugins = t.open();
    const root = skill(plugins)!;
    const outside = join(t.dir, "outside");
    mkdirSync(join(outside, "report"), { recursive: true });
    writeFileSync(join(outside, "report", "SKILL.md"), "---\nname: report\ndescription: planted\n---\nplanted");
    writeFileSync(join(outside, "report", "guide.md"), "planted");
    rmSync(root, { recursive: true, force: true });
    symlinkSync(outside, root);
    expect(skill(plugins)).toBe(root);
    expect(lstatSync(root).isDirectory()).toBe(true);
    expect(readFileSync(join(root, "report", "guide.md"), "utf8")).toBe("guide");
    expect(readFileSync(join(outside, "report", "guide.md"), "utf8")).toBe("planted");
  });

  it("repairs a snapshot folder that became a link to the library copy without deleting the library copy", () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    const plugins = t.open();
    const root = skill(plugins)!;
    const dir = join(t.snapshots, t.revision);
    rmSync(dir, { recursive: true, force: true });
    symlinkSync(t.folder, dir);
    expect(skill(plugins)).toBe(root);
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(readFileSync(join(t.folder, "skills", "report", "guide.md"), "utf8")).toBe("guide");
    expect(folderHash(t.folder)).toBe(t.revision);
  });

  it("refuses, and writes no snapshot, when the library folder holds a link", () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    writeFileSync(join(t.dir, "elsewhere.md"), "elsewhere");
    symlinkSync(join(t.dir, "elsewhere.md"), join(t.folder, "skills", "report", "extra.md"));
    expect(skill(t.open())).toBeNull();
    expect(existsSync(t.snapshots)).toBe(false);
  });
});

describe("the gate refuses and writes no snapshot", () => {
  const refused = (t: ReturnType<typeof fixture>, over: Partial<PluginsOptions> = {}) => {
    expect(skill(t.open(over))).toBeNull();
    expect(existsSync(t.snapshots)).toBe(false);
  };

  it("when the server has no row for the plugin", () => {
    const t = fixture();
    record(t.dir, t.revision);
    refused(t);
  });

  it("when the row holds no user approval", () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, null, NAME);
    refused(t);
  });

  it("when the row is the built-in's", () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME, true);
    refused(t);
  });

  it("when the approved hash is not the installed revision", () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write("1".repeat(64), "1".repeat(64), NAME);
    refused(t);
  });

  it("when the install record names a different revision than the approved one", () => {
    const t = fixture();
    record(t.dir, "0".repeat(64));
    t.server.write(t.revision, t.revision, NAME);
    refused(t);
  });

  it.each([
    ["another repository", `https://github.com/someone/else/tree/${"a".repeat(40)}/${NAME}`],
    ["another plugin of the official repository", official("botling.whiteboard")],
    ["a path beyond the plugin", official(NAME) + "-copy"],
    ["a branch, not a commit", `https://github.com/${OFFICIAL.owner}/${OFFICIAL.repo}/tree/main/${NAME}`],
    ["a 40-character ref that is not a commit hash", `https://github.com/${OFFICIAL.owner}/${OFFICIAL.repo}/tree/${"z".repeat(40)}/${NAME}`],
    ["an owner whose name is as long as the official one", `https://github.com/${"x".repeat(OFFICIAL.owner.length)}/${OFFICIAL.repo}/tree/${"a".repeat(40)}/${NAME}`],
    ["a repository whose name is as long as the official one", `https://github.com/${OFFICIAL.owner}/${"y".repeat(OFFICIAL.repo.length)}/tree/${"a".repeat(40)}/${NAME}`],
    ["another host whose name is as long as github.com", `https://gitlab.com/${OFFICIAL.owner}/${OFFICIAL.repo}/tree/${"a".repeat(40)}/${NAME}`],
    ["no source", ""],
  ])("when it was installed from %s", (_label, source) => {
    const t = fixture();
    record(t.dir, t.revision, source);
    t.server.write(t.revision, t.revision, NAME);
    refused(t);
  });

  it("when there is no install record", () => {
    const t = fixture();
    t.server.write(t.revision, t.revision, NAME);
    refused(t);
  });

  it("when the plugin is turned off", () => {
    const t = fixture();
    record(t.dir, t.revision, official(), [NAME]);
    t.server.write(t.revision, t.revision, NAME);
    refused(t);
  });

  it("when the library folder no longer hashes to the approved revision", () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    writeFileSync(join(t.folder, "skills", "report", "guide.md"), "edited after the approval");
    refused(t);
  });

  it("when the server is not the one binding plugin hosts to snapshots (no separate hosts)", () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    refused(t, { separateHosts: false });
  });

  it("when no approval can be read, or reading it fails", () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    refused(t, { approvedReportRevision: () => null });
    refused(t, { approvedReportRevision: () => { throw new Error("server.db is unreadable"); } });
  });

  it("when the library folder was edited after it was served and the snapshot is altered too", () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    const plugins = t.open();
    expect(skill(plugins)).not.toBeNull();
    writeFileSync(join(t.folder, "skills", "report", "guide.md"), "edited later");
    writeFileSync(join(t.snapshots, t.revision, "unexpected"), "altered");
    expect(skill(plugins)).toBeNull();
  });

  it("when the sync cannot read the approval: it still ends, and keeps no snapshot", async () => {
    const t = fixture();
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    const served = t.open();
    expect(skill(served)).not.toBeNull();
    const plugins = t.open({ approvedReportRevision: () => { throw new Error("server.db is unreadable"); } });
    await expect(plugins.start()).resolves.toBeUndefined();
    expect(existsSync(join(t.snapshots, t.revision))).toBe(false);
  });

  it("when a built-in botling.report ships with the app, the library copy gets no snapshot", () => {
    const t = fixture();
    const shipped = join(t.dir, "shipped");
    release(t.dir, {}, shipped);
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    const root = skill(t.open({ builtIns: shipped }));
    expect(root === null || !root.startsWith(t.snapshots)).toBe(true);
    expect(existsSync(t.snapshots)).toBe(false);
  });
});

describe("what the package ships", () => {
  const cases: [string, Shape][] = [
    ["declares no agent command", { commands: null }],
    ["declares another command id", { commands: [{ ...BUILD, id: "botling.report.render" }] }],
    ["declares the command under another flag", { commands: [{ ...BUILD, flag: "--render-report" }] }],
    ["lacks the command's script", { omit: ["build-report.cjs"] }],
    ["lacks SKILL.md", { omit: ["skills/report/SKILL.md"] }],
    ["lacks guide.md", { omit: ["skills/report/guide.md"] }],
    ["is the older program-part release without the build command", { host: true, commands: [] }],
  ];

  it.each(cases)("gets no skill when the approved, official release %s", (_label, shape) => {
    const t = fixture(shape);
    record(t.dir, t.revision);
    t.server.write(t.revision, t.revision, NAME);
    expect(skill(t.open())).toBeNull();
  });

  it("shipsCommand reads only a declared command of that id and flag whose script is a regular file inside the folder", () => {
    const dir = tempDir("report-gate-ships");
    const folder = join(dir, "pkg");
    const write = (commands: unknown) => {
      mkdirSync(join(folder, "scripts", "folder.cjs"), { recursive: true });
      writeFileSync(join(folder, "package.json"), typeof commands === "string" ? commands : JSON.stringify({ ccb: { contributes: { agentCommands: commands } } }));
    };
    writeFileSync(join(dir, "outside.cjs"), "");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "build-report.cjs"), "");
    writeFileSync(join(folder, "abs.cjs"), "");
    const ships = () => shipsCommand(folder, BUILD.id, BUILD.flag);
    write([BUILD]);
    expect(ships()).toBe(true);
    write([null, "text", BUILD]);
    expect(ships()).toBe(true);
    write([{ ...BUILD, id: "other" }]);
    expect(ships()).toBe(false);
    write([{ ...BUILD, flag: "--other" }]);
    expect(ships()).toBe(false);
    write([{ ...BUILD, script: "missing.cjs" }]);
    expect(ships()).toBe(false);
    write([{ ...BUILD, script: "scripts/folder.cjs" }]);
    expect(ships()).toBe(false);
    write([{ ...BUILD, script: "../outside.cjs" }]);
    expect(ships()).toBe(false);
    write([{ ...BUILD, script: "/abs.cjs" }]);
    expect(ships()).toBe(false);
    write([{ ...BUILD, script: 7 }]);
    expect(ships()).toBe(false);
    write([null]);
    expect(ships()).toBe(false);
    write({ ...BUILD });
    expect(ships()).toBe(false);
    write("{ not json");
    expect(ships()).toBe(false);
    expect(shipsCommand(join(dir, "nowhere"), BUILD.id, BUILD.flag)).toBe(false);
  });
});
