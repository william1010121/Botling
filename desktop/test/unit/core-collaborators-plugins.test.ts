// Core collaborators on narrow hosts (C10): CorePluginSide and CorePluginWorld take `PluginSideHost` and `PluginWorldHost` (a
// `Readonly<Pick<Core, …>>`). Each test builds a small host of exactly those members (`hostOf` checks that no member is missing or extra),
// without a `Core`, and watches what the collaborator asks of it.
import { describe, expect, it, vi } from "vitest";
import { CorePluginSide, type PluginSideHost } from "../../src/core/server/plugin-side";
import { CorePluginWorld, MAINTAINER_WORKER_PLUGINS, type PluginWorldHost } from "../../src/core/server/plugin-world";
import type { Bot } from "../../src/core/bot";
import type { BotProfile } from "../../src/core/store/workspace";
import type { ChatRecord } from "../../src/core/store/records";
import { ContractError } from "../../src/contract";

/** A host with exactly the members of `H`: a missing or an extra member is a type error here, the values are only doubles. */
function hostOf<H>(members: Record<keyof H, unknown>): H { return members as H; }

const profile = (id: string, extra: Partial<BotProfile> = {}): BotProfile => ({
  id, name: `Bot ${id}`, role: "bot", avatar: "a", folder: `/nowhere/${id}`, memoryPath: "memory.md", storeDir: `/nowhere/${id}/.bot`,
  tools: [], job: null, problem: null, instructions: null, ...extra,
});
/** The one place a bot double is made: only what the collaborator under test reads. */
const botDouble = (id: string, extra: object = {}, role: BotProfile["role"] = "bot"): Bot => ({ id, profile: profile(id, { role }), awake: true, ...extra }) as Bot;

const record = (text: string): ChatRecord => ({ id: "r1", date: 0, text, role: "bot" });

describe("CorePluginSide on PluginSideHost", () => {
  function sideHost() {
    const bots = new Map<string, Bot>();
    const removed = new Set<string>();
    const profiles: BotProfile[] = [];
    const calls = {
      subBotReplied: vi.fn(),
      deliverInboxes: vi.fn(),
      componentsTick: vi.fn(),
      checkBot: vi.fn(),
      receiveBotMention: vi.fn(),
      settle: vi.fn(),
      replied: vi.fn(),
      event: vi.fn(),
    };
    const state = { main: null as Bot | null };
    const host = hostOf<PluginSideHost>({
      bot: (id: string) => bots.get(id),
      bots,
      checkBot: calls.checkBot,
      components: { library: {}, commands: {} },
      componentsTick: calls.componentsTick,
      conversations: { receiveBotMention: calls.receiveBotMention },
      deliverInboxes: calls.deliverInboxes,
      isSubBot: () => false,
      mainBot: () => state.main,
      mainBotId: "main-1",
      maintainer: { settle: calls.settle },
      maintainerId: "maintainer",
      options: { dataDir: "/nowhere/data" },
      order: [] as string[],
      outId: (id: string) => `out-${id}`,
      pending: { list: (id: string) => (id === "B1" ? ["a", "b"] : []) },
      plugins: { replied: calls.replied, event: calls.event },
      profiles,
      removed,
      send: vi.fn(),
      subBotReplied: calls.subBotReplied,
    });
    return { host, bots, removed, profiles, calls, state };
  }

  it("pluginBot answers \"main\" with the host's main bot, and a removed or unknown bot with null", () => {
    const { host, bots, removed, state } = sideHost();
    const main = botDouble("main-1", {}, "main");
    const other = botDouble("B1");
    bots.set("main-1", main);
    bots.set("B1", other);
    state.main = main;
    const side = new CorePluginSide(host);
    expect(side.pluginBot("main")).toBe(main);
    expect(side.pluginBot("B1")).toBe(other);
    expect(side.pluginBot("nope")).toBeNull();
    removed.add("B1");
    expect(side.pluginBot("B1")).toBeNull();
    state.main = null;
    expect(side.pluginBot("main")).toBeNull();
  });

  it("a reply is told to the plugins with the bot's out id, and a sub-bot's reply goes to the host", () => {
    const { host, calls } = sideHost();
    const side = new CorePluginSide(host);
    const child = botDouble("C1");
    (child.profile as { parent?: string }).parent = "B1";
    side.replied(child, record("hi"));
    expect(calls.replied).toHaveBeenCalledWith({ id: "out-C1", name: "Bot C1", role: "bot", awake: true }, "hi");
    expect(calls.subBotReplied).toHaveBeenCalledWith(child);
    expect(calls.receiveBotMention).toHaveBeenCalledTimes(1);
    expect(calls.deliverInboxes).not.toHaveBeenCalled();
    expect(calls.settle).not.toHaveBeenCalled();
  });

  it("the main bot's reply delivers the inboxes; Maintainer's reply is settled while it is the active plugin writer, and not after", () => {
    const { host, bots, calls } = sideHost();
    const side = new CorePluginSide(host);
    side.replied(botDouble("main-1", {}, "main"), record("x"));
    expect(calls.deliverInboxes).toHaveBeenCalledTimes(1);

    const maintainer = botDouble("maintainer", { view: () => ({ working: false }), views: { subagentsAtWork: false } });
    bots.set("maintainer", maintainer);
    let during: string | null = "unset";
    calls.settle.mockImplementation(() => { during = side.activePluginWriter(); });
    side.replied(maintainer, record("done"));
    expect(calls.settle).toHaveBeenCalledTimes(1);
    expect(during).toBe("maintainer");
    expect(side.activePluginWriter()).toBeNull();
    expect(calls.event).toHaveBeenCalledWith("libraryChanged", {});
    expect(calls.componentsTick).toHaveBeenCalled();
  });

  it("checkRemoveBot asks the host first, then refuses the main bot, Maintainer and an unknown id", () => {
    const { host, profiles, calls } = sideHost();
    profiles.push(profile("main-1", { role: "main" }), profile("maintainer"), profile("B1"));
    const side = new CorePluginSide(host);
    expect(() => side.checkRemoveBot("B1")).not.toThrow();
    expect(calls.checkBot).toHaveBeenCalledWith("B1");
    expect(() => side.checkRemoveBot("main-1")).toThrow(ContractError);
    expect(() => side.checkRemoveBot("maintainer")).toThrow(ContractError);
    expect(() => side.checkRemoveBot("gone")).toThrow(/No such bot/);
    calls.checkBot.mockImplementation(() => { throw new ContractError("not_found", "host says no"); });
    expect(() => side.checkRemoveBot("B1")).toThrow(/host says no/);
  });

  it("hasBot, botIds and pendingFiles read the host's profiles and pending files at the time of the call", () => {
    const { host, profiles } = sideHost();
    const side = new CorePluginSide(host);
    expect(side.hasBot("B1")).toBe(false);
    profiles.push(profile("B1"));
    expect(side.hasBot("B1")).toBe(true);
    expect(side.botIds()).toEqual(["B1"]);
    expect(side.pendingFiles("B1")).toBe(2);
    expect(side.pendingFiles("B2")).toBe(0);
  });
});

