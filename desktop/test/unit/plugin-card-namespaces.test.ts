import { join } from "node:path";
import { expect, it } from "vitest";
import { BotCards, type CardsHost } from "../../src/core/bot/cards";
import type { BotContext } from "../../src/core/bot/context";
import { ComponentCommands, type Runner } from "../../src/core/components/commands";
import { ComponentLibrary } from "../../src/core/components/library";
import type { ChatRecord } from "../../src/core/store/records";
import { tempDir } from "../helpers";
import { foreign } from "../helpers/typed-fakes";

const board = "botling.board";
const first = "example.first";
const second = "example.second";
const user: ChatRecord = { id: "u", role: "user", text: "hello", date: 90 };

function fixture(runner?: Runner) {
  const folder = tempDir("plugin-card-namespaces");
  const commands = new ComponentCommands(join(folder, "approved-commands.json"), runner);
  const host = foreign<CardsHost>({ readOnly: false, records: [user] });
  const ctx = foreign<BotContext>({
    options: { components: { commands, library: new ComponentLibrary(() => []), images: { urls: () => ({}) } } },
    owner: { profile: { folder } }, store: { directory: folder },
  });
  return { cards: new BotCards(host, ctx), commands, folder };
}

it("replacing or clearing one plugin's card notes preserves the other plugin's notes", () => {
  const { cards } = fixture();
  cards.setCardNotes([{ date: 1, line: "on the board" }], board);
  cards.setCardNotes([{ date: 2, line: "from plugin" }], first);
  expect(cards.componentNotes(user).join("\n")).toContain("on the board");
  expect(cards.componentNotes(user).join("\n")).toContain("from plugin");
  cards.setCardNotes([], first);
  expect(cards.componentNotes(user).join("\n")).toContain("on the board");
  expect(cards.componentNotes(user).join("\n")).not.toContain("from plugin");
});

it("plugins can run the same pin key independently, and cannot read another plugin's pin run by naming its key", async () => {
  let runs = 0;
  const { cards, commands, folder } = fixture(async () => ({ data: String(++runs), ranAt: runs }));
  const request = { card: "pin/x", command: "echo test", name: "example" };
  const state = (plugin: string, card = request.card) => cards.cardStates([{ ...request, card }], plugin)?.[0];
  expect(cards.cardRun(request.card, request.command, true, first)).toBe(false);
  commands.approve(request.command, folder);
  expect(cards.cardRun(request.card, request.command, true, board)).toBe(true);
  expect(cards.cardRun(request.card, request.command, true, first)).toBe(true);
  expect(state(second)).toMatchObject({ status: "idle", run: null, lastRan: null });
  expect(cards.cardRun(request.card, request.command, true, second)).toBe(true);
  await Promise.resolve(); // Each fake runner resolves immediately and publishes its result before this continuation.
  expect(state(board)).toMatchObject({ status: "done", data: "1", run: { data: "1" }, lastRan: 1 });
  expect(state(first)).toMatchObject({ status: "done", data: "2", run: { data: "2" }, lastRan: 2 });
  expect(state(second)).toMatchObject({ status: "done", data: "3", run: { data: "3" }, lastRan: 3 });
  expect(state(second, `pin/${first}/x`)).toMatchObject({ status: "idle", run: null, lastRan: null });
});
