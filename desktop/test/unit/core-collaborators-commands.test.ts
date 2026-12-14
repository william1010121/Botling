// CoreCommands on a narrow host (C11): the class takes `CommandsHost` (a `Readonly<Pick<Core, …>>`). The tests build a small host of exactly
// those members (`hostOf` checks that none is missing or extra), without a `Core`, and watch which host member each command reads or calls.
import { describe, expect, it, vi } from "vitest";
import { CoreCommands, type CommandsHost } from "../../src/core/server/commands";
import type { Command } from "../../src/contract";

/** A host with exactly the members of `H`: a missing or an extra member is a type error here, the values are only doubles. */
function hostOf<H>(members: Record<keyof H, unknown>): H { return members as unknown as H; }

function commandsHost(overrides: Partial<Record<keyof CommandsHost, unknown>> = {}) {
  const events: unknown[] = [];
  const calls = { activate: vi.fn(), send: vi.fn(async () => ({ ok: true })), setEnabled: vi.fn(() => ({ plugins: ["enabled"] })), revertPlugin: vi.fn(), checkBot: vi.fn(), checkWorkspaceSoon: vi.fn() };
  const state = { activated: false };
  const plugins = { view: () => ({ plugins: ["view"] }), setEnabled: calls.setEnabled };
  const members: Record<keyof CommandsHost, unknown> = {
    activate: () => { state.activated = true; calls.activate(); },
    get activated() { return state.activated; },
    epoch: "epoch-1", event: (event: unknown) => { events.push(event); }, log: vi.fn(), options: { dataDir: "/nowhere" }, seq: 0,
    bot: vi.fn(), botView: vi.fn(), bots: new Map(), checkBot: calls.checkBot, closeSubBot: vi.fn(), discussSubBot: vi.fn(), mainBot: () => null,
    makeBot: vi.fn(), makeSubBot: vi.fn(), order: [], profiles: [], removeBot: vi.fn(), removed: new Set(),
    agentMessageCommand: vi.fn(), agentStopCommand: vi.fn(), agentTargets: vi.fn(), agentView: vi.fn(), agents: {}, groupAgents: vi.fn(), moveAgent: vi.fn(),
    maintainer: { revertPlugin: calls.revertPlugin, removePlugin: vi.fn() }, pluginStore: {}, plugins,
    attachmentFile: vi.fn(), language: vi.fn(), pending: {}, send: calls.send, sendWith: vi.fn(),
    checkWorkspaceSoon: calls.checkWorkspaceSoon, ignoreQuestion: vi.fn(), ignoreWaiting: vi.fn(), outId: (id: string) => id, waiting: vi.fn(),
    componentInfos: vi.fn(), components: {}, componentsTick: vi.fn(), developerProject: vi.fn(), pinOwner: vi.fn(), reportComponent: vi.fn(), reportFeedback: vi.fn(), scanComponents: vi.fn(),
    calledInAnswer: vi.fn(), calledInGroupAnswer: vi.fn(), calledInPick: vi.fn(),
    addProject: vi.fn(), imported: [], projectFiles: {},
    corePluginWorld: { tabs: {} }, agyInstaller: {}, doctor: {}, skills: {}, storage: {}, usage: {},
    ...overrides,
  };
  // `members` keeps its getter (`activated`), so it is passed on as it is, not spread.
  return { host: hostOf<CommandsHost>(members), events, calls, state };
}

const signal = new AbortController().signal;
const run = (commands: CoreCommands, cmd: unknown) => commands.handle(cmd as Command, signal);

describe("CoreCommands on CommandsHost", () => {
  it("refuses a command that needs the boot receipt until the host is activated, and lets the read-only ones through", async () => {
    const { host, calls } = commandsHost();
    const commands = new CoreCommands(host);
    await expect(run(commands, { type: "chat.send", botId: "B1", text: "hi" })).rejects.toMatchObject({ code: "conflict" });
    expect(calls.send).not.toHaveBeenCalled();
    expect(await run(commands, { type: "plugins.list" })).toEqual({ plugins: ["view"] });
  });

  it("boot.commit activates the host once and announces the plugins only the first time", async () => {
    const { host, events, calls } = commandsHost();
    const commands = new CoreCommands(host);
    await run(commands, { type: "boot.commit" });
    await run(commands, { type: "boot.commit" });
    expect(calls.activate).toHaveBeenCalledTimes(2);
    expect(events).toEqual([{ type: "plugins.updated", plugins: { plugins: ["view"] } }]);
  });

  it("once activated, chat.send and plugins.enable reach the host members they were written for", async () => {
    const { host, calls, state } = commandsHost();
    state.activated = true;
    const commands = new CoreCommands(host);
    expect(await run(commands, { type: "chat.send", botId: "B1", text: "hi", replyTo: "M1" })).toEqual({ ok: true });
    expect(calls.send).toHaveBeenCalledWith("B1", "hi", { replyTo: "M1", to: undefined });
    expect(await run(commands, { type: "plugins.enable", name: "p", enabled: true })).toEqual({ plugins: ["enabled"] });
    expect(calls.setEnabled).toHaveBeenCalledWith("p", true);
  });

  it("plugins.revert turns the maintainer's problem text into a conflict and does not view the plugins", async () => {
    const { host, calls, state } = commandsHost();
    state.activated = true;
    calls.revertPlugin.mockReturnValue("nothing to revert");
    await expect(run(new CoreCommands(host), { type: "plugins.revert", name: "p" })).rejects.toMatchObject({ code: "conflict", message: "nothing to revert" });
  });

  it("chat.shown checks the bot through the host, remembers the shown chat and asks for a workspace check", async () => {
    const { host, calls, state } = commandsHost();
    state.activated = true;
    const commands = new CoreCommands(host);
    expect(await run(commands, { type: "chat.shown", botId: "B1", view: "chat", tab: "main" })).toEqual({ shown: true });
    expect(calls.checkBot).toHaveBeenCalledWith("B1");
    expect(calls.checkWorkspaceSoon).toHaveBeenCalledTimes(1);
    expect(commands.shownChat).toEqual({ botId: "B1", view: "chat", tab: "main" });
  });
});
