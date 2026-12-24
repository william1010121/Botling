// The ticket pane's live card (core/bot/running.ts, pane-cards.ts): a run's script that the user allows once and the app
// runs by itself, the card pinned under the run or on a ticket, and no model turn for any of it until the job is over.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileReply, ticketBoard } from "../../plugin-sdk/tickets/chat";
import type { Command } from "../../src/contract";
import { attachHtmlRender } from "../../src/core/app-tools/html-render";
import { htmlDataPath, readHtmlRender } from "../../src/core/app-tools/html-render-store";
import { BotCards } from "../../src/core/bot/cards";
import { BotRunning, SCRIPT_MS, SLOW_READ_MS, STALL_MS, type RunningHost } from "../../src/core/bot/running";
import { BotTickets } from "../../src/core/bot/tickets";
import { ComponentCommands, type CommandOutcome } from "../../src/core/components/commands";
import { tempDir } from "../helpers";
import { foreign } from "../helpers/typed-fakes";

afterEach(() => vi.unstubAllEnvs());

// Reads what the job wrote, rewrites the card's data and prints the progress.
const SCRIPT = `
const fs = require("node:fs");
const step = fs.readFileSync("job.txt", "utf8").trim();
if (step === "broken") { process.stderr.write("job.txt is broken"); process.exit(3); }
fs.writeFileSync("data.json", JSON.stringify({ step }));
console.log(step === "10" ? "DONE" : step + "/10");
`;
const COMMAND = "node .bot/card-scripts/metrics.cjs";

function world() {
  vi.stubEnv("BOTLING_PLAIN_SHELL", "1");
  const dir = tempDir("live-card");
  const store = join(dir, "chat");
  mkdirSync(join(dir, ".bot", "card-scripts"), { recursive: true });
  mkdirSync(store);
  writeFileSync(join(dir, ".bot", "card-scripts", "metrics.cjs"), SCRIPT);
  writeFileSync(join(dir, "job.txt"), "1");
  writeFileSync(join(dir, "data.json"), "{}");
  const clock = { at: 1_000_000 };
  const settings = { ticketMode: true, markTicketUsed: () => {} };
  const woken: string[] = [];
  const commands = new ComponentCommands(join(dir, "approved.json"));
  const self = { options: {}, context: { commands }, host: { readOnly: false }, commandFolder: dir };
  const cards = {
    commandApproval: (command: string) => ({ folder: dir, approved: commands.isApproved(command, dir) }),
    approveCommand: (command: string) => { commands.approve(command, dir); },
    runScript: vi.fn((command: string): Promise<CommandOutcome | null> => BotCards.prototype.runScript.call(foreign(self), command)),
  };
  const host = foreign<RunningHost>({
    settings, turn: null, readOnly: false, id: "bot-a", profile: { storeDir: dir, folder: dir, problem: null }, store: { directory: store },
    log: () => {}, updated: () => {}, problem: null, shuttingDown: false, cards, members: [], records: [],
    deliverTo: (_head: unknown, text: string) => { woken.push(text); return { done: new Promise(() => {}) }; },
    subagentRowBook: { subagentRows: () => [] }, routines: { reachableHead: () => ({}) },
  });
  const running = () => new BotRunning(host, () => clock.at);
  const chart = (request = "card-1") => attachHtmlRender(store, "reply-1", [], { requestId: request, title: "Train",
    html: "<p>chart</p>", data: [{ file: join(dir, "data.json") }] }).id;
  const data = () => JSON.parse(readFileSync(join(dir, "data.json"), "utf8"));
  const job = (step: string) => writeFileSync(join(dir, "job.txt"), step);
  return { dir, store, clock, settings, woken, commands, cards, host, running, chart, data, job };
}

/** The slow read is due again. */
async function later(app: ReturnType<typeof world>, running: BotRunning, ms = SLOW_READ_MS) {
  app.clock.at += ms;
  await running.tick();
}

