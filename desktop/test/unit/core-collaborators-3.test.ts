// The third batch of Core collaborators on narrow hosts (C7b): CoreSend, CoreEvents and CoreSubBots take `SendHost`, `EventsHost` and
// `SubBotsHost` (a `Readonly<Pick<Core, …>>`). Each test builds a small host of exactly those members (`hostOf` checks that no member is
// missing or extra), without a `Core`, and watches what the collaborator asks of it.
import { describe, expect, it, vi } from "vitest";
import { CoreEvents, type EventsHost } from "../../src/core/server/events";
import { CoreSend, type SendHost } from "../../src/core/server/send";
import { CoreSubBots, type SubBotsHost } from "../../src/core/server/sub-bots";
import type { Bot } from "../../src/core/bot";
import type { BotProfile } from "../../src/core/store/workspace";
import { ContractError, PROTOCOL_VERSION, type Event } from "../../src/contract";

/** A host with exactly the members of `H`: a missing or an extra member is a type error here, the values are only doubles. */
function hostOf<H>(members: Record<keyof H, unknown>): H { return members as unknown as H; }

const profile = (id: string, extra: Partial<BotProfile> = {}): BotProfile => ({
  id, name: `Bot ${id}`, role: "bot", avatar: "a", folder: `/nowhere/${id}`, memoryPath: "memory.md", storeDir: `/nowhere/${id}/.bot`,
  tools: [], job: null, problem: null, instructions: null, ...extra,
});
/** The one place a bot double is made: only what the collaborator under test reads. */
const botDouble = (id: string, extra: object = {}, role: BotProfile["role"] = "bot"): Bot => ({ id, profile: profile(id, { role }), ...extra }) as unknown as Bot;
const event = (value: object): Event => value as Event;

describe("CoreEvents on EventsHost", () => {
  function eventsHost() {
    const emitted: unknown[] = [];
    const removed = new Set<string>();
    const calls = { pluginEvent: vi.fn(), checkWorkspaceSoon: vi.fn(), waitingSoon: vi.fn(), log: vi.fn(), closeCopiesOf: vi.fn(), closeRelayedCopies: vi.fn(), reportDelivered: vi.fn() };
    const state = { reportStarts: null as Set<string> | null };
    const reportTurns = new Map<string, { agentId: string; run: number }>();
    const host = hostOf<EventsHost>({
      agentBotName: (id: string) => id,
      agents: { byHostBot: () => undefined, reportDelivered: calls.reportDelivered },
      bots: new Map<string, Bot>(),
      checkWorkspaceSoon: calls.checkWorkspaceSoon,
      closeCopiesOf: calls.closeCopiesOf,
      closeRelayedCopies: calls.closeRelayedCopies,
      copies: new Map(),
      epoch: "epoch-1",
      handle: vi.fn(async () => ({})),
      log: calls.log,
      maintainerId: "maintainer",
      options: { emit: (message: unknown) => { emitted.push(message); } },
      pluginEvent: calls.pluginEvent,
      removed,
      get reportStarts() { return state.reportStarts; },
      reportTurns,
      waitingSoon: calls.waitingSoon,
    });
    return { host, emitted, removed, calls, state, reportTurns };
  }

  it("event numbers each event from the collaborator's own counter, with the host's epoch, then tells the plugins and the workspace watch", () => {
    const { host, emitted, calls } = eventsHost();
    const events = new CoreEvents(host);
    events.event(event({ type: "message.added", botId: "B1" }));
    events.event(event({ type: "message.removed", botId: "B1" }));
    expect(emitted).toEqual([
      { v: PROTOCOL_VERSION, epoch: "epoch-1", seq: 1, event: { type: "message.added", botId: "B1" } },
      { v: PROTOCOL_VERSION, epoch: "epoch-1", seq: 2, event: { type: "message.removed", botId: "B1" } },
    ]);
    expect(events.nextSeq()).toBe(3);
    expect(calls.pluginEvent).toHaveBeenCalledTimes(2);
    expect(calls.checkWorkspaceSoon).toHaveBeenCalledTimes(2);
    expect(calls.waitingSoon).toHaveBeenCalledTimes(2); // a message line changed: what waits on you may have changed
  });

  it("a bot in host.removed is heard no more, and the host is asked nothing about it; a later change of the set is seen", () => {
    const { host, emitted, removed, calls } = eventsHost();
    const events = new CoreEvents(host);
    removed.add("GONE");
    events.event(event({ type: "message.added", botId: "GONE" }));
    events.event(event({ type: "bot.updated", bot: { id: "GONE" } }));
    expect(emitted).toEqual([]);
    expect(calls.pluginEvent).not.toHaveBeenCalled();
    expect(calls.waitingSoon).not.toHaveBeenCalled();
    removed.delete("GONE");
    events.event(event({ type: "message.added", botId: "GONE" }));
    expect(emitted).toHaveLength(1);
  });

  it("the bot update of host.maintainerId always says it is the maintainer", () => {
    const { host, emitted } = eventsHost();
    new CoreEvents(host).event(event({ type: "bot.updated", bot: { id: "maintainer", name: "M" } }));
    expect(emitted).toMatchObject([{ event: { type: "bot.updated", bot: { id: "maintainer", maintainer: true } } }]);
  });

  it("a settled question closes its copies through the host, and a turn that starts delivers the agent report waiting for it", () => {
    const { host, calls, state, reportTurns } = eventsHost();
    const events = new CoreEvents(host);
    events.event(event({ type: "message.updated", botId: "B1", message: { id: "m1" } }));
    expect(calls.closeRelayedCopies).toHaveBeenCalledWith("B1", "m1");
    expect(calls.closeCopiesOf).not.toHaveBeenCalled(); // no copies, and the message is not ignored
    events.event(event({ type: "message.updated", botId: "B1", message: { id: "m2", ignoredAt: 5 } }));
    expect(calls.closeCopiesOf).toHaveBeenCalledWith("B1", "m2");

    state.reportStarts = new Set<string>();
    reportTurns.set("t1", { agentId: "a1", run: 3 });
    events.event(event({ type: "turn.started", botId: "B1", turnId: "t1" }));
    expect(calls.reportDelivered).toHaveBeenCalledWith("a1", 3);
    expect(reportTurns.has("t1")).toBe(false);
    expect(state.reportStarts.has("t1")).toBe(true);
  });

  it("receive refuses a message that is not one, and logs it through the host", () => {
    const { host, emitted, calls } = eventsHost();
    new CoreEvents(host).receive(42);
    expect(calls.log).toHaveBeenCalledWith(expect.stringContaining("refused:"));
    expect(emitted.length).toBeLessThanOrEqual(1); // an error response only when the message had an id
  });
});

