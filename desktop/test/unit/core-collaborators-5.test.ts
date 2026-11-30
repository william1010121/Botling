// The fifth batch of Core collaborators on narrow hosts (C9b): CoreBots takes `BotsHost` (a `Readonly<Pick<Core, …>>`). The tests build a small
// host of exactly those members (`hostOf` checks that no member is missing or extra), without a `Core`, and watch what the collaborator
// reads from it and asks of it. Making a bot writes its folder and projects.json under a temp data folder.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreBots, type BotsHost } from "../../src/core/server/bots";
import type { Bot } from "../../src/core/bot";
import type { BotProfile } from "../../src/core/store/workspace";
import { ContractError, PROTOCOL_VERSION } from "../../src/contract";

/** A host with exactly the members of `H`: a missing or an extra member is a type error here, the values are only doubles. */
function hostOf<H>(members: Record<keyof H, unknown>): H { return members as unknown as H; }

const roots: string[] = [];
function tmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "core-collab-5-")));
  roots.push(dir);
  return dir;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const profile = (id: string, extra: Partial<BotProfile> = {}): BotProfile => ({
  id, name: `Bot ${id}`, role: "bot", avatar: "a", folder: `/nowhere/${id}`, memoryPath: "memory.md", storeDir: `/nowhere/${id}/.bot`,
  tools: [], job: null, problem: null, instructions: null, ...extra,
});

function botsHost() {
  const dataDir = tmp();
  const emitted: unknown[] = [];
  const events: unknown[] = [];
  const main = { appNotice: vi.fn(), settleAppQuestion: vi.fn(), openCopies: vi.fn(() => []) };
  const calls = {
    checkBot: vi.fn(), agentsOfRemovedBot: vi.fn(), refreshWaiting: vi.fn(), briefAwakeMainBot: vi.fn(), log: vi.fn(),
    pluginEvent: vi.fn(), cancelOwner: vi.fn(async () => {}), pluginBot: vi.fn(() => undefined),
  };
  let seq = 0;
  const unused = (name: string) => () => { throw new Error(`${name}: not used by this test`); };
  const host = hostOf<BotsHost>({
    activated: true,
    agentPort: unused("agentPort"),
    agentWiring: unused("agentWiring"),
    agentsOfRemovedBot: calls.agentsOfRemovedBot,
    agyWorkerPrompt: unused("agyWorkerPrompt"),
    botInfo: unused("botInfo"),
    botView: (bot: Bot) => ({ id: bot.id }),
    briefAwakeMainBot: calls.briefAwakeMainBot,
    buildTally: undefined,
    checkBot: calls.checkBot,
    codexWorkerPrompt: unused("codexWorkerPrompt"),
    components: {},
    conversations: undefined,
    copies: new Map(),
    developerBriefing: unused("developerBriefing"),
    epoch: "epoch-1",
    event: (event: unknown) => { events.push(event); },
    ledger: { record: vi.fn() },
    log: calls.log,
    mainBot: () => main,
    mainBotId: "MAIN",
    maintainer: { approvedFolders: () => [] },
    maintainerId: "MAINT",
    makeSubBot: unused("makeSubBot"),
    nextSeq: () => ++seq,
    options: { dataDir, emit: (message: unknown) => { emitted.push(message); } },
    orchestrationRules: unused("orchestrationRules"),
    ownedAgentsNote: unused("ownedAgentsNote"),
    pipelines: { cancelOwner: calls.cancelOwner },
    pluginBot: calls.pluginBot,
    plugins: { event: calls.pluginEvent },
    projectBriefing: unused("projectBriefing"),
    projectRequests: unused("projectRequests"),
    prompts: unused("prompts"),
    refreshWaiting: calls.refreshWaiting,
    replied: unused("replied"),
    specialSkills: unused("specialSkills"),
    usage: {},
    workerNoted: unused("workerNoted"),
  });
  return { host, dataDir, emitted, events, calls, main };
}

/** A `CoreBots` whose `newBot` (what `Core` sets: it makes the real Bot) only makes a double and puts it in `bots`. */
function botsOn(host: BotsHost) {
  const bots = new CoreBots(host);
  bots.newBot = (made: BotProfile) => {
    const bot = { id: made.id, profile: made, lines: () => [], shutdown: vi.fn(async () => {}), relay: vi.fn() } as unknown as Bot;
    bots.bots.set(made.id, bot);
    return bot;
  };
  return bots;
}

