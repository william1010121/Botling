// Ticket mode (chat): filing replies under tickets, reorganising tickets in one call, undoing that as a whole, the
// research tickets' old files, and the whole way from a sent message to the ticket files through the built core.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileReply, reorganise, ticketBoard, undoReorganise } from "../../plugin-sdk/tickets/chat";
import { createTicket, listTickets } from "../../plugin-sdk/tickets/store";
import { Command } from "../../src/contract";
import type { Bot } from "../../src/core/bot";
import { ticketsOf } from "../../src/core/bot/tickets";
import { parseReply } from "../../src/core/reply";
import { Layout } from "../../src/core/store/workspace";
import { CoreHarness, MAIN } from "../core-harness";
import { tempDir, until } from "../helpers";
import { foreign } from "../helpers/typed-fakes";

const BOT = "bot-a";
const file = (folder: string, reply: string, title: string, more: Partial<Parameters<typeof fileReply>[1]> = {}) =>
  fileReply(folder, { bot: BOT, reply, words: title, tag: { id: "new", title }, ...more });
const board = (folder: string) => ticketBoard(folder).map(({ id, title, state, conclusion, parent, aliases }) => ({ id, title, state, conclusion, parent, aliases }));
const repliesOf = (folder: string, id: string) => ticketBoard(folder).find(row => row.id === id)?.messages.map(row => row.reply);
const read = (folder: string, path: string) => readFileSync(join(folder, ".bot", "tickets", path), "utf8");

/** Three tickets: T-01, T-02 under it, T-03. */
async function three() {
  const folder = tempDir("ticket-mode");
  await file(folder, "r1", "Dark mode", { tag: { id: "new", title: "Dark mode", state: "done", conclusion: "Follow the system." } });
  await file(folder, "r2", "Colours", { tag: { id: "new", title: "Colours", parent: "T-01", state: "waiting" } });
  await file(folder, "r3", "Fonts");
  return folder;
}

describe("filing a reply", () => {
  it("makes a ticket the tab reads too, then keeps later replies on it", async () => {
    const folder = tempDir("ticket-mode");
    expect(await file(folder, "r1", "Dark mode")).toBe("T-01");
    expect(await fileReply(folder, { bot: BOT, reply: "r2", words: "more", tag: { id: "T-01", state: "done", conclusion: "Yes." } })).toBe("T-01");
    expect(repliesOf(folder, "T-01")).toEqual(["r1", "r2"]);
    const [ticket] = listTickets(folder);
    expect(ticket).toMatchObject({ id: "T-01", answer: { text: "Yes." }, delivery: "sent" });
    expect(ticket!.solvedAt).not.toBeNull();
  });

  it("files the same reply once, and on one ticket only", async () => {
    const folder = tempDir("ticket-mode");
    await file(folder, "r1", "Dark mode");
    await file(folder, "r1", "Dark mode");
    expect(listTickets(folder)).toHaveLength(1);
    await file(folder, "r2", "Fonts");
    await fileReply(folder, { bot: BOT, reply: "r1", words: "moved", tag: { id: "T-02" } });
    expect(repliesOf(folder, "T-01")).toEqual([]);
    expect(repliesOf(folder, "T-02")).toEqual(["r2", "r1"]);
  });

  it("without a line: the worker's ticket first, then where the composer said, else nowhere", async () => {
    const folder = tempDir("ticket-mode");
    await file(folder, "r1", "Dark mode", { started: ["task-1"] });
    await file(folder, "r2", "Fonts");
    expect(await fileReply(folder, { bot: BOT, reply: "r3", words: "done", reports: ["task-1"], target: "T-02" })).toBe("T-01");
    expect(await fileReply(folder, { bot: BOT, reply: "r4", words: "and", target: "T-02" })).toBe("T-02");
    expect(await fileReply(folder, { bot: BOT, reply: "r5", words: "A new matter", target: "new" })).toBe("T-03");
    expect(await fileReply(folder, { bot: BOT, reply: "r6", words: "hi" })).toBeNull();
    expect(ticketBoard(folder).map(row => row.title)).toEqual(["Dark mode", "Fonts", "A new matter"]);
  });
});