describe("CoreSend on SendHost", () => {
  function sendHost(extra: { settings?: Record<string, unknown>; sendWith?: SendHost["sendWith"] } = {}) {
    const state = { activated: false };
    const bot = botDouble("B1", { react: vi.fn(() => "reacted"), appNotice: vi.fn(() => "notice-id") });
    const files = [{ path: "/p/a.txt", name: "a.txt", incoming: false }];
    const calls = {
      take: vi.fn(() => files),
      restore: vi.fn(),
      done: vi.fn(),
      sendWith: vi.fn(async () => ({ messageId: "m1", turnId: "t1" })),
      beforeSend: vi.fn(async (_info: unknown, text: string) => ({ send: text })),
      changeSetting: vi.fn(),
    };
    const stopped = { value: null as string | null };
    const host = hostOf<SendHost>({
      get activated() { return state.activated; },
      bot: () => bot,
      bots: new Map(),
      botInfo: () => ({ id: "B1" }),
      calledInAnswer: vi.fn(),
      calledInGroupAnswer: vi.fn(),
      calledInPick: vi.fn(),
      changeSetting: calls.changeSetting,
      conversations: { calledIn: () => [], notes: () => null, callIns: () => [] },
      ignoreQuestion: vi.fn(),
      maintainerId: "maintainer",
      makeBot: vi.fn(),
      makeSubBot: vi.fn(),
      options: { dataDir: "/nowhere/data" },
      pending: { take: calls.take, restore: calls.restore, done: calls.done },
      plugins: {
        beforeSend: async (info: unknown, text: string) => (stopped.value ? { stoppedBy: stopped.value } : calls.beforeSend(info, text)),
        registry: { plugin: () => undefined },
      },
      profiles: [],
      sendWith: extra.sendWith ?? calls.sendWith,
      settingsNow: () => extra.settings ?? {},
    });
    return { host, state, bot, files, calls, stopped };
  }

  it("applyNow waits for the boot receipt (host.activated is read at call time), then reaches the bot through host.bot", () => {
    const { host, state, bot } = sendHost();
    const send = new CoreSend(host);
    const react = { type: "chat.react", botId: "B1", messageId: "m1", emoji: "👍", present: true } as const;
    expect(() => send.applyNow(react)).toThrow(ContractError);
    state.activated = true;
    expect(send.applyNow(react)).toBe("reacted");
    expect((bot as unknown as { react: ReturnType<typeof vi.fn> }).react).toHaveBeenCalledWith("m1", "👍", true);
  });

  it("send hands the waiting files to host.sendWith (the host's, not its own), and gives them back when a plugin stopped the message", async () => {
    const stoppedResult = { messageId: "m1", turnId: null, stoppedBy: "p.x" };
    const { host, files, calls } = sendHost({ sendWith: vi.fn(async () => stoppedResult) });
    const result = await new CoreSend(host).send("B1", "hello", {});
    expect(result).toEqual(stoppedResult);
    expect(calls.take).toHaveBeenCalledWith("B1");
    expect(calls.restore).toHaveBeenCalledWith("B1", files);
    expect(calls.done).not.toHaveBeenCalled();
  });

  it("send marks the files done when the message went, and a failing host.sendWith gives them back and rethrows", async () => {
    const ok = sendHost();
    await new CoreSend(ok.host).send("B1", "hello", {});
    expect(ok.calls.sendWith).toHaveBeenCalledTimes(1);
    expect(ok.calls.done).toHaveBeenCalledWith(ok.files);
    expect(ok.calls.restore).not.toHaveBeenCalled();

    const failing = sendHost({ sendWith: vi.fn(async () => { throw new Error("boom"); }) });
    await expect(new CoreSend(failing.host).send("B1", "hello", {})).rejects.toThrow("boom");
    expect(failing.calls.restore).toHaveBeenCalledWith("B1", failing.files);
    expect(failing.calls.done).not.toHaveBeenCalled();
  });

  it("send brings a bot in Idle back to the list through host.changeSetting", async () => {
    const { host, calls } = sendHost({ settings: { idleBots: ["B1", "B2"] } });
    await new CoreSend(host).send("b1", "hello", {});
    expect(calls.changeSetting).toHaveBeenCalledWith({ key: "idleBots", value: ["B2"] });
  });

  it("sendWith refuses an empty message, and a plugin that stops one leaves a notice in the chat", async () => {
    const { host, bot, stopped } = sendHost();
    const send = new CoreSend(host);
    await expect(send.sendWith(bot, "  ", { files: [] })).rejects.toThrow("Nothing to send.");
    stopped.value = "p.x";
    const result = await send.sendWith(bot, "hi", { files: [] });
    expect(result).toEqual({ messageId: "notice-id", turnId: null, stoppedBy: "p.x" });
    expect((bot as unknown as { appNotice: ReturnType<typeof vi.fn> }).appNotice).toHaveBeenCalledWith('Plugin "p.x" stopped this message: hi');
  });
});