describe("CoreBots on BotsHost", () => {
  it("makeBot refuses an empty name or job, a name that passes for someone else, and a plugin bot the user removed", () => {
    const { host } = botsHost();
    const bots = botsOn(host);
    bots.profiles = [profile("B1", { name: "Writer" }), profile("PM", { role: "manager", name: "Docs" })];
    expect(bots.makeBot("", "do it")).toEqual({ kind: "empty" });
    expect(bots.makeBot("Helper", "  ")).toEqual({ kind: "empty" });
    expect(bots.makeBot("main BOT", "x")).toEqual({ kind: "taken" });
    expect(bots.makeBot("docs", "x")).toEqual({ kind: "taken" });
    expect(bots.makeBot("writer", "x")).toEqual({ kind: "existing", botId: "B1" });
    expect(bots.makeBot("writer", "x", { plugin: "news" })).toEqual({ kind: "taken" });
    bots.removedPluginBots.add("news/reader");
    expect(bots.makeBot("Reader", "x", { plugin: "news" })).toEqual({ kind: "removedByUser" });
  });

  it("makeBot makes the folder and the row, attaches the bot before Maintainer, tells the windows and the main bot through the host", () => {
    const { host, dataDir, events, calls, main } = botsHost();
    const bots = botsOn(host);
    bots.profiles = [profile("MAIN", { role: "main" }), profile("MAINT", { name: "Maintainer" })];
    bots.order = ["MAIN", "MAINT"];
    const made = bots.makeBot("Helper", "Tidy the notes", { by: "Test" });
    expect(made.kind).toBe("made");
    const id = (made as { botId: string }).botId;
    expect(bots.profiles.map((entry) => entry.id)).toEqual(["MAIN", id, "MAINT"]);
    expect(bots.order).toEqual(["MAIN", id, "MAINT"]);
    expect(events).toEqual([{ type: "bot.updated", bot: { id } }]);
    expect(JSON.parse(readFileSync(join(dataDir, "projects.json"), "utf8"))).toMatchObject([{ id, name: "Helper", job: "Tidy the notes" }]);
    expect(main.appNotice).toHaveBeenCalledWith(expect.stringContaining('New bot "Helper" (made by Test)'), undefined, undefined, { sourceID: id });
    expect(calls.briefAwakeMainBot).toHaveBeenCalledTimes(1);
    expect(calls.log).toHaveBeenCalledWith(expect.stringContaining("made the bot Helper"));
  });

  it("removeBot checks the bot through the host, refuses the main bot and Maintainer, and for a project bot does everything the host must hear of", async () => {
    const { host, dataDir, emitted, calls, main } = botsHost();
    const bots = botsOn(host);
    bots.profiles = [profile("MAIN", { role: "main" }), profile("B1", { name: "Writer", plugin: "news" }), profile("MAINT", { name: "Maintainer" })];
    bots.order = ["MAIN", "B1", "MAINT"];
    const made = bots.attach(bots.profiles[1]!);
    await expect(bots.removeBot("MAIN")).rejects.toMatchObject({ code: "forbidden" });
    await expect(bots.removeBot("MAINT")).rejects.toBeInstanceOf(ContractError);
    expect(calls.checkBot).toHaveBeenCalledWith("MAIN");
    await expect(bots.removeBot("B1")).resolves.toEqual({ removed: true });
    expect(calls.agentsOfRemovedBot).toHaveBeenCalledWith("B1");
    expect(calls.cancelOwner).toHaveBeenCalledWith("B1");
    expect(bots.removed.has("B1")).toBe(true);
    expect(bots.bots.has("B1")).toBe(false);
    expect(bots.profiles.map((entry) => entry.id)).toEqual(["MAIN", "MAINT"]);
    expect(emitted).toEqual([{ v: PROTOCOL_VERSION, epoch: "epoch-1", seq: 1, event: { type: "bot.removed", botId: "B1" } }]);
    expect(calls.pluginEvent).toHaveBeenCalledWith("botRemoved", { botId: "B1" });
    expect(calls.refreshWaiting).toHaveBeenCalledTimes(1);
    expect(made.shutdown).toHaveBeenCalledWith({ tidy: false });
    expect(main.appNotice).toHaveBeenCalledWith(expect.stringContaining('Removed the bot "Writer"'));
    expect(JSON.parse(readFileSync(join(dataDir, "removed-bots.json"), "utf8"))).toEqual(["news/writer"]);
    expect(existsSync(join(dataDir, "projects.json"))).toBe(true);
  });

  it("createPluginBot asks the host for a named parent and refuses one it does not know", () => {
    const { host, calls } = botsHost();
    const bots = botsOn(host);
    expect(() => bots.createPluginBot("news", "News", { name: "Sub", job: "x", parent: "NOPE" })).toThrow("No such bot.");
    expect(calls.pluginBot).toHaveBeenCalledWith("NOPE");
  });
});
