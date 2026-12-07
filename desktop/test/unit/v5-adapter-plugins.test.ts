// The Core v5 adapter's plugins and settings bridges (src/main-v3/v5-adapter/plugins-bridge.ts, settings-bridge.ts):
// Core v5's plugin list → the v3 window's `PluginsView` (every v3 built-in kept, bridged or with its reason), and the
// project / local settings commands → Core v5 calls through a fake host. Every view is checked with the renderer's own
// `PluginsView` / `EventEnvelope` / `ResultOf` schemas.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BotSettingsView, Command, DoctorView, EventEnvelope, PROTOCOL_VERSION, PluginsView, SkillsView,
  type Event, type SettingsView,
} from "../../src/contract";
import type { PilotInput, PilotPlugin, PilotProject, PilotResult } from "../../src/contract/pilot";
import { LocalStore } from "../../src/main-v3/v5-adapter/local-store";
import {
  PluginsBridge, bridgeIds, builtinInfo, pluginsView, readBuiltinPlugins, type BuiltinPluginInfo, type BuiltinScan,
} from "../../src/main-v3/v5-adapter/plugins-bridge";
import {
  SETTINGS_COMMANDS, addProject, answerSettingsCommand, applyEngineDefaults, createBot, renameBot, workerChoicesView, workerPatch,
  type SettingsAnswer, type SettingsBridgeHost, type SettingsProject,
} from "../../src/main-v3/v5-adapter/settings-bridge";

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "v5-plugins-")));
  temps.push(dir);
  return dir;
}

let seq = 0;
/** The envelope the window would get for this event, checked with the renderer's own schema. */
function envelope(event: Event) {
  return EventEnvelope.parse({ v: PROTOCOL_VERSION, epoch: "test", seq: seq++, event });
}

/** The 18 plugins v3 ships (docs/plugin-tiers.md); the build's manifests must declare exactly these. */
const BUILTIN_PLUGIN_NAMES = [
  "botling.note", "botling.board", "botling.cards", "botling.catchup", "botling.routines", "botling.report",
  "botling.orchestration", "botling.design", "botling.pin-area", "botling.git", "botling.terminal", "botling.whiteboard",
  "botling.component-studio", "botling.dev", "botling.usage", "botling.chat-extras", "botling.deps", "ccb-latex",
];
/** The v3 plugins Core v5 has counterparts for (plan §7, the Phase 2B card). */
const TIER1 = ["botling.note", "botling.catchup", "botling.board", "botling.cards", "botling.report", "botling.usage", "botling.design", "botling.orchestration"];
const REPO_SCAN = readBuiltinPlugins(join(__dirname, "../../builtin-plugins"));

const plugin = (pluginId: string, ui?: PilotPlugin["ui"]): PilotPlugin => ({ pluginId, revision: `${pluginId}-r1`, version: "1.0.0", ...(ui ? { ui } : {}) });

/** What Core v5 lists today (core-v5/plugins): the Tier 1 counterparts, `report` under its own id, and `botling.memory`. */
const CORE_PLUGINS: PilotPlugin[] = [
  plugin("botling.note", { tabs: [{ id: "botling.note.tab", title: "Note" }], chatCards: [], pinItems: [] }),
  plugin("botling.catchup", { tabs: [], chatCards: [{ id: "botling.catchup.summary", title: "聊天摘要" }], pinItems: [] }),
  plugin("botling.board", { tabs: [], chatCards: [], pinItems: [{ id: "botling.board.pin", title: "釘選" }] }),
  plugin("botling.cards"),
  plugin("report", { tabs: [], chatCards: [{ id: "botling.report.card", title: "報告" }], pinItems: [] }),
  plugin("botling.usage"),
  plugin("botling.design"),
  plugin("botling.orchestration"),
  plugin("botling.memory", { tabs: [{ id: "botling.memory.tab", title: "Memory" }], chatCards: [], pinItems: [] }),
];

