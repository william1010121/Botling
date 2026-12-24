import { pathToFileURL } from "node:url";
// Ticket mode (chat): filing replies under tickets, reorganising tickets in one call, undoing that as a whole, the
// research tickets' old files, and the whole way from a sent message to the ticket files through the built core.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileReply, reorganise, ticketBoard, undoReorganise } from "../../plugin-sdk/tickets/chat";
import { answerQuestion, askQuestion, createTicket, listTickets, reopenTicket, solveTicket } from "../../plugin-sdk/tickets/store";
import { Command } from "../../src/contract";
import { TICKET_LINE_WRITING } from "../../src/contract/tickets";
import { renderFile } from "../../src/core/app-tools/html-render-store";
import { CodexThreads } from "../../src/core/agent/codex-head";
import { takeHandover, writeHandover } from "../../src/core/hot-swap";
import type { Bot } from "../../src/core/bot";
import { ticketsOf } from "../../src/core/bot/tickets";
import { parseReply, ticketLine } from "../../src/core/reply";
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
const put = (folder: string, path: string, text: string) => writeFileSync(join(folder, ".bot", "tickets", path), text);
/** Changes a ticket.json as the 研究工單 tab would. */
function tab(folder: string, id: string, edit: (ticket: Record<string, unknown>) => void) {
  const data = JSON.parse(read(folder, `${id}/ticket.json`));
  edit(data.ticket);
  put(folder, `${id}/ticket.json`, JSON.stringify(data));
}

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

