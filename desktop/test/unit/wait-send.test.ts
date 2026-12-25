// The ask button's message on its way (`chat.send` with keepFiles and noCallIns): the input box's files stay, no "@name"
// it quotes calls a bot in, and the pane's read stays a read.
import { expect, it, vi } from "vitest";
import { Command } from "../../src/contract";
import { CoreCommands } from "../../src/core/server/commands";
import { CoreSend } from "../../src/core/server/send";
import { commandScope } from "../../src/protocol";
import { harness } from "./server-intents-harness";

it("the core keeps the waiting files and passes on that no one is called in", async () => {
  const send = vi.fn(async () => ({ messageId: "m", turnId: "t" }));
  const commands = new CoreCommands({ activated: true, send } as never);
  await commands.handle(Command.parse({ type: "chat.send", botId: "B1", text: "x", keepFiles: true, noCallIns: true }), new AbortController().signal);
  expect(send).toHaveBeenCalledWith("B1", "x", expect.objectContaining({ keepPending: true, noCallIns: true }));
});

it("the server's turn keeps the waiting files and calls no one in", async () => {
  const h = await harness();
  try {
    await h.send({ type: "chat.send", botId: "B1", text: "x", keepFiles: true, noCallIns: true });
    await h.settle();
    expect(h.engine.starts[0]!.send).toMatchObject({ text: "x", fromPhone: true, noCallIns: true });
  } finally { h.close(); }
});

it("calls no bot in for a quoted @name, and does for one you typed", async () => {
  const calledIn = vi.fn(() => []);
  const core = new CoreSend({ plugins: { beforeSend: async (_: unknown, send: string) => ({ send }) }, botInfo: () => ({}),
    conversations: { calledIn, notes: () => null }, options: {}, settingsFile: () => undefined } as never);
  Object.assign(core, { madeRules: { refresh: async () => {} } });
  const bot = { id: "B1", send: () => ({ messageId: "m", turnId: "t" }), lines: () => [] } as never;
  await core.sendWith(bot, "> @Reviewer look", { files: [], noCallIns: true });
  expect(calledIn).not.toHaveBeenCalled();
  await core.sendWith(bot, "@Reviewer look", { files: [] });
  expect(calledIn).toHaveBeenCalledTimes(1);
});

it("reading the rows is a read", () => {
  expect(commandScope(Command.parse({ type: "waits.view", botId: "B1" }))).toBe("read");
  expect(commandScope(Command.parse({ type: "waits.view", botId: "B1", peek: true }))).toBe("read");
});