const info = (name: string, parts: BuiltinPluginInfo["parts"]): BuiltinPluginInfo => ({ name, title: name, version: "1.0.0", description: null, parts, permissions: [] });
const BUILTINS: BuiltinScan = { broken: [], plugins: [
  info("botling.note", ["web", "host", "claude"]), info("botling.git", ["web", "host"]), info("botling.chat-extras", ["web"]),
  info("botling.routines", ["web", "host"]), info("botling.board", ["web", "host"]), info("botling.design", []),
] };

function byName(view: PluginsView, name: string) {
  const row = view.plugins.find((one) => one.name === name);
  expect(row, name).toBeDefined();
  return row!;
}

describe("pluginsView: Core v5's plugins as the v3 window's PluginsView", () => {
  it("bridges every Tier 1 plugin Core v5 loaded, keeps every v3 built-in, and adds Core v5's own", () => {
    const view = PluginsView.parse(pluginsView({ builtins: REPO_SCAN, core: { ok: true, plugins: CORE_PLUGINS } }));
    envelope({ type: "plugins.updated", plugins: view });
    const names = view.plugins.map((one) => one.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of BUILTIN_PLUGIN_NAMES) expect(names).toContain(name);
    for (const name of TIER1) {
      const row = byName(view, name);
      expect(row.failure, name).toBeNull();
      expect(row.enabled).toBe(true);
      expect(row.builtIn).toBe(true);
      expect(row.installedFrom).toMatch(/^core-v5:/);
    }
    expect(byName(view, "botling.report").installedFrom).toBe("core-v5:report@report-r1");
    // Core v5's frames and the v3 web part are named, not offered as tabs that would not open.
    expect(byName(view, "botling.note").skipped?.join("\n")).toMatch(/v3 web part/);
    expect(byName(view, "botling.note").skipped?.join("\n")).toMatch(/tabs botling\.note\.tab/);
    expect(byName(view, "botling.note").hostState).toBe("running");
    expect(view.mainTabs).toBeUndefined();
    // Only Core v5 has botling.memory: listed too, and `report` is not listed twice.
    expect(byName(view, "botling.memory").failure).toBeNull();
    expect(names).not.toContain("report");
    // Unbridged v3 built-ins stay, each with why.
    expect(byName(view, "botling.git").failure).toMatch(/v3-compatible plugin host/);
    expect(byName(view, "botling.git").hostState).toBe("failed");
    expect(byName(view, "botling.routines").failure).toMatch(/v3-compatible plugin host/);
    expect(byName(view, "botling.chat-extras").failure).toMatch(/web part/);
    expect(byName(view, "ccb-latex").failure).toMatch(/web part/);
    expect(view.broken).toEqual([]);
    expect(view.host).toEqual({ running: true, problem: null });
  });

  it("keeps every v3 built-in, with the reason, when Core v5 cannot be read", () => {
    const view = PluginsView.parse(pluginsView({ builtins: REPO_SCAN, core: { ok: false, problem: "Core v5 answered 503" } }));
    expect(view.plugins.map((one) => one.name).sort()).toEqual([...BUILTIN_PLUGIN_NAMES].sort());
    for (const row of view.plugins) expect(row.failure).toMatch(/503/);
    expect(view.host.running).toBe(false);
    expect(view.host.problem).toMatch(/503/);
  });

  it("says a Tier 1 counterpart is missing or was refused on reload, and shows other refused ids as broken", () => {
    const loaded = CORE_PLUGINS.filter((one) => !["botling.note", "botling.board", "botling.design"].includes(one.pluginId));
    const long = `x${"y".repeat(2_100)}`;
    const view = PluginsView.parse(pluginsView({ builtins: BUILTINS, core: { ok: true, plugins: loaded }, rejected: ["botling.board", "new-thing", long] }));
    expect(byName(view, "botling.note").failure).toMatch(/v3-compatible plugin host/);
    expect(byName(view, "botling.design").failure).toMatch(/has not loaded "botling\.design" or "design"/);
    expect(byName(view, "botling.board").failure).toMatch(/refused "botling\.board"/);
    expect(view.broken[0]).toEqual({ folder: "new-thing", problems: [expect.stringMatching(/refused "new-thing"/)] });
    // A refused id longer than the contract's text limits is clipped, never a view that fails its own schema.
    expect(view.broken[1]!.folder).toHaveLength(214);
    expect(view.broken[1]!.problems[0]).toHaveLength(2_000);
  });

  it("bridges a v3 plugin by the Core v5 id without its prefix, the exact id first", () => {
    const both = PluginsView.parse(pluginsView({ builtins: REPO_SCAN, core: { ok: true, plugins: [plugin("deps"), plugin("botling.report"), plugin("report")] } }));
    expect(byName(both, "botling.deps").installedFrom).toBe("core-v5:deps@deps-r1");
    expect(byName(both, "botling.report").installedFrom).toBe("core-v5:botling.report@botling.report-r1");
    expect(byName(both, "report").failure).toBeNull();
  });

  it("puts an id that is not a plugin name in broken, and keys from data never reach a prototype (CS-01)", () => {
    expect(bridgeIds("botling.")).toEqual(["botling."]);
    expect(bridgeIds("constructor")).toEqual(["constructor"]);
    expect(bridgeIds("__proto__")).toEqual(["__proto__"]);
    expect(bridgeIds("toString")).toEqual(["toString"]);
    expect(bridgeIds("botling.report")).toEqual(["botling.report", "report"]);
    const view = PluginsView.parse(pluginsView({ builtins: { plugins: [], broken: [] }, core: { ok: true, plugins: [plugin("Upper.Case"), plugin("constructor")] } }));
    expect(view.broken.map((one) => one.folder)).toEqual(["Upper.Case"]);
    expect(byName(view, "constructor").failure).toBeNull();
  });

  it("lists at most 200 plugins and names the rest in broken", () => {
    const many = Array.from({ length: 220 }, (_, i) => plugin(`extra-${i}`));
    const view = PluginsView.parse(pluginsView({ builtins: REPO_SCAN, core: { ok: true, plugins: many } }));
    expect(view.plugins).toHaveLength(200);
    expect(view.broken.length).toBe(BUILTIN_PLUGIN_NAMES.length + 220 - 200);
    for (const name of BUILTIN_PLUGIN_NAMES) expect(view.plugins.map((one) => one.name)).toContain(name);
  });

  it("finds a counterpart for every Tier 1 plugin among the plugins Core v5 ships", () => {
    const root = join(__dirname, "../../../core-v5/plugins");
    const shipped = readdirSync(root).map((folder) => (JSON.parse(readFileSync(join(root, folder, "manifest.json"), "utf8")) as { pluginId: string }).pluginId);
    for (const name of TIER1) expect(bridgeIds(name).some((id) => shipped.includes(id)), name).toBe(true);
  });
});

