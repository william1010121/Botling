// The sixth batch of Core collaborators on narrow hosts (C9c): CoreBotOptions (made out of CoreBots) takes `BotOptionsHost` and the two sub
// bot readers of CoreBots. `Bot` is replaced by a class that only keeps the options it is given, so each test reads what `build` assembled
// from a small host of exactly the members of `BotOptionsHost` (`hostOf` checks that none is missing or extra), without a `Core`.
import { describe, expect, it, vi } from "vitest";
import { CoreBotOptions, type BotOptionsHost, type BotOptionsLists } from "../../src/core/server/bot-options";
import type { BotProfile } from "../../src/core/store/workspace";
import { siteToolsFolder } from "../../src/core/site-tools-guard";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GRAPHIC_REPLY_RULE } from "../../src/core/prompt-arch/words";
import { tempDir } from "../helpers";
import type { AppSettingsPort } from "../../src/core/app-tools/app-settings";

const made = vi.hoisted(() => ({ options: [] as Record<string, unknown>[] }));
vi.mock("../../src/core/bot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/bot")>()),
  Bot: class { constructor(options: Record<string, unknown>) { made.options.push(options); } },
}));

/** A host with exactly the members of `H`: a missing or an extra member is a type error here, the values are only doubles. */
function hostOf<H>(members: Record<keyof H, unknown>): H { return members as unknown as H; }

const profile = (id: string, extra: Partial<BotProfile> = {}): BotProfile => ({
  id, name: `Bot ${id}`, role: "bot", avatar: "a", folder: `/nowhere/${id}`, memoryPath: "memory.md", storeDir: `/nowhere/${id}/.bot`,
  tools: [], job: null, problem: null, instructions: null, ...extra,
});

function setup(optionsExtra: object = {}) {
  const profiles: BotProfile[] = [];
  const emitted: unknown[] = [];
  const calls = {
    log: vi.fn(), event: vi.fn((event: unknown) => { emitted.push(event); }), record: vi.fn(), note: vi.fn(),
    projectBriefing: vi.fn(() => "PROJECTS"), developerBriefing: vi.fn((id: string) => `DEV ${id}`), ownedAgentsNote: vi.fn(() => "AGENTS"),
    sessionFolder: vi.fn((_id: string): { cwd: string; addDirs: string[]; note?: string } | undefined => undefined),
    subBotRows: vi.fn(() => ["ROW"]), workerNoted: vi.fn(),
  };
  const state = { activated: false, conversations: undefined as { speakers: Map<string, unknown> } | undefined, developer: null as string | null };
  const host = hostOf<BotOptionsHost>({
    get activated() { return state.activated; },
    agentPort: () => ({ port: true }),
    bot: vi.fn(),
    bots: new Map(),
    agentWiring: () => ({ wiring: true }),
    agyWorkerPrompt: () => "agy",
    botInfo: () => ({}),
    buildTally: undefined,
    codexWorkerPrompt: () => "codex",
    components: {},
    get conversations() { return state.conversations; },
    developerBriefing: calls.developerBriefing,
    developerProject: () => (state.developer ? { id: state.developer } : null) as never,
    settingsNow: () => ({ view: true }) as never,
    changeSetting: vi.fn(() => ({ changed: true }) as never),
    handle: vi.fn(),
    event: calls.event,
    language: () => "en",
    ledger: { record: vi.fn() },
    log: calls.log,
    maintainer: { approvedFolders: () => ["/approved"] },
    maintainerId: "MAINT",
    options: { dataDir: "/data", ...optionsExtra },
    orchestrationRules: () => "rules",
    ownedAgentsNote: calls.ownedAgentsNote,
    plugins: { sessionFolder: calls.sessionFolder, admitWorker: vi.fn(), gateWorkerMessage: vi.fn() },
    profiles,
    projectBriefing: calls.projectBriefing,
    projectRequests: (_bot: unknown, requests: unknown) => requests,
    prompts: () => ({ prompts: true }),
    replied: vi.fn(),
    specialSkills: () => [],
    corePluginWorld: { tabs: { reference: () => undefined, tools: { stamp: () => undefined, forBot: () => [] } } },
    usage: { record: calls.record, note: calls.note },
    workerNoted: calls.workerNoted,
  });
  const lists: BotOptionsLists = { subBotRows: calls.subBotRows as unknown as BotOptionsLists["subBotRows"] };
  const build = (made1: BotProfile) => {
    new CoreBotOptions(host, lists).build(made1, {} as never, (() => ({})) as never);
    return made.options[made.options.length - 1]!;
  };
  return { host, profiles, calls, state, emitted, build };
}

/** An option that is a function, called. */
const call = (options: Record<string, unknown>, name: string, ...args: unknown[]) => (options[name] as (...a: unknown[]) => unknown)(...args);

