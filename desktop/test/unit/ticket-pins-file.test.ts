// The cards pinned on tickets have a file of their own (<storeDir>/ticket-pins.json, core/bot/tickets.ts): pins.json is the
// export of the bot's pinned components (server/exports), written over at every start. 4.0.0 kept the ticket pins there.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ticketBoard } from "../../plugin-sdk/tickets/chat";
import { attachHtmlRender } from "../../src/core/app-tools/html-render";
import { Bot } from "../../src/core/bot";
import { ticketsOf } from "../../src/core/bot/tickets";
import type { ProcessLedger } from "../../src/core/process/ledger";
import { botPrompts } from "../../src/core/prompts";
import { mainProfile } from "../../src/core/store/workspace";
import { DbBotStores } from "../../src/server/botstore";
import { BotExports } from "../../src/server/exports";
import { openServerStore } from "../../src/server/store";
import { tempDir } from "../helpers";
import { fake } from "../helpers/typed-fakes";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const ROW = [{ id: "old component pin" }];

/** A bot folder, and the bot opened on it as at an app start. */
function world() {
  const folder = tempDir("ticket-pins"), profile = mainProfile(folder), dir = profile.storeDir;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bot.json"), JSON.stringify({ engine: "claude", ticketMode: true, heads: { engines: ["claude"], answerWith: "claude" } }));
  const logs: string[] = [];
  const open = () => {
    const bot = new Bot({ profile, deferStartup: true, ledger: fake<ProcessLedger>({ record() {}, forget() {} }),
      headConfig(_p, config) { return { ...config, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
      prompts: (engine, heads) => botPrompts({ profile, engine, heads }),
      emit() {}, log: line => { logs.push(line); }, idleMs: 600_000, approvalTimeoutMs: 1_000, interruptGraceMs: 10 });
    cleanup.push(() => bot.shutdown({ tidy: false }));
    return bot;
  };
  const tool = (bot: Bot, args: Record<string, unknown>) => ticketsOf(bot).tool(args, "coordinator", "claude");
  const shown = async (bot: Bot) => (await ticketsOf(bot).pane({ type: "tickets.pane", botId: bot.id, do: "watch" })).cards?.map(card => [card.key, card.renderId]) ?? [];
  const chart = (requestId = "card") => attachHtmlRender(dir, "reply-1", [], { requestId, title: "T", html: "<p>x</p>" }).id;
  const pinned = (key: string, renderId: string) => ({ key, renderId, messageId: "reply-1", files: [] });
  const file = (name: string) => join(dir, name), text = (name: string) => readFileSync(file(name), "utf8");
  return { folder: profile.folder, dir, logs, open, tool, shown, chart, pinned, file, text };
}
type World = ReturnType<typeof world>;

/** A ticket T-01, and the pins 4.0.0 left on it in pins.json. */
async function leftBy400(app: World) {
  const bot = app.open(), card = app.chart();
  await app.tool(bot, { action: "change", ops: [{ op: "create", title: "One" }] });
  await bot.shutdown({ tidy: false });
  const old = JSON.stringify({ pins: [app.pinned(ticketBoard(app.folder)[0]!.key, card)] });
  writeFileSync(app.file("pins.json"), old);
  return { card, old };
}

/** What botlingd does soon after the bots are up: every export compared with server.db, where the bot has an old pins row. */
async function exportsAtStart(app: World) {
  const server = await openServerStore(tempDir("ticket-pins-db"));
  cleanup.push(() => server.close());
  const stores = new DbBotStores(server);
  cleanup.push(() => stores.close());
  stores.open("bot-1", app.dir).saveList("pins.json", ROW);
  await stores.durable();
  const exports = new BotExports({ openReader: () => server.openReader(), settled: botId => stores.settled(botId) });
  cleanup.push(() => exports.close());
  await exports.start([{ botId: "bot-1", directory: app.dir }]);
}

it("a pinned card is still on its ticket after the exports wrote pins.json and the app started again", async () => {
  const app = world(), bot = app.open(), card = app.chart();
  await app.tool(bot, { action: "change", ops: [{ op: "create", title: "One" }] });
  await app.tool(bot, { action: "pin", id: "T-01", card });
  await exportsAtStart(app);
  expect(await app.shown(app.open())).toEqual([["T-01", card]]);
  expect(app.text("pins.json")).toBe(JSON.stringify(ROW));
});

it("the pins 4.0.0 left in pins.json are taken over as the bot is built, before the exports write there", async () => {
  const app = world(), { card, old } = await leftBy400(app);
  const bot = app.open();
  expect(JSON.parse(app.text("ticket-pins.json"))).toEqual(JSON.parse(old));
  expect(app.text("pins.json")).toBe(old);
  await exportsAtStart(app);
  expect(await app.shown(bot)).toEqual([["T-01", card]]);
  expect(await app.shown(app.open())).toEqual([["T-01", card]]);
});

it("they are taken over once: a card taken off stays off", async () => {
  const app = world(), { old } = await leftBy400(app);
  await app.tool(app.open(), { action: "pin", id: "T-01", card: "" });
  expect(await app.shown(app.open())).toEqual([]);
  expect(app.text("pins.json")).toBe(old);
});

it.each([["an array", ' [ {"id": "component pin"} ]\n'], ["text that is no JSON", "{nope"], ["another object", '{"pins":[{"id":"x"}]}']])(
  "%s in pins.json is left byte for byte, with no renamed copy and no log line", async (_what, text) => {
    const app = world();
    writeFileSync(app.file("pins.json"), text);
    const bot = app.open(), card = app.chart();
    await app.tool(bot, { action: "change", ops: [{ op: "create", title: "One" }] });
    expect(await app.shown(bot)).toEqual([]);
    expect(existsSync(app.file("ticket-pins.json"))).toBe(false);
    await app.tool(bot, { action: "pin", id: "T-01", card });
    expect(await app.shown(bot)).toEqual([["T-01", card]]);
    expect(app.text("pins.json")).toBe(text);
    expect(readdirSync(app.dir).filter(name => name.includes("corrupt"))).toEqual([]);
    expect(app.logs.filter(line => line.includes("pins"))).toEqual([]);
  });

it("a read-only bot leaves an array in pins.json where it is and writes nothing", async () => {
  const app = world(), text = JSON.stringify(ROW);
  writeFileSync(app.file("pins.json"), text);
  writeFileSync(app.file("chat.json"), "{nope");
  const bot = app.open();
  expect(bot.readOnly).toBe(true);
  expect(await app.shown(bot)).toEqual([]);
  expect(readdirSync(app.dir).filter(name => name.includes("pins"))).toEqual(["pins.json"]);
  expect(app.text("pins.json")).toBe(text);
});

it("a read-only bot shows the old pins and writes nothing", async () => {
  const app = world(), { card, old } = await leftBy400(app);
  // A chat that cannot be read makes the bot read-only.
  writeFileSync(app.file("chat.json"), "{nope");
  const pins = () => readdirSync(app.dir).filter(name => name.includes("pins"));
  const bot = app.open();
  expect(bot.readOnly).toBe(true);
  expect(await app.shown(bot)).toEqual([["T-01", card]]);
  await app.tool(bot, { action: "pin", id: "T-01", card: "" });
  expect(pins()).toEqual(["pins.json"]);
  expect(app.text("pins.json")).toBe(old);
  // Nor does it move a damaged file of its own aside.
  writeFileSync(app.file("ticket-pins.json"), "{nope");
  expect(await app.shown(bot)).toEqual([]);
  expect(pins().sort()).toEqual(["pins.json", "ticket-pins.json"]);
  expect(app.text("ticket-pins.json")).toBe("{nope");
});