describe("readBuiltinPlugins / builtinInfo", () => {
  it("reads the repo's 18 built-in manifests, the same names the view always keeps", () => {
    expect(REPO_SCAN.broken).toEqual([]);
    expect(REPO_SCAN.plugins.map((one) => one.name).sort()).toEqual([...BUILTIN_PLUGIN_NAMES].sort());
    const note = REPO_SCAN.plugins.find((one) => one.name === "botling.note")!;
    expect(note.title).toBe("Note");
    expect(note.parts).toEqual(expect.arrayContaining(["web", "host"]));
  });

  it("shows a linked, oversized, misnamed or broken manifest as broken, with why", () => {
    const dir = tempDir();
    const write = (folder: string, body: string) => { mkdirSync(join(dir, folder)); writeFileSync(join(dir, folder, "package.json"), body); };
    write("good.one", JSON.stringify({ name: "good.one", displayName: "Good", version: "2.0.0", ccb: { web: "w.js", permissions: ["files"], contributes: { components: "c" } } }));
    write("misnamed", JSON.stringify({ name: "other", version: "1.0.0" }));
    write("broken", "{ not json");
    write("huge", JSON.stringify({ name: "huge", pad: "x".repeat(300 * 1024) }));
    mkdirSync(join(dir, "linked"));
    symlinkSync(join(dir, "good.one", "package.json"), join(dir, "linked", "package.json"));
    // A plugin folder that is itself a link (to a real plugin folder) is not read either.
    symlinkSync(join(dir, "good.one"), join(dir, "linkdir"));
    writeFileSync(join(dir, "notes.txt"), "not a plugin");
    const scan = readBuiltinPlugins(dir);
    expect(scan.plugins).toEqual([
      { name: "good.one", title: "Good", version: "2.0.0", description: null, parts: ["web", "components"], permissions: ["files"] },
    ]);
    const why = Object.fromEntries(scan.broken.map((one) => [one.folder, one.problems.join(" ")]));
    expect(Object.keys(why).sort()).toEqual(["broken", "huge", "linkdir", "linked", "misnamed"]);
    expect(why.broken).toMatch(/not JSON/);
    expect(why.huge).toMatch(/larger than 262144 bytes/);
    expect(why.linkdir).toMatch(/link or not a folder/);
    expect(why.linked).toMatch(/cannot be opened/);
    expect(why.misnamed).toMatch(/names "other"/);
    const missing = readBuiltinPlugins(join(dir, "missing"));
    expect(missing.plugins).toEqual([]);
    expect(missing.broken).toEqual([{ folder: "missing", problems: [expect.stringMatching(/could not list/)] }]);
    expect(builtinInfo(null)).toBeNull();
    expect(builtinInfo({ name: "Bad Name" })).toBeNull();
    expect(builtinInfo({ name: "odd", version: 3, displayName: ["x"], ccb: { permissions: "files", host: "h.js" } }))
      .toEqual({ name: "odd", title: "odd", version: "", description: null, parts: ["host"], permissions: [] });
  });
});