describe("CoreBotOptions on BotOptionsHost", () => {
  it("passes the core's options through, with the defaults, and sends the bot's events, log lines and usage to the host", () => {
    const { build, calls, emitted } = setup({ idleMs: 7 });
    const options = build(profile("B1"));
    expect(options.idleMs).toBe(7);
    expect(options.approvalTimeoutMs).toBe(10 * 60_000);
    expect(options.interruptGraceMs).toBe(2_000);
    call(options, "emit", { type: "x" });
    call(options, "log", "line");
    call(options, "usage", "name", 1, 2);
    call(options, "rateLimits", "claude", { a: 1 });
    expect(emitted).toEqual([{ type: "x" }]);
    expect(calls.log).toHaveBeenCalledWith("line");
    expect(calls.record).toHaveBeenCalledWith(1, 2, "name");
    expect(calls.note).toHaveBeenCalledWith("claude", { a: 1 });
  });

  it("defers a bot's startup only while the host is not activated (read when the bot is made)", () => {
    const { build, state } = setup({ deferStartup: true });
    expect(build(profile("B1")).deferStartup).toBe(true);
    state.activated = true;
    expect(build(profile("B2")).deferStartup).toBe(false);
  });

  it("the main bot wakes with the project list and reads every project's folder from the host's live list", () => {
    const { build, calls, profiles } = setup();
    const options = build(profile("MAIN", { role: "main" }));
    expect(call(options, "wakeNote")).toBe("PROJECTS");
    expect(calls.projectBriefing).toHaveBeenCalledTimes(1);
    expect(call(options, "addDirs")).toEqual([]);
    profiles.push(profile("P1", { role: "manager", folder: "/work/p1" }), profile("S1", { parent: "P1", folder: "/work/s1" }), profile("MAIN", { role: "main" }));
    expect(call(options, "addDirs")).toEqual(["/work/p1/.bot"]);
    expect(options.subBotRows).toBeUndefined();
  });

  it("a project manager's wake note joins the developer, folder and agents notes, and its child chat rows come from CoreBots", () => {
    const { build, calls } = setup();
    calls.sessionFolder.mockReturnValue({ cwd: "/work/other", addDirs: ["/extra"], note: "FOLDER" });
    const options = build(profile("P1", { role: "manager", folder: "/work/p1" }));
    expect(call(options, "wakeNote")).toBe("DEV P1\n\nFOLDER\n\nAGENTS");
    expect(call(options, "worktree")).toEqual({ cwd: "/work/other", addDirs: ["/extra"] });
    expect(call(options, "subBotRows")).toEqual(["ROW"]);
    expect(calls.subBotRows).toHaveBeenCalledWith("P1");
    expect(options.siteToolsFolder).toBe(siteToolsFolder("/data", undefined));
  });

  it("Maintainer never moves, has no wake note or sub bot rows, may read the folders it was given, and has no site tools guard", () => {
    const { build } = setup();
    const options = build(profile("MAINT", { name: "Maintainer" }));
    expect(options.wakeNote).toBeUndefined();
    expect(options.worktree).toBeUndefined();
    expect(options.subBotRows).toBeUndefined();
    expect(options.siteToolsFolder).toBeUndefined();
    expect(call(options, "addDirs")).toEqual([siteToolsFolder("/data", undefined), "/approved"]);
  });

  it("the call-in readers answer nothing until the host has conversations, then read them (they are asked while the bots are made)", () => {
    const { build, state } = setup();
    const options = build(profile("B1"));
    expect(call(options, "guest")).toBeNull();
    expect(call(options, "callIns")).toEqual([]);
    state.conversations = { speakers: new Map([["B1", "SPEAKER"]]) };
    expect(call(options, "guest")).toBe("SPEAKER");
  });

  it("app_settings: only a project manager gets the port; it is listed and stamped only while that bot is the developer project", () => {
    const { build, state } = setup();
    const options = build(profile("P1", { role: "manager", folder: "/work/p1" }));
    const port = options.appSettings as AppSettingsPort;
    expect(port.allowed()).toBe(false);
    expect((call(options, "tabTools") as { name: string }[]).map((tool) => tool.name)).toEqual([]);
    expect(call(options, "tabToolStamp")).toBeUndefined();
    state.developer = "P1";
    expect(port.allowed()).toBe(true);
    expect((call(options, "tabTools") as { name: string }[]).map((tool) => tool.name)).toEqual(["app_settings", "app_restart_bot"]);
    expect(call(options, "tabToolStamp")).toBe("+app_settings+app_restart_bot");
    expect(port.view()).toEqual({ view: true });
    expect(port.change({ key: "appTheme", value: "light" })).toEqual({ changed: true });
    state.developer = "P2";
    expect(port.allowed()).toBe(false);
    expect(build(profile("MAIN", { role: "main" })).appSettings).toBeUndefined();
    // Maintainer is never offered it, even as a manager named the developer project (the maintainerId check, not the role check).
    state.developer = "MAINT";
    expect(build(profile("MAINT", { role: "manager" })).appSettings).toBeUndefined();
  });

  it("a bot's workerNoted goes to the host with the bot's id", () => {
    const { build, calls } = setup();
    call(build(profile("B1")), "workerNoted", "note");
    expect(calls.workerNoted).toHaveBeenCalledWith("B1", "note");
  });

  it("the visual-reply rule is read from <data>/prompt-overrides/graphic-reply.txt while settings.json has developer mode on", () => {
    const dataDir = tempDir("bot-options-override");
    try {
      mkdirSync(join(dataDir, "prompt-overrides"));
      writeFileSync(join(dataDir, "prompt-overrides", "graphic-reply.txt"), "HOT RULE");
      const { build } = setup({ dataDir });
      const options = build(profile("B1"));
      expect(call(options, "graphicReplyRule")).toBe(GRAPHIC_REPLY_RULE);
      writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ developerMode: true }));
      expect(call(options, "graphicReplyRule")).toBe("HOT RULE");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