describe("a run's script", () => {
  it("is only a script under .bot/card-scripts/, instead of a source", () => {
    const app = world(), running = app.running();
    const register = (more: object) => () => running.run({ name: "train", matter: "A", ...more }, "claude");
    expect(register({ script: "node job.cjs" })).toThrow("card-scripts");
    expect(register({ script: `${COMMAND}; rm x` })).toThrow("card-scripts");
    expect(register({ script: COMMAND, source: "train.log" })).toThrow("not both");
    expect(register({ card: "f".repeat(64) })).toThrow("no such chart");
    expect(running.view()).toEqual([]);
  });

  it("waits for the user's allow, then runs by itself while the pane watches, with no model turn until it is over", async () => {
    const app = world(), tickets = new BotTickets(foreign(app.host));
    Object.assign(tickets, { running: app.running() });
    const running = tickets.running;
    const made = running.run({ name: "train", matter: "A", script: COMMAND }, "claude") as { id: string; output: string; note: string };
    expect(made.note).toContain("not allowed");
    // There already, for html_render to name as data.
    expect(readFileSync(made.output, "utf8")).toBe("null");
    const card = app.chart();
    running.run({ id: made.id, card }, "claude");
    await running.tick();
    expect(running.view()[0]!.rows[0]).toMatchObject({ state: "approve", host: COMMAND });
    expect(app.data()).toEqual({});

    const pane = (command: Partial<Extract<Command, { type: "tickets.pane" }>>) =>
      tickets.pane({ type: "tickets.pane", botId: "bot-a", do: "watch", ...command });
    const asked = await pane({ do: "ask", host: COMMAND });
    expect(asked.needsApproval).toMatchObject({ command: COMMAND, folder: app.dir });
    await expect(pane({ do: "allow", host: COMMAND, command: COMMAND, folder: app.dir })).resolves.toMatchObject({ accepted: true });
    await vi.waitFor(() => expect(running.view()[0]!.rows[0]).toMatchObject({ state: "running", current: 1, total: 10 }));
    expect(app.data()).toEqual({ step: "1" });
    expect(readFileSync(made.output, "utf8")).toBe(JSON.stringify("1/10"));
    const first = (await pane({})).cards!;
    expect(first).toEqual([{ key: made.id, messageId: "reply-1", renderId: card, rev: expect.any(String) }]);
    // What the card reads is the chat's own attachment.
    expect(readHtmlRender(app.store, "reply-1", card)).not.toBeNull();
    expect(htmlDataPath(app.store, "reply-1", card, "data.json")).toBe(join(app.dir, "data.json"));

    // Not again before 30 s; then again, and the card's data is another revision.
    app.job("2");
    const runs = app.cards.runScript.mock.calls.length;
    app.clock.at += SCRIPT_MS - 1;
    await pane({});
    expect(app.cards.runScript.mock.calls.length).toBe(runs);
    app.clock.at += 1;
    await pane({});
    await vi.waitFor(() => expect(running.view()[0]!.rows[0]).toMatchObject({ current: 2 }));
    expect((await pane({})).cards![0]!.rev).not.toBe(first[0]!.rev);
    expect(app.woken).toEqual([]);

    // With no pane, the slow read; the job's end wakes the bot once.
    app.job("10");
    await later(app, running, SLOW_READ_MS - 1);
    expect(app.data()).toEqual({ step: "2" });
    await later(app, running, 1);
    await later(app, running);
    expect(app.data()).toEqual({ step: "10" });
    expect(app.woken).toHaveLength(1);
  });

  it("shows why it failed, and a script that stays broken stalls and wakes the bot", async () => {
    const app = world(), running = app.running();
    app.commands.approve(COMMAND, app.dir);
    app.job("broken");
    running.run({ name: "train", matter: "A", script: COMMAND }, "claude");
    await running.tick();
    expect(running.view()[0]!.rows[0]).toMatchObject({ state: "unreadable", note: expect.stringContaining("exit code 3") });
    expect(running.view()[0]!.rows[0]!.note).toContain("job.txt is broken");
    expect(app.woken).toEqual([]);
    await later(app, running, STALL_MS + 1);
    await later(app, running);
    expect(app.woken).toHaveLength(1);
    expect(app.woken[0]).toContain("stalled");
  });

  it("is never run over itself, and not at all with ticket mode off", async () => {
    const app = world(), running = app.running();
    let finish = (_outcome: CommandOutcome) => {};
    app.cards.runScript.mockImplementation(() => new Promise<CommandOutcome>(resolve => { finish = resolve; }));
    running.run({ name: "train", matter: "A", script: COMMAND, card: app.chart() }, "claude");
    running.watch();
    app.clock.at += SCRIPT_MS;
    running.watch();
    void running.tick();
    expect(app.cards.runScript).toHaveBeenCalledOnce();
    app.settings.ticketMode = false;
    finish({ data: "1", ranAt: 1 });
    app.clock.at += SLOW_READ_MS;
    running.watch();
    await running.tick();
    expect(running.cards()).toEqual([]);
    expect(app.cards.runScript).toHaveBeenCalledOnce();
  });

  it("keeps its card over a restart", () => {
    const app = world();
    const card = app.chart();
    const { id } = app.running().run({ name: "train", matter: "A", card }, "claude") as { id: string };
    expect(app.running().cards()).toEqual([expect.objectContaining({ key: id, renderId: card })]);
    const again = app.running();
    again.run({ id, card: "" }, "claude");
    expect(again.cards()).toEqual([]);
  });
});

describe("a card on a ticket", () => {
  it("stays on its ticket over a restart and a renumbering, and comes off", async () => {
    const app = world();
    await fileReply(app.dir, { bot: "bot-a", reply: "r1", words: "w", tag: { id: "new", title: "Evolution" } });
    const card = app.chart();
    const tool = (tickets: BotTickets, args: Record<string, unknown>) => tickets.tool(args, "coordinator", "claude");
    const shown = async (tickets: BotTickets) => (await tickets.pane({ type: "tickets.pane", botId: "bot-a", do: "watch" })).cards?.map(each => [each.key, each.renderId]);
    const tickets = new BotTickets(foreign(app.host));
    await expect(tool(tickets, { action: "pin", id: "T-09", card })).rejects.toThrow("no ticket");
    await expect(tool(tickets, { action: "pin", id: "T-01", card })).resolves.toEqual({ pinned: "T-01" });
    expect(await shown(new BotTickets(foreign(app.host)))).toEqual([["T-01", card]]);
    await tool(tickets, { action: "change", ops: [{ op: "renumber", map: { "T-01": "T-07" } }] });
    expect(ticketBoard(app.dir)[0]!.id).toBe("T-07");
    expect(await shown(tickets)).toEqual([["T-07", card]]);
    await expect(tool(tickets, { action: "pin", id: "T-07", card: "" })).resolves.toEqual({ unpinned: "T-07" });
    expect(await shown(tickets)).toBeUndefined();
  });
});
