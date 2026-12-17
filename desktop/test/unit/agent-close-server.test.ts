// Closing a child chat (a /discuss room, a plugin's chat; `subbot.close`): the workers moved into it go back to their host (or
// are listed as stopped when that is gone), for workers hosted by a Codex, an Antigravity and a Claude bot.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Core } from "../../src/core/server";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { fixture, notices, OTHER, PROJECT, stubTurns, W1, W2 } from "../agent-owner-fake";

const opened: Core[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const core of opened.splice(0)) await core.shutdown(); });

const childOf = (core: Core, parent: string, name: string) => core.makeSubBot(core.profiles.find((profile) => profile.id === parent)!, name, `${name} job`);

describe.each(["codex", "agy", "claude"] as const)("a worker hosted by a %s bot, moved into a child chat", (engine) => {
  const open = () => { stubTurns(); const f = fixture(engine); opened.push(f.core); return f; };

  it("closing the chat gives its workers back to their host and the project bot's chat says so", async () => {
    const f = open();
    const subId = childOf(f.core, PROJECT, "Client");
    await f.core.moveAgent(PROJECT, W1, { kind: "bot", botId: subId });
    await f.core.moveAgent(PROJECT, W2, { kind: "bot", botId: subId });
    await expect(f.core.closeSubBot(PROJECT)).rejects.toThrow(/Only a child chat/);
    const closed = await f.core.closeSubBot(subId);
    expect(closed).toEqual({ closed: true, parentBotId: PROJECT, returned: 2, stopped: 0 });
    expect(f.bots.has(subId)).toBe(false);
    expect(f.host.owners.get(W1) ?? null).toBeNull();
    expect(f.host.owners.get(W2) ?? null).toBeNull();
    expect(f.registry.byNative(PROJECT, engine, W1)!.owner.botId).toBe(PROJECT);
    expect(notices(f.bots, PROJECT, /^Closed the chat "Client"\. Back with their host: "Research the API" \(botling\), "Write the client" \(botling\)\.$/)).toHaveLength(1);
    // The main bot is not told of a removal.
    expect(notices(f.bots, MAIN_BOT_ID, /Removed the bot "Client"/)).toHaveLength(0);
  });
});

describe("closing a child chat whose agents' host is gone", () => {
  it("lists them as stopped, saying why", async () => {
    stubTurns();
    const f = fixture("codex"); opened.push(f.core);
    const moved = await f.core.moveAgent(PROJECT, W1, { kind: "bot", botId: OTHER });
    // A chat of Helper owns it now; then the bot that runs it (botling) goes away.
    const subId = childOf(f.core, OTHER, "Owner");
    await f.core.moveAgent(OTHER, W1, { kind: "bot", botId: subId });
    expect(f.registry.get(moved.agentId)!.owner.botId).toBe(subId);
    f.registry.botRemoved(PROJECT, (id) => id !== PROJECT);
    const closed = await f.core.closeSubBot(subId);
    expect(closed).toMatchObject({ returned: 0, stopped: 1 });
    expect(notices(f.bots, OTHER, /Stopped: "Research the API" \(the bot that ran it is gone\)/)).toHaveLength(1);
  });
});