describe("reorganising: what must not be lost", () => {
  it.each([
    ["a merge into a new ticket renumbered to an old one", [{ op: "merge", from: ["T-01", "T-02", "T-03"], into: "new", title: "Big" }, { op: "renumber", map: { "T-04": "T-01" } }]],
    ["a removed number taken by a new ticket", [{ op: "remove", id: "T-02" }, { op: "create", ref: "n", title: "N" }, { op: "renumber", map: { n: "T-02" } }]],
  ] as const)("undoes %s", async (_name, ops) => {
    const folder = await three();
    const before = board(folder);
    await reorganise(folder, ops as unknown as Parameters<typeof reorganise>[1]);
    await undoReorganise(folder);
    expect(board(folder)).toEqual(before);
    expect(["T-01", "T-02", "T-03"].map(id => repliesOf(folder, id))).toEqual([["r1"], ["r2"], ["r3"]]);
  });

  it("merges a ticket into its grandchild without making a circle", async () => {
    const folder = tempDir("ticket-mode");
    await file(folder, "r1", "A");
    await file(folder, "r2", "B", { tag: { id: "new", title: "B", parent: "T-01" } });
    await file(folder, "r3", "C", { tag: { id: "new", title: "C", parent: "T-02" } });
    await reorganise(folder, [{ op: "merge", from: ["T-01"], into: "T-03" }]);
    expect(board(folder).map(row => [row.id, row.parent])).toEqual([["T-02", "T-03"], ["T-03", null]]);
  });

  it("takes everything back when it fails half way", async () => {
    const folder = await three();
    const before = board(folder);
    // A file where the merged folders go: the last move fails.
    put(folder, "T-02/merged", "in the way");
    await expect(reorganise(folder, [{ op: "set", id: "T-03", title: "X" }, { op: "merge", from: ["T-01"], into: "T-02" }])).rejects.toThrow();
    expect(board(folder)).toEqual(before);
    expect(repliesOf(folder, "T-01")).toEqual(["r1"]);
    await expect(undoReorganise(folder)).rejects.toThrow("no reorganisation");
  });

  it("takes back a reorganisation a crash cut off, on the next change", async () => {
    const folder = await three();
    const before = board(folder);
    await reorganise(folder, [{ op: "merge", from: ["T-01", "T-03"], into: "T-02" }, { op: "renumber", map: { "T-02": "T-01" } }]);
    const journal = JSON.parse(read(folder, ".history/1.json"));
    put(folder, ".history/1.json", JSON.stringify({ ...journal, stage: "in" }));
    expect(await file(folder, "r4", "Later", { tag: { id: "T-03" } })).toBe("T-03");
    expect(board(folder)).toEqual(before);
    expect(repliesOf(folder, "T-03")).toEqual(["r3", "r4"]);
  });

  it("leaves alone a folder made at a number since the crash that cut a reorganisation off", async () => {
    const folder = await three();
    await reorganise(folder, [{ op: "renumber", map: { "T-03": "T-09" } }]);
    // Cut off with T-03 moved out and not yet at its new number; something else has made a T-03 since.
    const tickets = join(folder, ".bot", "tickets"), held = join(tickets, ".history", "1", "T-03");
    renameSync(join(tickets, "T-09"), held);
    put(folder, ".history/1.json", JSON.stringify({ ...JSON.parse(read(folder, ".history/1.json")), stage: "out" }));
    mkdirSync(join(tickets, "T-03"));
    put(folder, "T-03/notes", "made since");
    expect(await file(folder, "r4", "Later", { tag: { id: "T-01" } })).toBe("T-01");
    expect(read(folder, "T-03/notes")).toBe("made since");
    // The one the reorganisation moved out is still kept.
    expect(existsSync(join(held, "ticket.json"))).toBe(true);
  });

  it("never writes over a chat.json it cannot read, and still lists the rest", async () => {
    const folder = await three();
    put(folder, "T-01/chat.json", "{ not json");
    expect(board(folder).map(row => row.id)).toEqual(["T-01", "T-02", "T-03"]);
    await expect(fileReply(folder, { bot: BOT, reply: "r9", words: "x", tag: { id: "T-01" } })).rejects.toThrow("cannot be read");
    await expect(reorganise(folder, [{ op: "set", id: "T-01", title: "X" }])).rejects.toThrow("cannot be read");
    expect(read(folder, "T-01/chat.json")).toBe("{ not json");
  });

  it("uses another name when merged/ already has the number", async () => {
    const folder = await three();
    await reorganise(folder, [{ op: "merge", from: ["T-01"], into: "T-02" }]);
    await reorganise(folder, [{ op: "renumber", map: { "T-02": "T-05", "T-03": "T-01" } }]);
    await reorganise(folder, [{ op: "merge", from: ["T-01"], into: "T-05" }]);
    expect(existsSync(join(folder, ".bot", "tickets", "T-05", "merged", "T-01-2", "ticket.json"))).toBe(true);
  });

  it("keeps a later title, 已解 and worker task through undo", async () => {
    const folder = await three();
    await reorganise(folder, [{ op: "set", id: "T-03", title: "X" }]);
    const solved = new Date().toISOString();
    await fileReply(folder, { bot: BOT, reply: "r4", words: "x", tag: { id: "T-03" }, started: ["task-9"] });
    tab(folder, "T-03", ticket => { ticket.solvedAt = solved; ticket.title = { text: "Mine", by: "user" }; });
    await undoReorganise(folder);
    expect(listTickets(folder)[2]).toMatchObject({ title: { text: "Mine" }, solvedAt: solved });
    expect(ticketBoard(folder)[2]!.tasks).toEqual(["task-9"]);
  });

  it("keeps the question of a merged tab ticket in sight", async () => {
    const folder = tempDir("ticket-mode");
    await createTicket(folder, { requestId: randomUUID(), text: "Which queue?", type: "想測的想法", parentId: null });
    await file(folder, "r1", "B");
    await reorganise(folder, [{ op: "merge", from: ["T-01"], into: "T-02" }]);
    expect(ticketBoard(folder)[0]!.open).toEqual(["Which queue?"]);
  });

  it("refuses an undo over later work or a missing folder", async () => {
    const asked = await three();
    await reorganise(asked, [{ op: "set", id: "T-01", title: "X" }]);
    await askQuestion(asked, { id: "T-01", requestId: randomUUID(), text: "And the icons?" });
    await expect(undoReorganise(asked)).rejects.toThrow("changed since");
    const gone = await three();
    await reorganise(gone, [{ op: "merge", from: ["T-01"], into: "T-02" }]);
    rmSync(join(gone, ".bot", "tickets", "T-02", "merged", "T-01"), { recursive: true });
    await expect(undoReorganise(gone)).rejects.toThrow("is gone");
  });

  it("refuses taking a number twice over, filing a circle and an oversized chat", async () => {
    const folder = await three();
    await expect(reorganise(folder, [{ op: "renumber", map: { "T-01": "T-03" } }])).rejects.toThrow(/T-03 is taken\.$/);
    await expect(reorganise(folder, [{ op: "renumber", map: { "T-01": "T-07", "T-03": "T-07" } }])).rejects.toThrow("one number");
    await fileReply(folder, { bot: BOT, words: "x", tag: { id: "T-01", parent: "T-02" } });
    expect(board(folder).map(row => row.parent)).toEqual([null, "T-01", null]);
    const chat = JSON.parse(read(folder, "T-03/chat.json"));
    chat.messages = [{ bot: BOT, reply: "big", ask: "a".repeat(512 * 1024 - 600), at: new Date().toISOString() }];
    put(folder, "T-03/chat.json", JSON.stringify(chat));
    await expect(fileReply(folder, { bot: BOT, reply: "b".repeat(700), words: "x", tag: { id: "T-03" } })).rejects.toThrow("holds too much");
  });

  it("refuses a project whose ticket hangs under a missing one", async () => {
    const folder = await three();
    tab(folder, "T-02", ticket => { ticket.parentId = "T-09"; });
    expect(() => ticketBoard(folder)).toThrow("invalid");
  });
});

