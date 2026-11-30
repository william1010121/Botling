// The second batch of Core collaborators on narrow hosts (C7): CoreSkills, CoreAgents and CoreProjects take `SkillsHost`,
// `AgentsHost` and `ProjectsHost` (a `Readonly<Pick<Core, …>>`), so each test below builds a small typed host of exactly those
// members, without a `Core`, and watches what the collaborator asks of it.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreAgents, type AgentsHost } from "../../src/core/server/agents";
import { CoreProjects, type ProjectsHost } from "../../src/core/server/projects";
import { CoreSkills, type SkillsHost } from "../../src/core/server/skills";
import type { AgentRecord } from "../../src/core/agent-registry";
import type { Bot } from "../../src/core/bot";
import type { BotRequest } from "../../src/core/reply";
import type { BotProfile } from "../../src/core/store/workspace";
import { ContractError } from "../../src/contract";

const roots: string[] = [];
function tmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "core-collab-2-")));
  roots.push(dir);
  return dir;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const profile = (id: string, extra: Partial<BotProfile> = {}): BotProfile => ({ id, name: `Bot ${id}`, role: "bot", avatar: "a", folder: `/nowhere/${id}`, memoryPath: "memory.md", storeDir: `/nowhere/${id}/.bot`, tools: [], job: null, problem: null, ...extra });
/** The one place a bot double is made: only what the collaborator under test reads. */
const botDouble = (id: string, role: BotProfile["role"], extra: object = {}): Bot => ({ id, profile: profile(id, { role }), ...extra }) as unknown as Bot;

function notWhileBuilding(): never { throw new Error("not while building"); }

describe("CoreSkills on SkillsHost", () => {
  it("reads only `options` while it is built; bots, plugins, skillPlace and log are read when the service asks", () => {
    const reads: string[] = [];
    const host: SkillsHost = {
      get options() { reads.push("options"); return { dataDir: tmp() } as SkillsHost["options"]; },
      get bots() { reads.push("bots"); return new Map<string, Bot>(); },
      get plugins(): SkillsHost["plugins"] { reads.push("plugins"); return notWhileBuilding(); },
      get skillPlace(): SkillsHost["skillPlace"] { reads.push("skillPlace"); return notWhileBuilding(); },
      get log() { reads.push("log"); return () => {}; },
    };
    const skills = new CoreSkills(host);
    expect(reads).toEqual(["options"]);
    expect(skills.service).toBeDefined();
  });
});

describe("CoreProjects on ProjectsHost", () => {
  function projectsHost(dataDir: string, profiles: BotProfile[] = []) {
    const calls = { botRequested: vi.fn(), seed: vi.fn(), attach: vi.fn(), log: vi.fn() };
    const host: ProjectsHost = {
      agentTag: vi.fn(async () => undefined),
      attach: calls.attach,
      botRequested: calls.botRequested,
      bots: new Map<string, Bot>(),
      log: calls.log,
      mainBot: () => null,
      maintainerId: "maintainer",
      options: { dataDir } as ProjectsHost["options"],
      profiles,
      removeBotRequested: vi.fn(),
      removeSubBotRequested: vi.fn(async () => undefined),
      seedEngineDefaults: calls.seed,
      showOpenQuestion: vi.fn(),
      subBotRequested: vi.fn(async () => undefined),
    };
    return { host, calls };
  }

  it("addProject refuses a folder that does not exist, and gives an existing project back without adding", () => {
    const dir = tmp();
    const folder = join(dir, "proj");
    mkdirSync(folder);
    const { host, calls } = projectsHost(join(dir, "data"), [profile("P1", { folder })]);
    const projects = new CoreProjects(host);
    expect(() => projects.addProject(join(dir, "missing"))).toThrow(ContractError);
    expect(projects.addProject(folder)).toEqual({ botId: "P1", added: false });
    expect(calls.attach).not.toHaveBeenCalled();
    expect(calls.seed).not.toHaveBeenCalled();
  });

  it("addProject seeds the engine defaults, attaches the new bot and logs, all through the host", () => {
    const dir = tmp();
    const folder = join(dir, "proj");
    mkdirSync(folder);
    mkdirSync(join(dir, "data"));
    const { host, calls } = projectsHost(join(dir, "data"));
    const result = new CoreProjects(host).addProject(folder);
    expect(result.added).toBe(true);
    expect(calls.seed).toHaveBeenCalledWith(result.botId);
    expect(calls.attach).toHaveBeenCalledTimes(1);
    expect(calls.attach.mock.calls[0]![0]).toMatchObject({ id: result.botId });
    expect(calls.log).toHaveBeenCalledWith(expect.stringContaining("added project"));
  });

  it("a new-bot request from the main bot reaches host.botRequested; from another bot it is dropped; a throwing host call is logged", async () => {
    const { host, calls } = projectsHost(tmp());
    const projects = new CoreProjects(host);
    const newBot: BotRequest = { kind: "newBot", name: "Helper", job: "do things" };
    const called = new Promise<void>((resolve) => calls.botRequested.mockImplementation(() => { resolve(); }));
    expect(projects.projectRequests(botDouble("main", "main"), [newBot])).toEqual([]);
    await called; // the action runs on setImmediate: wait for the host call itself
    expect(calls.botRequested).toHaveBeenCalledWith("Helper", "do things", null);

    calls.botRequested.mockClear();
    projects.projectRequests(botDouble("other", "bot"), [newBot]);
    expect(calls.botRequested).not.toHaveBeenCalled(); // nothing was queued for it, so there is nothing to wait for

    const logged = new Promise<void>((resolve) => calls.log.mockImplementation(() => { resolve(); }));
    calls.botRequested.mockImplementation(() => { throw new Error("boom"); });
    projects.projectRequests(botDouble("main", "main"), [newBot]);
    await logged;
    expect(calls.log).toHaveBeenCalledWith("request: boom");
  });
});