describe("the research tickets' files", () => {
  it("shows a tab ticket in chat without rewriting it, and a reply filed on it leaves its questions alone", async () => {
    const folder = tempDir("ticket-mode");
    await createTicket(folder, { requestId: randomUUID(), text: "Which queue?", type: "想測的想法", parentId: null });
    const before = read(folder, "T-01/ticket.json");
    expect(board(folder)).toMatchObject([{ id: "T-01", state: "open", conclusion: null }]);
    expect(read(folder, "T-01/ticket.json")).toBe(before);
    expect(existsSync(join(folder, ".bot", "tickets", "T-01", "chat.json"))).toBe(false);
    expect(await fileReply(folder, { bot: BOT, reply: "r1", words: "x", tag: { id: "T-01", state: "done", conclusion: "A queue." } })).toBe("T-01");
    const [ticket] = listTickets(folder);
    expect(ticket).toMatchObject({ text: "Which queue?", answer: null, solvedAt: null });
  });

  it("reads the one-file store of before and files the next ticket after it", async () => {
    const source = tempDir("ticket-mode");
    await createTicket(source, { requestId: randomUUID(), text: "Old one", type: "想測的想法", parentId: null });
    const ticket = JSON.parse(read(source, "T-01/ticket.json")).ticket as Record<string, unknown>;
    const folder = tempDir("ticket-mode");
    mkdirSync(join(folder, ".bot"));
    // The one-file format kept the same fields a ticket had before one ticket was one report.
    const { questions: _q, sections: _s, answer: _a, solvedAt: _x, origin: _o, ...old } = ticket;
    writeFileSync(join(folder, ".bot", "tickets.json"), JSON.stringify({ version: 1, tickets: [{ ...old, state: "規劃中", reviews: [] }] }));
    const titles = () => ticketBoard(folder).map(row => row.id);
    expect(titles()).toEqual(["T-01"]);
    expect(await file(folder, "r1", "New one")).toBe("T-02");
    expect(titles()).toEqual(["T-01", "T-02"]);
  });
});

describe("reorganising", () => {
  it("absorbs several tickets into one new one that keeps their replies, conclusions and numbers; one undo restores all", async () => {
    const folder = await three();
    const stored = () => ["T-01/ticket.json", "T-01/chat.json", "T-02/ticket.json", "T-02/chat.json", "T-03/ticket.json"].map(path => read(folder, path));
    const before = board(folder), files = stored();
    await reorganise(folder, [{ op: "merge", from: ["T-01", "T-02", "T-03"], into: "new", title: "Looks", conclusion: "One theme." }]);
    expect(board(folder)).toEqual([{ id: "T-04", title: "Looks", state: "open", conclusion: "One theme.", parent: null, aliases: ["T-01", "T-02", "T-03"] }]);
    const [card] = ticketBoard(folder);
    expect(card!.messages.map(row => row.reply)).toEqual(["r1", "r2", "r3"]);
    expect(card!.parts.map(part => [part.id, part.conclusion, part.replies])).toEqual([["T-01", "Follow the system.", ["r1"]], ["T-02", null, ["r2"]], ["T-03", null, ["r3"]]]);
    expect(existsSync(join(folder, ".bot", "tickets", "T-04", "merged", "T-01", "ticket.json"))).toBe(true);
    // An old number still leads to it.
    expect(await fileReply(folder, { bot: BOT, reply: "r4", words: "x", tag: { id: "T-02" } })).toBe("T-04");

    await undoReorganise(folder);
    expect(board(folder).slice(0, 3).map(row => row.id)).toEqual(["T-01", "T-02", "T-03"]);
    expect(board(folder)).toEqual(before);
    expect(stored()).toEqual(files);
    // The reply filed since is not lost: it is on the last ticket brought back.
    expect(repliesOf(folder, "T-03")).toEqual(["r3", "r4"]);
    expect(ticketBoard(folder).flatMap(row => row.messages.map(message => message.reply)).sort()).toEqual(["r1", "r2", "r3", "r4"]);
  });

  it("renames, renumbers (a swap too), reparents, moves and removes in one call, and undoes it as a whole", async () => {
    const folder = await three();
    const before = board(folder);
    await reorganise(folder, [
      { op: "create", ref: "n", title: "Spacing", parent: "T-03" },
      { op: "set", id: "T-03", title: "Type", state: "done", conclusion: "Inter.", open: ["Which weights?"] },
      { op: "move", messages: ["r2", "r9"], to: "n" },
      { op: "remove", id: "T-02" },
      { op: "renumber", map: { "T-01": "T-03", "T-03": "T-01" } },
    ], reply => reply === "r9" ? { bot: BOT, at: new Date().toISOString() } : null);
    expect(board(folder)).toEqual([
      { id: "T-01", title: "Type", state: "done", conclusion: "Inter.", parent: null, aliases: [] },
      { id: "T-03", title: "Dark mode", state: "done", conclusion: "Follow the system.", parent: null, aliases: [] },
      { id: "T-04", title: "Spacing", state: "open", conclusion: null, parent: "T-01", aliases: [] },
    ]);
    expect(repliesOf(folder, "T-04")).toEqual(["r2", "r9"]);
    expect(repliesOf(folder, "T-01")).toEqual(["r3"]);
    await undoReorganise(folder);
    expect(board(folder)).toEqual(before);
    expect(repliesOf(folder, "T-02")).toEqual(["r2"]);
    // A removed or set-aside number is not handed out again.
    expect(await file(folder, "r10", "Later")).toBe("T-05");
  });

  it("changes nothing when one op cannot be done", async () => {
    const folder = await three();
    const before = board(folder);
    await expect(reorganise(folder, [{ op: "set", id: "T-01", title: "X" }, { op: "set", id: "T-01", parent: "T-02" }])).rejects.toThrow("circle");
    await expect(reorganise(folder, [{ op: "set", id: "T-09", title: "X" }])).rejects.toThrow("no ticket");
    expect(board(folder)).toEqual(before);
    await expect(undoReorganise(folder)).rejects.toThrow("no reorganisation");
  });
});