describe("what chat writes on a ticket", () => {
  it("sets the unsolved list, shows a newer tab answer and moves a followed-up worker", async () => {
    const folder = tempDir("ticket-mode");
    await file(folder, "r1", "A", { started: ["task-1"] });
    await fileReply(folder, { bot: BOT, reply: "r2", words: "x", tag: { id: "T-01", conclusion: "Old.", open: "Why? | How?" } });
    expect(ticketBoard(folder)[0]).toMatchObject({ conclusion: "Old.", open: ["Why?", "How?"] });
    const at = new Date(Date.now() + 60_000).toISOString();
    tab(folder, "T-01", ticket => { ticket.answer = { text: "Newer.", at, cites: [] }; });
    expect(ticketBoard(folder)[0]!.conclusion).toBe("Newer.");
    await fileReply(folder, { bot: BOT, reply: "r3", words: "x", tag: { id: "T-01", open: "" } });
    expect(ticketBoard(folder)[0]).toMatchObject({ conclusion: "Newer.", open: [] });
    await file(folder, "r4", "B", { started: ["task-1"] });
    expect(ticketBoard(folder).map(row => row.tasks)).toEqual([[], ["task-1"]]);
    expect(await fileReply(folder, { bot: BOT, reply: "r5", words: "done", reports: ["task-1"] })).toBe("T-02");
  });
});

describe("the user's 已解", () => {
  const again = (folder: string, reply: string, id: string, tag: Record<string, string> = {}) =>
    fileReply(folder, { bot: BOT, reply, words: "more", tag: { id, ...tag } });
  const seen = (folder: string, id: string) => ({
    state: ticketBoard(folder).find(row => row.id === id)!.state,
    solved: listTickets(folder).find(row => row.id === id)!.solvedAt !== null,
  });
  const done = { state: "done", solved: true }, waiting = { state: "waiting", solved: false };

  it("stays through a filing that says no state, and so does taking it back", async () => {
    const folder = await three();
    // The tab marks 已解 only what has an answer.
    await again(folder, "r3b", "T-03", { state: "waiting", conclusion: "Mono." });
    await solveTicket(folder, "T-03");
    await again(folder, "r4", "T-03");
    expect(seen(folder, "T-03")).toEqual(done);
    await reopenTicket(folder, "T-03");
    expect(seen(folder, "T-03")).toEqual(waiting);
    await again(folder, "r5", "T-03");
    expect(seen(folder, "T-03")).toEqual(waiting);
    // Also one chat itself marked done.
    await reopenTicket(folder, "T-01");
    await again(folder, "r6", "T-01");
    expect(seen(folder, "T-01")).toEqual(waiting);
  });

  it("gives way to a stated state and to something left open", async () => {
    const folder = await three();
    await again(folder, "r4", "T-01", { state: "waiting" });
    expect(seen(folder, "T-01")).toEqual(waiting);
    await again(folder, "r5", "T-01", { state: "done" });
    await again(folder, "r6", "T-01", { open: "" });
    expect(seen(folder, "T-01")).toEqual(done);
    await again(folder, "r7", "T-01", { open: "Contrast?" });
    expect(seen(folder, "T-01")).toEqual({ state: "open", solved: false });
    await again(folder, "r8", "T-01", { state: "done", open: "Later" });
    expect(seen(folder, "T-01")).toEqual(done);
  });

  it("is taken back by a follow-up asked in the tab, on a tab ticket too", async () => {
    const folder = await three();
    const requestId = randomUUID().toUpperCase();
    await askQuestion(folder, { id: "T-01", requestId, text: "And high contrast?" });
    await answerQuestion(folder, "T-01", { text: "Also the system's." });
    await again(folder, "r4", "T-01");
    expect(seen(folder, "T-01")).toEqual(waiting);
    await createTicket(folder, { requestId: randomUUID().toUpperCase(), text: "Which queue?", type: "想測的想法", parentId: null });
    const tab4 = listTickets(folder).at(-1)!.id;
    await answerQuestion(folder, tab4, { text: "The short one." });
    await solveTicket(folder, tab4);
    await again(folder, "r5", tab4);
    // A stated state takes the 已解 back also here, where the ticket's own file does not follow chat's.
    await again(folder, "r5b", tab4, { state: "waiting" });
    expect(seen(folder, tab4)).toEqual(waiting);
    await solveTicket(folder, tab4);
    await again(folder, "r5c", tab4);
    await reopenTicket(folder, tab4);
    await again(folder, "r6", tab4);
    expect(seen(folder, tab4)).toEqual(waiting);
  });
});