describe("PluginsBridge: reads Core v5 and tells the window", () => {
  function bridgeWith(answers: Partial<Record<PilotInput["type"], () => PilotResult>>) {
    const events: Event[] = [];
    const posts: PilotInput[] = [];
    const bridge = new PluginsBridge({
      post: async (input) => { posts.push(input); return answers[input.type]?.() ?? { ok: false, status: 404 }; },
      builtins: () => BUILTINS,
      emit: (event) => { events.push(envelope(event).event); },
    });
    return { bridge, events, posts };
  }

  it("lists, tells plugins.updated once per change, and keeps the view", async () => {
    let plugins: PilotPlugin[] = CORE_PLUGINS;
    const { bridge, events } = bridgeWith({ plugins: () => ({ ok: true, value: plugins }) });
    expect(bridge.view().plugins.every((one) => one.failure !== null)).toBe(true);
    const first = await bridge.list();
    expect(PluginsView.parse(first)).toEqual(first);
    expect(events).toHaveLength(1);
    await bridge.changed();
    expect(events).toHaveLength(1);
    plugins = CORE_PLUGINS.filter((one) => one.pluginId !== "botling.memory");
    await bridge.changed();
    expect(events).toHaveLength(2);
    expect(bridge.view().plugins.some((one) => one.name === "botling.memory")).toBe(false);
  });

  it("reloads, shows refused ids, and keeps them when a later reload fails", async () => {
    let reload: PilotResult = { ok: true, value: { rejected: ["botling.board"] } };
    const loaded = CORE_PLUGINS.filter((one) => one.pluginId !== "botling.board");
    const { bridge, posts } = bridgeWith({ plugins: () => ({ ok: true, value: loaded }), reloadPlugins: () => reload });
    const done = await bridge.reload();
    expect(done.reloaded).toBe(true);
    expect(posts.map((one) => one.type)).toEqual(["reloadPlugins", "plugins"]);
    expect(byName(done.view, "botling.board").failure).toMatch(/refused/);
    reload = { ok: false, status: 503 };
    const again = await bridge.reload();
    expect(again.reloaded).toBe(false);
    expect(byName(again.view, "botling.board").failure).toMatch(/refused/);
  });

  it("says why when Core v5's answer cannot be read or it is down", async () => {
    const odd = bridgeWith({ plugins: () => ({ ok: true, value: [{ nope: 1 }] }) });
    expect((await odd.bridge.list()).host.problem).toMatch(/cannot read/);
    const down = bridgeWith({ plugins: () => ({ ok: false, status: 503 }) });
    const view = await down.bridge.list();
    expect(view.host.problem).toMatch(/503/);
    expect(view.plugins.map((one) => one.name)).toEqual(expect.arrayContaining(BUILTINS.plugins.map((one) => one.name)));
  });
});