describe("the app_tickets tool", () => {
  it("lists, changes with replies on no ticket yet, undoes and exports the chat, for the bot itself only", async () => {
    const folder = tempDir("ticket-mode");
    const records = [{ id: "u1", role: "user", text: "Which theme?", date: 0 }, { id: "r1", role: "bot", text: "Dark.", date: 1 }];
    const tool = ticketsOf(foreign<Bot>({
      id: BOT, profile: { folder }, records, settings: { markTicketUsed() {} }, log() {}, updated() {},
    }));
    expect(await tool.tool({ action: "list" }, "coordinator")).toMatchObject({ tickets: [], unfiled: [{ reply: "r1", starts: "Dark." }] });
    await tool.tool({ action: "change", ops: [{ op: "create", ref: "a", title: "Theme" }, { op: "move", messages: ["r1"], to: "a" }] }, "coordinator");
    expect(repliesOf(folder, "T-01")).toEqual(["r1"]);
    const { files } = await tool.tool({ action: "export", ids: ["T-01"] }, "coordinator") as { files: string[] };
    expect(readFileSync(files[0]!, "utf8")).toContain("Which theme?");
    await tool.tool({ action: "undo" }, "coordinator");
    expect(ticketBoard(folder)).toEqual([]);
    await expect(tool.tool({ action: "list" }, "worker")).rejects.toThrow();
  });
});

describe("the filing line", () => {
  it("is taken out of the reply, not from code", () => {
    const parsed = parseReply('Done.\n\n<ticket id="new" title="Dark mode" state="done" conclusion="Yes."/>');
    expect(parsed.body).toBe("Done.");
    expect(parsed.ticket).toEqual({ id: "new", title: "Dark mode", state: "done", conclusion: "Yes." });
    const quoted = parseReply('Write `<ticket id="T-01"/>` last.');
    expect(quoted.ticket).toBeUndefined();
    expect(quoted.body).toContain("<ticket");
  });

  it("comes with the composer's choice and the switch on bot.configure", () => {
    expect(Command.safeParse({ type: "bot.configure", botId: MAIN, ticketMode: true, ticketTarget: "T-07" }).success).toBe(true);
    expect(Command.safeParse({ type: "bot.configure", botId: MAIN, ticketTarget: null }).success).toBe(true);
    expect(Command.safeParse({ type: "bot.configure", botId: MAIN, ticketTarget: "seven" }).success).toBe(false);
  });
});

describe("through the core", () => {
  const harnesses: CoreHarness[] = [];
  afterEach(async () => { for (const core of harnesses.splice(0)) await core.kill(); });

  it("files a sent message's reply only while the mode is on, and tells the bot how", async () => {
    const dir = tempDir("ticket-mode-core");
    const log = `${dir}/input.log`;
    const core = new CoreHarness(dir, { FAKE_CLAUDE_INPUT: log });
    harnesses.push(core);
    const folder = Layout.mainBot(dir);
    const send = async (text: string) => {
      const { turnId } = await core.call({ type: "chat.send", botId: MAIN, text });
      await until(() => core.of("turn.finished").find(e => (e.event as { turnId: string }).turnId === turnId));
    };
    const line = '<ticket id="new" title="Dark mode" state="done" conclusion="Yes."/>';
    await send(`/say Off. ${line}`);
    expect(readFileSync(log, "utf8")).not.toContain("app_tickets");
    await core.call({ type: "bot.configure", botId: MAIN, ticketMode: true });
    await send(`/say On. ${line}`);
    await until(() => ticketBoard(folder).length === 1);
    expect(readFileSync(log, "utf8")).toContain("app_tickets");
    const [card] = ticketBoard(folder);
    expect(card).toMatchObject({ id: "T-01", title: "Dark mode", state: "done", conclusion: "Yes." });
    expect(card!.messages).toHaveLength(1);
    const chat = await core.chat();
    const said = (chat.messages as { id: string; role: string; text: string }[]).filter(message => message.role === "bot");
    expect(said.map(message => message.text)).toEqual(["Off.", "On."]);
    expect(card!.messages[0]!.reply).toBe(said[1]!.id);
  });
});