it("keeps a ticket choice through a swap file, and drops one that is none", () => {
  const folder = tempDir("ticket-mode-handover");
  const queued = (ticket: unknown) => ({ words: "go", origin: "user", userId: null, ticket: ticket as { target: string | null } });
  writeHandover(folder, [{ botId: BOT, engine: "claude", sessionId: null, continue: false, ticket: { target: "new" }, queued: [queued({ target: "T-05" }), queued({ target: 5 })] }]);
  const [entry] = takeHandover(folder)!.entries;
  expect(entry!.ticket).toEqual({ target: "new" });
  expect(entry!.queued.map(row => row.ticket)).toEqual([{ target: "T-05" }, undefined]);
});

describe("the composer's choice and the bot's turns", () => {
  const fake = (folder: string) => {
    const settings = {
      ticketMode: true, ticketTarget: "T-02" as string | null, ticketUsed: false,
      setTicketTarget(target: string | null) { this.ticketTarget = target; }, markTicketUsed() {},
    };
    const bot = foreign<Bot>({ id: BOT, profile: { folder, storeDir: folder }, records: [], subagents: { list: [] }, subagentRowBook: { subagentRows: () => [] }, settings, log() {}, updated() {} });
    return { settings, tickets: ticketsOf(bot) };
  };

  it("goes with the message sent, not with a report that runs first; a follow-up is the turn's work", async () => {
    const folder = await three();
    const { settings, tickets } = fake(folder);
    const report = foreign<Parameters<typeof tickets.compose>[0]>({ origin: "background", started: 0 });
    tickets.compose(report);
    expect(report.ticket).toEqual({ target: null });
    expect(settings.ticketTarget).toBe("T-02");
    expect(tickets.take()).toEqual({ target: "T-02" });
    expect(settings.ticketTarget).toBeNull();
    const sent = foreign<Parameters<typeof tickets.compose>[0]>({ origin: "user", started: 0, ticket: { target: "T-02" }, followed: ["task-7"] });
    tickets.replied(sent, null, undefined, []);
    await tickets.filed;
    expect(ticketBoard(folder)[1]!.tasks).toEqual(["task-7"]);
    settings.ticketMode = false;
    expect(tickets.take()).toBeUndefined();
  });
});

it("resumes a Codex thread with extra tools that predates app_tickets", () => {
  const threads = new CodexThreads(tempDir("ticket-mode-codex"));
  const inventory = { extraTools: [{ name: "app_extra", description: "x", inputSchema: { type: "object", properties: {} } }] };
  const session = "6a0b0000-0000-4000-8000-0000000000aa", path = join(threads.folder, `${session}.managed`);
  threads.markManaged("thread", session, inventory);
  const stamp = JSON.parse(readFileSync(path, "utf8"));
  const made = JSON.parse(stamp.tools) as { tools: { name: string }[] };
  const tools = JSON.stringify({ ...made, tools: made.tools.filter(tool => tool.name !== "app_tickets") });
  expect(tools).not.toBe(stamp.tools);
  writeFileSync(path, JSON.stringify({ ...stamp, tools }));
  expect(threads.isManaged(session, "thread", inventory)).toBe(true);
});