// ---------------------------------------------------------------------------------------------

const MAIN: PilotProject = { id: "main", name: "Main", role: "main" };
const KEEPER: PilotProject = { id: "maintainer", name: "Maintainer", role: "maintainer" };

class FakeSettingsHost implements SettingsBridgeHost {
  readonly posts: PilotInput[] = [];
  readonly jobs: [string, string][] = [];
  readonly told: string[] = [];
  refreshes = 0;
  list: SettingsProject[];
  answer: (input: PilotInput) => PilotResult | Promise<PilotResult> = () => ({ ok: true, value: null });
  doctorRuns: boolean[] = [];
  doctorFails = false;
  readonly store: LocalStore;
  readonly doctor = {
    view: (): DoctorView => ({ checks: [], isRunning: false, checkedAt: null, includedLatest: false, needsAttention: false }),
    run: async (includeLatest: boolean): Promise<DoctorView> => {
      this.doctorRuns.push(includeLatest);
      if (this.doctorFails) throw new Error("npm missing");
      return { checks: [], isRunning: false, checkedAt: 1, includedLatest: includeLatest, needsAttention: false };
    },
  };
  readonly skills = {
    readView: async (): Promise<SkillsView> => ({ skills: [], bots: [], common: [], pending: { add: [], remove: [], whenIdle: false }, running: [], max: 12, lastApplied: null }),
  };

  constructor(projects: PilotProject[], store = new LocalStore(null, "en")) {
    this.list = projects.map((project) => ({ project, working: false }));
    this.store = store;
  }
  post = async (input: PilotInput): Promise<PilotResult> => { this.posts.push(input); return this.answer(input); };
  projects = (): readonly SettingsProject[] => this.list;
  refresh = async (): Promise<void> => { this.refreshes += 1; };
  tellRow = (botId: string): void => { this.told.push(botId); };
  keepJob = (botId: string, job: string): void => { this.jobs.push([botId, job]); };
}

/** Parses the command with the contract (so the test sends only commands the renderer could), then answers it. */
async function run(host: SettingsBridgeHost, raw: unknown): Promise<SettingsAnswer | null> {
  return answerSettingsCommand(Command.parse(raw), host);
}

const ID = () => "0F8FAD5B-D9CB-469F-A165-70867728950E";