describe("CoreSubBots on SubBotsHost", () => {
  function subBotsHost(profiles: BotProfile[]) {
    const removed = new Set<string>();
    const calls = { closeSubBot: vi.fn(async () => ({})), log: vi.fn() };
    const host = hostOf<SubBotsHost>({
      agentBotName: (id: string) => id,
      agentFlags: () => ({}),
      agents: {},
      attach: vi.fn(),
      bots: new Map<string, Bot>(),
      checkBot: vi.fn(),
      closeSubBot: calls.closeSubBot,
      log: calls.log,
      maintainerId: "maintainer",
      moveOwners: vi.fn(),
      options: { dataDir: "/nowhere/data" },
      profiles,
      removeBot: vi.fn(),
      removed,
      seedEngineDefaults: vi.fn(),
      singleEngine: vi.fn(),
      writeInstructions: vi.fn(),
    });
    return { host, removed, calls };
  }
  const asker = (id: string, role: BotProfile["role"] = "manager") => {
    const appNotice = vi.fn(), queueNote = vi.fn();
    return { bot: botDouble(id, { appNotice, queueNote }, role), appNotice, queueNote };
  };

  it("subBotRequested refuses the main bot and the host's maintainer, and says why in the chat", async () => {
    const { host } = subBotsHost([]);
    const subBots = new CoreSubBots(host);
    const main = asker("M", "main");
    await subBots.subBotRequested(main.bot, { name: "Helper", subagent: "", note: "" });
    expect(main.appNotice).toHaveBeenCalledWith(expect.stringContaining("No sub bot was made: only a project's or a bot's own subagents"));
    expect(main.queueNote).toHaveBeenCalledTimes(1);
    const maintainer = asker("maintainer");
    await subBots.subBotRequested(maintainer.bot, { name: "Helper", subagent: "", note: "" });
    expect(maintainer.appNotice).toHaveBeenCalledTimes(1);
  });

  it("removeSubBotRequested closes the named sub bot of the asker through host.closeSubBot and logs it", async () => {
    const { host, calls } = subBotsHost([profile("P1"), profile("S1", { name: "Helper", parent: "P1" }), profile("S2", { name: "Helper", parent: "OTHER" })]);
    const project = asker("P1");
    await new CoreSubBots(host).removeSubBotRequested(project.bot, { name: " helper " });
    expect(calls.closeSubBot).toHaveBeenCalledWith("S1");
    expect(calls.log).toHaveBeenCalledWith("sub bot Helper removed by Bot P1");
    expect(project.appNotice).not.toHaveBeenCalled();
  });

  it("removeSubBotRequested refuses a name it does not have, one the host already removed, and a host that fails", async () => {
    const { host, removed, calls } = subBotsHost([profile("P1"), profile("S1", { name: "Helper", parent: "P1" })]);
    const subBots = new CoreSubBots(host);
    const project = asker("P1");
    await subBots.removeSubBotRequested(project.bot, { name: "nobody" });
    expect(project.appNotice).toHaveBeenLastCalledWith('No sub bot was removed: you have no sub bot named "nobody".');
    removed.add("S1");
    await subBots.removeSubBotRequested(project.bot, { name: "Helper" });
    expect(project.appNotice).toHaveBeenCalledTimes(2);
    expect(calls.closeSubBot).not.toHaveBeenCalled();
    removed.delete("S1");
    calls.closeSubBot.mockRejectedValueOnce(new Error("busy"));
    await subBots.removeSubBotRequested(project.bot, { name: "Helper" });
    expect(project.appNotice).toHaveBeenLastCalledWith("No sub bot was removed: busy");
  });
});