describe("the app_tickets tool", () => {
  it("lists, changes with replies on no ticket yet, undoes and exports the chat, for the bot itself only", async () => {
    const folder = tempDir("ticket-mode");
    const records = [{ id: "u1", role: "user", text: "Which theme?", date: 0 }, { id: "r1", role: "bot", text: "Dark.", date: 1 }];
    const tool = ticketsOf(foreign<Bot>({
      id: BOT, profile: { folder, storeDir: folder }, records, settings: { markTicketUsed() {} }, subagentRowBook: { subagentRows: () => [] }, log() {}, updated() {},
    }));
    expect(await tool.tool({ action: "list" }, "coordinator", "claude")).toMatchObject({ tickets: [], unfiled: [{ reply: "r1", starts: "Dark." }] });
    await tool.tool({ action: "change", ops: [{ op: "create", ref: "a", title: "Theme" }, { op: "move", messages: ["r1"], to: "a" }] }, "coordinator", "claude");
    expect(repliesOf(folder, "T-01")).toEqual(["r1"]);
    const { files } = await tool.tool({ action: "export", ids: ["T-01"] }, "coordinator", "claude") as { files: string[] };
    expect(readFileSync(files[0]!, "utf8")).toContain("Which theme?");
    // An export alone shows nothing under way.
    expect(existsSync(join(folder, ".bot", "tickets", "T-01", "full.json"))).toBe(false);
    await tool.tool({ action: "export", ids: ["T-01"], full: true }, "coordinator", "claude");
    // Writing it up: the tab shows the full report under way on the first ticket.
    expect(JSON.parse(readFileSync(join(folder, ".bot", "tickets", "T-01", "full.json"), "utf8"))).toMatchObject({ tickets: ["T-01"] });
    await tool.tool({ action: "undo" }, "coordinator", "claude");
    expect(ticketBoard(folder)).toEqual([]);
    await expect(tool.tool({ action: "list" }, "worker", "claude")).rejects.toThrow();
  });

  it("names the tickets with two or more steps and no chart pinned, until one is", async () => {
    const folder = await three(), settings = { ticketMode: true, markTicketUsed() {} };
    const tool = ticketsOf(foreign<Bot>({
      id: BOT, profile: { folder, storeDir: folder }, records: [], settings, store: { directory: folder }, readOnly: false,
      subagentRowBook: { subagentRows: () => [] }, log() {}, updated() {},
    }));
    const call = async (args: Record<string, unknown>) => await tool.tool(args, "coordinator", "claude") as { needChart?: string[] };
    const merge = (from: string) => call({ action: "change", ops: [{ op: "merge", from: [from], into: "T-01" }] });
    // One step is no path yet.
    expect(await merge("T-02")).not.toHaveProperty("needChart");
    // A merged ticket's chart shows on the target, which still needs one of its own.
    const card = "a".repeat(64);
    renderFile(folder, card).write({ messageId: "r1", html: "<p></p>" });
    await call({ action: "pin", id: "T-03", card });
    expect((await merge("T-03")).needChart).toEqual(["T-01"]);
    expect((await call({ action: "list" })).needChart).toEqual(["T-01"]);
    await call({ action: "pin", id: "T-01", card });
    expect(await call({ action: "list" })).not.toHaveProperty("needChart");
    expect(await call({ action: "change", ops: [{ op: "set", id: "T-01", conclusion: "Both." }] })).not.toHaveProperty("needChart");
    await call({ action: "pin", id: "T-01", card: "" });
    expect((await call({ action: "list" })).needChart).toEqual(["T-01"]);
    settings.ticketMode = false;
    expect(await call({ action: "list" })).not.toHaveProperty("needChart");
  });
});