describe("settings bridge: bots.create", () => {
  it("makes a Core v5 project with a fresh id, keeps the job, and reads the list again", async () => {
    const host = new FakeSettingsHost([MAIN, KEEPER]);
    const answer = await createBot("  Writer\nsecond line", "Write the docs", host, ID);
    expect(answer).toEqual({ ok: true, result: { botId: ID(), created: true } });
    expect(host.posts).toEqual([{ type: "create", id: ID(), name: "Writer" }]);
    expect(host.jobs).toEqual([[ID(), "Write the docs"]]);
    expect(host.refreshes).toBe(1);
  });

  it("answers the bot of the same name, refuses a reserved or a manager's name, and an empty one", async () => {
    const host = new FakeSettingsHost([MAIN, KEEPER, { id: "w1", name: "Writer", role: "project" }, { id: "p1", name: "Alpha", role: "project", cwd: "/work/alpha" }]);
    expect(await createBot("writer", "job", host, ID)).toEqual({ ok: true, result: { botId: "w1", created: false } });
    expect(await createBot("Maintainer", "job", host, ID)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await createBot("Main bot", "job", host, ID)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await createBot("alpha", "job", host, ID)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await run(host, { type: "bots.create", name: "@@", job: "x" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(host.posts).toEqual([]);
  });

  it("refuses an id that is not a Core v5 id and says Core v5's refusal", async () => {
    const host = new FakeSettingsHost([MAIN]);
    expect(await createBot("Writer", "job", host, () => "../evil")).toMatchObject({ ok: false, error: { code: "internal" } });
    expect(host.posts).toEqual([]);
    host.answer = () => ({ ok: false, status: 409 });
    expect(await createBot("Writer", "job", host, ID)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(host.jobs).toEqual([]);
  });

  it("makes one project for a double tap (CS-11)", async () => {
    const host = new FakeSettingsHost([MAIN]);
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    host.answer = async () => { await gate; return { ok: true, value: null }; };
    const first = createBot("Writer", "job", host, ID);
    const second = createBot("writer", "job", host, ID);
    release();
    expect(await first).toEqual(await second);
    expect(host.posts.filter((one) => one.type === "create")).toHaveLength(1);
    // Settled: a later tap is a new request again.
    await createBot("Writer", "job", host, ID);
    expect(host.posts.filter((one) => one.type === "create")).toHaveLength(2);
  });
});

describe("settings bridge: projects.add", () => {
  it("makes a project on the folder (create, then its cwd)", async () => {
    const dir = tempDir();
    const folder = join(dir, "my-app");
    mkdirSync(folder);
    const host = new FakeSettingsHost([MAIN]);
    const answer = await addProject(folder, host, ID);
    expect(answer).toEqual({ ok: true, result: { botId: ID(), added: true } });
    expect(host.posts).toEqual([{ type: "create", id: ID(), name: "my-app" }, { type: "projectSettings", id: ID(), cwd: folder }]);
  });

  it("answers the project already on that folder, through a link or another letter case", async () => {
    const dir = tempDir();
    const folder = join(dir, "Real");
    mkdirSync(folder);
    symlinkSync(folder, join(dir, "link"));
    const host = new FakeSettingsHost([MAIN, { id: "p1", name: "Real", role: "project", cwd: folder }]);
    expect(await addProject(join(dir, "link"), host, ID)).toEqual({ ok: true, result: { botId: "p1", added: false } });
    if (process.platform === "darwin") expect(await addProject(join(dir, "real"), host, ID)).toEqual({ ok: true, result: { botId: "p1", added: false } });
    expect(host.posts).toEqual([]);
  });

  it("refuses a relative folder, one Core v5's cwd rule refuses, or one with a control character, before making anything (CS-12)", async () => {
    const host = new FakeSettingsHost([MAIN]);
    expect(await run(host, { type: "projects.add", folder: "relative/path" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(await addProject("/tmp/a\u0007b", host, ID)).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(await addProject(`/${"d".repeat(4_100)}`, host, ID)).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(await addProject("/tmp/a\u0000b", host, ID)).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(host.posts).toEqual([]);
  });

  it("names the project after the folder itself, dots resolved", async () => {
    const host = new FakeSettingsHost([MAIN]);
    await addProject("/work/x/../my-app/.", host, ID);
    expect(host.posts[0]).toEqual({ type: "create", id: ID(), name: "my-app" });
    await addProject("/", host, () => "AAAA");
    expect(host.posts.at(-2)).toEqual({ type: "create", id: "AAAA", name: "Project" });
  });

  it("names the project Core v5 made without its folder", async () => {
    const host = new FakeSettingsHost([MAIN]);
    host.answer = (input) => (input.type === "projectSettings" ? { ok: false, status: 400 } : { ok: true, value: null });
    const answer = await addProject("/work/new-one", host, ID);
    expect(answer).toMatchObject({ ok: false, error: { code: "bad_request", message: expect.stringContaining("\"new-one\" was made") } });
  });

  it("makes one project for a double tap on the same folder (CS-11)", async () => {
    const host = new FakeSettingsHost([MAIN]);
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    host.answer = async () => { await gate; return { ok: true, value: null }; };
    const both = Promise.all([addProject("/work/same", host, ID), addProject("/work/same", host, ID)]);
    release();
    const [a, b] = await both;
    expect(a).toEqual(b);
    expect(host.posts.filter((one) => one.type === "create")).toHaveLength(1);
  });
});

describe("settings bridge: rename", () => {
  it("renames through PATCH {name}, refusing a taken name or an unknown bot", async () => {
    const host = new FakeSettingsHost([MAIN, { id: "p1", name: "Alpha", role: "project" }, { id: "p2", name: "Beta", role: "project" }]);
    expect(await renameBot("p1", "Gamma\nmore", host)).toEqual({ ok: true, result: { botId: "p1", name: "Gamma" } });
    expect(host.posts).toEqual([{ type: "projectSettings", id: "p1", name: "Gamma" }]);
    expect(await renameBot("p1", "beta", host)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await renameBot("nope", "Delta", host)).toMatchObject({ ok: false, error: { code: "not_found" } });
    host.answer = () => ({ ok: false, status: 404 });
    expect(await renameBot("main", "Boss", host)).toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});

describe("settings bridge: workers' part of bot.configure", () => {
  const configure = (rest: Record<string, unknown>) => Command.parse({ type: "bot.configure", botId: "p1", ...rest }) as Extract<Command, { type: "bot.configure" }>;

  it("maps one engine's worker choice to Core v5's worker default", () => {
    expect(workerPatch(configure({ subagentModel: "claude-sonnet-5-5", subagentEffort: "high" })))
      .toEqual({ defaultWorkerEngine: "claude", defaultWorkerModel: "claude-sonnet-5-5", defaultWorkerEffort: "high" });
    expect(workerPatch(configure({ agyWorkerEffort: "low" }))).toEqual({ defaultWorkerEngine: "agy", defaultWorkerEffort: "low" });
    expect(workerPatch(configure({ codexWorkers: { model: "gpt-5", effort: "medium", fast: null } })))
      .toEqual({ defaultWorkerEngine: "codex", defaultWorkerModel: "gpt-5", defaultWorkerEffort: "medium" });
    expect(workerPatch(configure({ codexWorkers: null }))).toEqual({ defaultWorkerEngine: "codex", defaultWorkerModel: null, defaultWorkerEffort: null });
  });

  it("refuses two engines at once, Codex Fast mode, max on Codex and nothing at all", () => {
    expect(workerPatch(configure({ subagentModel: "a", agyWorkerModel: "b" }))).toHaveProperty("refused");
    expect(workerPatch(configure({ codexWorkerFast: true }))).toHaveProperty("refused");
    expect(workerPatch(configure({ codexWorkers: { model: null, effort: "max", fast: null } }))).toHaveProperty("refused");
    expect(workerPatch(configure({ model: "x" }))).toHaveProperty("refused");
    // An empty model is not "no change" or "the default": it is refused, not sent (CS-12).
    expect(workerPatch({ type: "bot.configure", botId: "p1", subagentModel: "" })).toHaveProperty("refused");
    expect(workerPatch({ type: "bot.configure", botId: "p1", codexWorkers: { model: "", effort: null, fast: null } })).toHaveProperty("refused");
  });

  it("shows the worker fields from Core v5's project as BotSettingsView parts", () => {
    const base = { botId: "p1", engines: ["claude"], model: null, effort: null, codexModel: null };
    const claude = workerChoicesView({ id: "p1", name: "A", defaultWorkerEngine: "claude", defaultWorkerModel: "m", defaultWorkerEffort: "high" });
    expect(BotSettingsView.parse({ ...base, ...claude })).toMatchObject({ subagentModel: "m", subagentEffort: "high", codexWorkers: null });
    const codex = workerChoicesView({ id: "p1", name: "A", defaultWorkerEngine: "codex", defaultWorkerModel: "g" });
    expect(BotSettingsView.parse({ ...base, ...codex })).toMatchObject({ subagentModel: null, codexWorkers: { model: "g", effort: null, fast: null } });
  });
});

describe("settings bridge: answerSettingsCommand", () => {
  it("answers only its own commands", async () => {
    const host = new FakeSettingsHost([MAIN]);
    expect(await run(host, { type: "chat.read", botId: "main" })).toBeNull();
    expect(await run(host, { type: "settings.get" })).toBeNull();
    expect(SETTINGS_COMMANDS).toContain("bots.create");
  });

  it("writes the app's engine defaults into every bot's choices and tells each row", async () => {
    const store = new LocalStore(null, "en");
    store.set({ key: "defaultEngines", value: ["claude", "codex"] });
    store.set({ key: "defaultPrimaryEngine", value: "codex" });
    store.set({ key: "defaultEngineModel", value: { engine: "codex", model: "gpt-5" } });
    store.set({ key: "defaultEffort", value: { engine: "claude", effort: "high" } });
    store.setChoices("p1", { model: "old", effort: "low" });
    const host = new FakeSettingsHost([MAIN, { id: "p1", name: "Alpha", role: "project" }], store);
    const answer = await run(host, { type: "engineDefaults.applyAll", confirmed: true });
    expect(answer).toEqual({ ok: true, result: { applied: 2, failed: [] } });
    expect(store.choicesOf("p1")).toMatchObject({ primary: "codex", codexModel: "gpt-5", model: null, efforts: { claude: "high", codex: null, agy: null } });
    expect(host.told).toEqual(["main", "p1"]);
  });

  it("writes nothing without confirmed: true (CS-12)", () => {
    const store = new LocalStore(null, "en");
    store.setChoices("p1", { model: "old" });
    const host = new FakeSettingsHost([MAIN, { id: "p1", name: "Alpha", role: "project" }], store);
    for (const confirmed of [undefined, false, "true", 1]) {
      expect(applyEngineDefaults(host, confirmed)).toMatchObject({ ok: false, error: { code: "bad_request" } });
    }
    expect(store.choicesOf("p1")).toEqual({ model: "old" });
    expect(host.told).toEqual([]);
    expect(() => Command.parse({ type: "engineDefaults.applyAll" })).toThrow();
  });

  it("lists a bot whose choices cannot be written and goes on", async () => {
    const store = new LocalStore(null, "en");
    const host = new FakeSettingsHost([MAIN, { id: "p1", name: "Alpha", role: "project" }], store);
    const write = store.setChoices.bind(store);
    store.setChoices = (botId, choices) => { if (botId === "main") throw new Error("disk full"); write(botId, choices); };
    const answer = await run(host, { type: "engineDefaults.applyAll", confirmed: true });
    expect(answer).toEqual({ ok: true, result: { applied: 1, failed: [{ botId: "main", name: "Main", reason: "disk full" }] } });
  });

  it("answers skills.view and doctor from the machine's own services, in the contract's shapes", async () => {
    const host = new FakeSettingsHost([MAIN]);
    const skills = await run(host, { type: "skills.view" });
    expect(skills?.ok && SkillsView.parse(skills.result)).toBeTruthy();
    const view = await run(host, { type: "doctor.view" });
    expect(view?.ok && DoctorView.parse(view.result)).toBeTruthy();
    const ran = await run(host, { type: "doctor.run", includeLatest: true });
    expect(ran?.ok && DoctorView.parse(ran.result).includedLatest).toBe(true);
    host.doctorFails = true;
    expect(await run(host, { type: "doctor.run", includeLatest: false })).toMatchObject({ ok: false, error: { code: "internal", message: expect.stringContaining("npm missing") } });
    expect(host.doctorRuns).toEqual([true, false]);
  });

  it("keeps settings.updated-style views valid: the store's settings parse", () => {
    const settings: SettingsView = new LocalStore(null, "en").settings();
    envelope({ type: "settings.updated", settings });
  });
});