describe("CorePluginWorld on PluginWorldHost", () => {
  function worldHost(extraOptions: Record<string, unknown> = {}) {
    const bots = new Map<string, Bot>();
    const profiles: BotProfile[] = [];
    const calls = {
      record: vi.fn(),
      forget: vi.fn(),
      studioNow: vi.fn(() => ({ marker: "studio" })),
      followClaudeParts: vi.fn(),
      componentsTick: vi.fn(),
      markPluginsShown: vi.fn(() => true),
      event: vi.fn(),
      activePluginWriter: vi.fn((): string | null => "B1"),
      pluginWritten: vi.fn(),
      rescan: vi.fn(() => false),
    };
    const plugins = new Map<string, Bot>();
    const host = hostOf<PluginWorldHost>({
      activePluginWriter: calls.activePluginWriter,
      botInfo: (bot: Bot) => ({ id: `out-${bot.id}` }),
      bots,
      cancelRestart: vi.fn(),
      components: { library: { rescan: calls.rescan }, images: {} },
      componentsTick: calls.componentsTick,
      createPluginBot: vi.fn(),
      developerProject: () => null,
      epoch: "epoch-1",
      event: calls.event,
      followClaudeParts: calls.followClaudeParts,
      isSubBot: (id: string) => id === "SUB",
      ledger: { record: calls.record, forget: calls.forget },
      log: vi.fn(),
      mainBot: () => null,
      makeSubBot: vi.fn(),
      maintainer: {},
      maintainerId: "maintainer",
      markPluginsShown: calls.markPluginsShown,
      nextSeq: () => 1,
      options: { dataDir: "/nowhere/data", pluginWritten: calls.pluginWritten, emit: vi.fn(), ...extraOptions },
      order: [] as string[],
      outId: (id: string) => id,
      pluginBot: (id: string) => plugins.get(id) ?? null,
      plugins: { decorations: () => [] },
      prepareRestart: vi.fn(),
      profiles,
      removed: new Set<string>(),
      studioNow: calls.studioNow,
      usage: {},
      watchWorkspace: vi.fn(),
      workspaceSource: () => ({}),
      writeInstructions: vi.fn(),
    });
    const order = host.order as string[];
    return { host, bots, plugins, profiles, order, calls, world: () => new CorePluginWorld(host).pluginOptions() };
  }

  it("building the options does not build the studio seam; it is asked of the host when a plugin reads it", () => {
    const { world, calls } = worldHost();
    const options = world();
    expect(calls.studioNow).not.toHaveBeenCalled();
    expect(options.world.studio).toEqual({ marker: "studio" });
    expect(calls.studioNow).toHaveBeenCalledTimes(1);
  });

  it("world.bots lists the bots in the host's order without sub-bots, named by the host", () => {
    const { world, bots, order } = worldHost();
    bots.set("B1", botDouble("B1"));
    bots.set("SUB", botDouble("SUB"));
    bots.set("B2", botDouble("B2"));
    order.push("B1", "SUB", "B2");
    const seen = world().world;
    expect(seen.bots()).toEqual([{ id: "out-B1" }, { id: "out-B2" }]);
    order.push("B3");
    bots.set("B3", botDouble("B3"));
    expect(seen.bots()).toHaveLength(3); // the order is read at the call, not copied
  });

  it("world.send goes to the host's plugin bot, and refuses a bot the host does not know", () => {
    const { world, plugins } = worldHost();
    const send = vi.fn((_words: string, _options: object) => ({ messageId: "m1" }));
    plugins.set("B1", botDouble("B1", { send }));
    const { world: seen } = world();
    expect(() => seen.send("nope", "hi", null)).toThrow("No such bot.");
    expect(seen.send("B1", "hi", null)).toEqual({ messageId: "m1" });
    expect(send).toHaveBeenCalledWith("hi", {});
    expect(Object.hasOwn(send.mock.calls[0]![1], "tabContext")).toBe(false);
  });

  it("a plugin's workers on Maintainer are refused unless it is named in MAINTAINER_WORKER_PLUGINS; on any other bot they are not", () => {
    const { world, plugins } = worldHost();
    const port = { start: vi.fn() };
    plugins.set("maintainer", botDouble("maintainer", { workers: { pluginWorkerPort: () => port } }));
    plugins.set("B1", botDouble("B1", { workers: { pluginWorkerPort: () => port } }));
    const { world: seen } = world();
    const orchestration = seen.orchestration!;
    expect(orchestration.workers("maintainer", "other-plugin")).toMatch(/may not start workers on Maintainer/);
    expect(orchestration.workers("maintainer", undefined)).toMatch(/may not start workers on Maintainer/);
    expect(orchestration.workers("maintainer", "design-duel")).toBe(port);
    expect(MAINTAINER_WORKER_PLUGINS.has("design-duel")).toBe(true);
    expect(orchestration.workers("B1", "other-plugin")).toBe(port);
    expect(orchestration.workers("none", "design-duel")).toBe("No such bot.");
  });

  it("pluginWritten names the host's active writer, and tells nobody when there is none", () => {
    const { world, calls } = worldHost();
    const { world: seen } = world();
    seen.pluginWritten?.("catchup");
    expect(calls.pluginWritten).toHaveBeenCalledWith("catchup", "B1");
    calls.activePluginWriter.mockReturnValue(null);
    seen.pluginWritten?.("catchup");
    expect(calls.pluginWritten).toHaveBeenCalledTimes(1);
  });

  it("a change in the plugin list follows the Claude parts and ticks the components; the event goes out only when the view is new", () => {
    const { world, calls } = worldHost();
    const { world: seen } = world();
    seen.changed([] as never);
    expect(calls.followClaudeParts).toHaveBeenCalledTimes(1);
    expect(calls.componentsTick).toHaveBeenCalledTimes(1);
    expect(calls.markPluginsShown).toHaveBeenCalledWith("[]");
    expect(calls.event).toHaveBeenCalledWith({ type: "plugins.updated", plugins: [] });
    calls.markPluginsShown.mockReturnValue(false);
    seen.changed([] as never);
    expect(calls.event).toHaveBeenCalledTimes(1);
  });

  it("dataChanged and the process ledger go through the host; a bot the host does not hold is told to nobody", () => {
    const { world, bots, calls } = worldHost();
    const options = world();
    bots.set("B1", botDouble("B1"));
    options.world.dataChanged?.("gone", "p", { a: 1 });
    expect(calls.event).not.toHaveBeenCalled();
    options.world.dataChanged?.("B1", "p", { a: 1 });
    expect(calls.event).toHaveBeenCalledWith({ type: "chat.pluginData", botId: "B1", plugin: "p", data: { a: 1 } });
    options.onPid?.(11, true);
    options.onPid?.(12, false);
    expect(calls.record).toHaveBeenCalledWith(11);
    expect(calls.forget).toHaveBeenCalledWith(12);
  });
});