describe("CoreAgents on AgentsHost", () => {
  function agentsHost(profiles: BotProfile[], bots: Map<string, Bot>) {
    const state = { activated: false };
    const host: { -readonly [K in keyof AgentsHost]: AgentsHost[K] } = {
      activated: false,
      bot: vi.fn(),
      bots,
      log: vi.fn(),
      maintainerId: "maintainer",
      makeSubBot: vi.fn(),
      options: { dataDir: "/nowhere" } as AgentsHost["options"],
      profiles,
      removeBot: vi.fn(async () => ({ removed: true })),
      removed: new Set<string>(),
      subBotRequested: vi.fn(async () => undefined),
    };
    return { host, state };
  }

  it("agentBotName reads host.profiles at call time: main bot, a named bot, a removed bot", () => {
    const profiles = [profile("M", { role: "main" }), profile("B", { name: "Builder" })];
    const { host } = agentsHost(profiles, new Map());
    const agents = new CoreAgents(host);
    expect(agents.agentBotName("M")).toBe("Main bot");
    expect(agents.agentBotName("B")).toBe("Builder");
    expect(agents.agentBotName("gone")).toBe("a removed bot");
    profiles.pop(); // the host's list changes after the collaborator was built
    expect(agents.agentBotName("B")).toBe("a removed bot");
  });

  it("agentChanged refreshes the owner bots through host.bots, and writes no status file before the core is active", () => {
    const refreshed: string[] = [];
    const bots = new Map<string, Bot>(["new", "old", "host"].map((id) => [id, botDouble(id, "bot", { refresh: () => { refreshed.push(id); } })]));
    const { host } = agentsHost([profile("new"), profile("old"), profile("host")], bots);
    const agents = new CoreAgents(host);
    const record = (owner: string): AgentRecord => ({
      id: "agent-1", nativeId: "w1", engine: "claude", createdAt: 1, endedAt: null, state: "running",
      owner: { botId: owner, engine: "claude" }, host: { botId: "host", engine: "claude", kind: "claude-sidechain" },
      summary: { description: "Job", prompt: "p", statusFile: null },
      ownerView: { unsettledAt: null, settledAt: null }, relay: { muted: false },
    }) as unknown as AgentRecord;
    agents.agentChanged(record("new"), record("old"));
    expect(refreshed.sort()).toEqual(["host", "new", "old"]);
    expect(host.log).not.toHaveBeenCalled();

    refreshed.length = 0;
    const same = record("host"); // owner = host: not detached, no previous: nothing to tell
    agents.agentChanged(same, null);
    expect(refreshed).toEqual([]);
  });
});