describe("the filing line", () => {
  it("is taken out of the reply, not from code", () => {
    const parsed = ticketLine('Done.\n\n<ticket id="new" title="Dark mode" state="done" conclusion="Yes."/>');
    expect(parsed.body).toBe("Done.");
    expect(parsed.ticket).toEqual({ id: "new", title: "Dark mode", state: "done", conclusion: "Yes." });
    expect(ticketLine('ok\n<ticket id="T-07" conclusion="a -> b"/>')).toEqual({ body: "ok", ticket: { id: "T-07", conclusion: "a -> b" } });
    // Elsewhere, or in code, a quote or an html-reply, it is words.
    for (const words of [
      'Write `<ticket id="T-01"/>`.', 'Ex:\n```\n<ticket id="T-01"/>', 'Ex:\n~~~\n<ticket id="T-01"/>\n~~~', '> <ticket id="T-01"/>',
      'Ex:\n\n    <ticket id="T-01"/>', 'In XML write <ticket id="5"/> here.', '<html-reply>\n<p>x</p>\n<ticket id="T-01"/>',
      '<ticket id="T-01"/>\nthen more.',
    ]) {
      expect(ticketLine(words)).toEqual({ body: words });
      expect(parseReply(words).body).toBe(words.trim());
    }
  });

  it("is hidden from its first character while the reply is written", () => {
    const full = 'Done.\n\n<ticket id="T-07" state="open" conclusion="a -> b"/>';
    for (let end = 6; end <= full.length; end++) expect(full.slice(0, end).replace(TICKET_LINE_WRITING, "").trimEnd()).toBe("Done.");
    expect("Use <table> here".replace(TICKET_LINE_WRITING, "")).toBe("Use <table> here");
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
    // With the mode off the line is the reply's own words.
    const said = async () => ((await core.chat()).messages as { id: string; role: string; text: string }[]).filter(message => message.role === "bot");
    expect((await said())[0]!.text).toContain("<ticket");
    expect(readFileSync(log, "utf8")).not.toContain("app_tickets");
    await core.call({ type: "bot.configure", botId: MAIN, ticketMode: true });
    await send(`/say On. ${line}`);
    // ticket.json is written just before chat.json: wait for the reply on it.
    await until(() => ticketBoard(folder)[0]?.messages.length === 1);
    expect(readFileSync(log, "utf8")).toContain("app_tickets");
    const [card] = ticketBoard(folder);
    expect(card).toMatchObject({ id: "T-01", title: "Dark mode", state: "done", conclusion: "Yes." });
    expect(card!.messages).toHaveLength(1);
    const replies = await said();
    expect(replies[1]!.text).toBe("On.");
    expect(card!.messages[0]!.reply).toBe(replies[1]!.id);
    // The composer's pick goes with the message sent and is then spent.
    await core.call({ type: "bot.configure", botId: MAIN, ticketTarget: "T-01" });
    await send("/say Plain.");
    await until(() => ticketBoard(folder)[0]!.messages.length === 2);
    await send("/say Unpicked.");
    expect(ticketBoard(folder)).toHaveLength(1);
    expect(await core.call({ type: "tickets.pane", botId: MAIN, do: "watch" })).toEqual({ needsApproval: null });
  });

  it("authorizes the pane's ticket reports for the user's press, and nothing else in those folders", async () => {
    const dir = tempDir("ticket-report-link");
    const core = new CoreHarness(dir);
    harnesses.push(core);
    const folder = Layout.mainBot(dir);
    mkdirSync(folder, { recursive: true });
    await fileReply(folder, { bot: MAIN, reply: "r1", words: "w", tag: { id: "new", title: "Kept" } });
    await fileReply(folder, { bot: MAIN, reply: "r2", words: "w", tag: { id: "new", title: "Merged away" } });
    writeFileSync(join(folder, ".bot", "tickets", "T-02", "report.md"), "# r");
    await reorganise(folder, [{ op: "merge", from: ["T-02"], into: "T-01" }]);
    const merged = join(folder, ".bot", "tickets", "T-01", "merged", "T-02");
    writeFileSync(join(merged, "notes.md"), "# n");
    // The files were there before the pane first read them.
    await core.call({ type: "bot.configure", botId: MAIN, ticketMode: true });
    const authorize = (name: string, source: "user" | "component") =>
      core.call({ type: "link.authorize", botId: MAIN, source, url: pathToFileURL(join(merged, name)).href }) as Promise<{ linked?: boolean }>;
    expect((await authorize("report.md", "user")).linked).toBe(true);
    expect((await authorize("report.md", "component")).linked).toBeFalsy();
    expect((await authorize("notes.md", "user")).linked).toBeFalsy();
  });
});
