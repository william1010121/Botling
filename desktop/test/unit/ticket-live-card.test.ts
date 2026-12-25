// The ticket pane's live card (core/bot/running.ts, pane-cards.ts): a run's script that the user allows once and the app
// runs by itself, the card pinned under the run or on a ticket, and no model turn for any of it until the job is over.
import { mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileReply, ticketBoard } from "../../plugin-sdk/tickets/chat";
import type { Command } from "../../src/contract";
import { HTML_RENDER_INFO } from "../../src/contract/html-render";
import { attachHtmlRender, renderDocument } from "../../src/core/app-tools/html-render";
import { htmlDataPath, readHtmlRender } from "../../src/core/app-tools/html-render-store";
import { BotCards } from "../../src/core/bot/cards";
import { attachedCard, filesRevision } from "../../src/core/bot/pane-cards";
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
  const script = (body: string) => writeFileSync(join(dir, ".bot", "card-scripts", "metrics.cjs"), body);
  return { dir, store, clock, settings, woken, commands, cards, host, self, running, chart, data, job, script };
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
    await vi.waitFor(() => expect(running.view()[0]!.rows[0]).toMatchObject({ state: "running", current: 1, total: 10 }), { timeout: 10_000 });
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
    await vi.waitFor(() => expect(running.view()[0]!.rows[0]).toMatchObject({ current: 2 }), { timeout: 10_000 });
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
    for (const card of [undefined, 1]) await expect(tool(tickets, { action: "pin", id: "T-01", card })).rejects.toThrow("pin needs card");
    await expect(tool(tickets, { action: "pin", id: "T-01", card })).resolves.toEqual({ pinned: "T-01" });
    expect(await shown(new BotTickets(foreign(app.host)))).toEqual([["T-01", card]]);
    await tool(tickets, { action: "change", ops: [{ op: "renumber", map: { "T-01": "T-07" } }] });
    expect(ticketBoard(app.dir)[0]!.id).toBe("T-07");
    expect(await shown(tickets)).toEqual([["T-07", card]]);
    await expect(tool(tickets, { action: "pin", id: "T-07", card: "" })).resolves.toEqual({ unpinned: "T-07" });
    expect(await shown(tickets)).toBeUndefined();
  });
});

/** An allowed script of `body`, and the runs it feeds. */
function allowed(body: string) {
  const app = world();
  app.script(body);
  app.commands.approve(COMMAND, app.dir);
  return { app, running: app.running() };
}
async function hours(app: ReturnType<typeof world>, running: BotRunning, count: number) {
  for (let i = 0; i < count * 6; i++) await later(app, running);
}

describe("a stall", () => {
  it("is called when the script only writes the same card data again", async () => {
    const { app, running } = allowed(`require("fs").writeFileSync("data.json", JSON.stringify({ step: 3 })); console.log("3/10");`);
    running.run({ name: "train", matter: "A", script: COMMAND, card: app.chart() }, "claude");
    await running.tick();
    await hours(app, running, 3);
    expect(running.view()[0]!.rows[0]!.state).toBe("stalled");
    expect(app.woken).toHaveLength(1);
  });

  it("is called when the card reads the saved output and it stays the same", async () => {
    const { app, running } = allowed(`console.log("3/10");`);
    const made = running.run({ name: "train", matter: "A", script: COMMAND }, "claude") as { id: string; output: string };
    const card = attachHtmlRender(app.store, "reply-1", [], { requestId: "out", title: "T", html: "<p>x</p>", data: [{ file: made.output }] }).id;
    running.run({ id: made.id, card }, "claude");
    await running.tick();
    await hours(app, running, 3);
    expect(running.view()[0]!.rows[0]!.state).toBe("stalled");
    expect(app.woken).toHaveLength(1);
  });

  it("ends a full run that went quiet, card and all", async () => {
    const { app, running } = allowed(`require("fs").writeFileSync("data.json", "{}"); console.log("10/10");`);
    running.run({ name: "train", matter: "A", script: COMMAND, card: app.chart() }, "claude");
    await running.tick();
    await hours(app, running, 1);
    expect(app.woken).toHaveLength(1);
    expect(app.woken[0]).toContain("ended");
  });

  it("is not called while a script that prints nothing changes what the card holds", async () => {
    const { app, running } = allowed(`const fs = require("fs"); fs.writeFileSync("data.json", JSON.stringify({ n: fs.readFileSync("job.txt", "utf8") }));`);
    running.run({ name: "train", matter: "A", script: COMMAND, card: app.chart() }, "claude");
    for (let i = 0; i < 12; i++) { app.job(String(i)); await later(app, running); }
    expect(running.view()[0]!.rows[0]!.state).toBe("running");
    expect(app.woken).toEqual([]);
  });

  it("judges a large file by what it holds, and has the card read it again when it was written", () => {
    const app = world(), file = join(app.dir, "big.bin");
    const write = (tail: string, at: number) => { writeFileSync(file, "x".repeat(1_200_000) + tail); utimesSync(file, at, at); };
    write("a", 1_000);
    const [mark, rev] = [filesRevision([file]), filesRevision([file], true)];
    write("a", 2_000);
    expect(filesRevision([file])).toBe(mark);
    expect(filesRevision([file], true)).not.toBe(rev);
    write("b", 3_000);
    expect(filesRevision([file])).not.toBe(mark);
  });
});

describe("a script's last words", () => {
  it.each([["FAILED out of memory", "failed"], ["DONE", "done"]])("%s counts at once though it exits non-zero", async (line, state) => {
    const { app, running } = allowed(`console.log(${JSON.stringify(line)}); process.exit(1);`);
    running.run({ name: "train", matter: "A", script: COMMAND }, "claude");
    await running.tick();
    expect(app.woken).toHaveLength(1);
    expect(app.woken[0]).toContain(state === "failed" ? "failed" : "ended");
  });
});

describe("an answer that comes too late", () => {
  const changes: [string, (app: ReturnType<typeof world>, running: BotRunning, id: string) => void][] = [
    ["ticket mode went off", app => { app.settings.ticketMode = false; }],
    ["the run was ended", (_app, running, id) => { running.run({ id, state: "done" }, "claude"); }],
    ["the run was dismissed", (_app, running, id) => running.dismiss(id)],
    ["the script was replaced", (_app, running, id) => { running.run({ id, script: "node .bot/card-scripts/other.cjs" }, "claude"); }],
  ];
  it.each(changes)("is dropped when %s", async (_why, change) => {
    const app = world(), running = app.running();
    let finish = (_outcome: CommandOutcome) => {};
    app.cards.runScript.mockImplementation(() => new Promise<CommandOutcome>(resolve => { finish = resolve; }));
    const made = running.run({ name: "train", matter: "A", script: COMMAND }, "claude") as { id: string; output: string };
    const tick = running.tick();
    change(app, running, made.id);
    finish({ data: "7", ranAt: 1 });
    await tick;
    expect(readFileSync(made.output, "utf8")).toBe("null");
  });
});

describe("what the guards hold", () => {
  it("runs nothing and shows no card with ticket mode off", async () => {
    const app = world(), tickets = new BotTickets(foreign(app.host));
    await fileReply(app.dir, { bot: "bot-a", reply: "r1", words: "w", tag: { id: "new", title: "One" } });
    await tickets.tool({ action: "pin", id: "T-01", card: app.chart() }, "coordinator", "claude");
    app.commands.approve(COMMAND, app.dir);
    tickets.running.run({ name: "train", matter: "A", script: COMMAND }, "claude");
    app.settings.ticketMode = false;
    tickets.running.watch();
    expect(app.cards.runScript).not.toHaveBeenCalled();
    expect(await tickets.pane({ type: "tickets.pane", botId: "bot-a", do: "watch" })).toEqual({ needsApproval: null });
    await expect(tickets.tool({ action: "pin", id: "T-01", card: "" }, "coordinator", "claude")).rejects.toThrow("Ticket mode is off");
  });

  it("keeps a run to one of source and script", () => {
    const app = world(), running = app.running();
    const { id } = running.run({ name: "train", matter: "A", source: "train.log" }, "claude") as { id: string };
    const kept = () => JSON.parse(readFileSync(join(app.dir, "running.json"), "utf8")).runs[0];
    running.run({ id, script: COMMAND }, "claude");
    expect(kept()).toMatchObject({ script: COMMAND });
    expect(kept().source).toBeUndefined();
    running.run({ id, source: "train.log" }, "claude");
    expect(kept().script).toBeUndefined();
  });

  it("runs no script for a read-only bot, nor one that now leads out of the folder", async () => {
    const app = world();
    app.commands.approve(COMMAND, app.dir);
    const run = () => BotCards.prototype.runScript.call(foreign(app.self), COMMAND);
    app.self.host.readOnly = true;
    await expect(run()).resolves.toBeNull();
    app.self.host.readOnly = false;
    const outside = join(tempDir("outside"), "x.cjs"), inside = join(app.dir, ".bot", "card-scripts", "metrics.cjs");
    writeFileSync(outside, `console.log("out")`);
    rmSync(inside);
    symlinkSync(outside, inside);
    const got = await run();
    expect(got?.error).toContain("no longer under");
    expect(got?.data).toBeUndefined();
  });

  it("watches no copied file", () => {
    const app = world(), copy = join(app.dir, "copy.json");
    writeFileSync(copy, "{}");
    const card = attachHtmlRender(app.store, "reply-1", [], { requestId: "c", title: "T", html: "<p>x</p>",
      data: [{ file: join(app.dir, "data.json") }, { file: copy, copy: true }] }).id;
    expect(attachedCard(app.store, card).files).toEqual([expect.stringContaining("data.json")]);
  });

  it("takes the data-changed message only from the chat page", () => {
    const encoded = Buffer.from("<p>x</p>").toString("base64");
    const dom = new JSDOM(HTML_RENDER_INFO.template, { runScripts: "dangerously", beforeParse(window: any) {
      Object.assign(window, { TextDecoder, Uint8Array, ccb: { data: { html: encoded } } });
      window.matchMedia = () => ({ matches: false, addEventListener() {} });
    } });
    const window = dom.window as any, inner = window.document.querySelector("iframe").contentWindow;
    const told = vi.spyOn(inner, "postMessage");
    const send = (source: unknown) => window.dispatchEvent(new window.MessageEvent("message", { source, data: { ccbChanged: true } }));
    send(null);
    expect(told).not.toHaveBeenCalled();
    send(window);
    expect(told).toHaveBeenCalledWith({ type: "botling-data-changed" }, "*");
    // A page that threw is passed up to the chat page, from the card's own frame only.
    const up = vi.spyOn(window, "postMessage");
    const threw = (source: unknown) => window.dispatchEvent(new window.MessageEvent("message", { source, origin: "null", data: { type: "botling-html-failed" } }));
    threw(window);
    expect(up).not.toHaveBeenCalled();
    threw(inner);
    expect(up).toHaveBeenCalledWith({ ccb: "html-failed" }, "*");
  });

  /** What a card page tells the card, with what jsdom lacks of the bootstrap's needs filled in. */
  function says(body: string) {
    const told: { type?: string }[] = [];
    const dom = new JSDOM(renderDocument(body), { runScripts: "dangerously", beforeParse(window: any) {
      window.ResizeObserver = class { observe() {} disconnect() {} };
      window.postMessage = (message: { type?: string }) => told.push(message);
    } });
    return { window: dom.window, failed: () => told.filter(message => message.type === "botling-html-failed").length };
  }

  it.each(["<script>throw new Error('x')</script>", "<script>missing()</script>"])("has a page that throws say so: %s", async body => {
    await vi.waitFor(() => expect(says(body).failed()).toBeGreaterThan(0));
  });

  it("leaves the card's own scripts every name, and still hears them throw", async () => {
    const page = says("<script>const failed = 1; window.ran = failed;</script>");
    await new Promise<void>(resolve => page.window.addEventListener("load", () => resolve()));
    expect((page.window as any).ran).toBe(1);
    expect(page.failed()).toBe(0);
    const throwing = says("<script>const failed = 1; window.ran = failed; missing()</script>");
    await vi.waitFor(() => expect(throwing.failed()).toBe(1));
    expect((throwing.window as any).ran).toBe(1);
    // Nor botling.openStep's: of the bootstrap, only `botling` is a name the card sees.
    const named = says("<script>const openStep = 2; window.ran = openStep + typeof botling.openStep;</script>");
    await new Promise<void>(resolve => named.window.addEventListener("load", () => resolve()));
    expect((named.window as any).ran).toBe("2function");
    expect(named.failed()).toBe(0);
  });
  it("has a promise nobody caught say so too, and a sound page say nothing", async () => {
    const page = says("<p>sound</p>");
    await new Promise<void>(resolve => page.window.addEventListener("load", () => resolve()));
    expect(page.failed()).toBe(0);
    // jsdom raises no unhandledrejection of its own.
    page.window.dispatchEvent(new page.window.Event("unhandledrejection"));
    expect(page.failed()).toBe(1);
  });
});

describe("pins and their tickets", () => {
  async function board(count: number) {
    const app = world(), tickets = new BotTickets(foreign(app.host));
    const tool = (args: Record<string, unknown>) => tickets.tool(args, "coordinator", "claude");
    await tool({ action: "change", ops: Array.from({ length: count }, (_, i) => ({ op: "create", title: `Ticket ${i + 1}` })) });
    const shown = async () => (await tickets.pane({ type: "tickets.pane", botId: "bot-a", do: "watch" })).cards?.map(each => [each.key, each.renderId]) ?? [];
    const change = (...ops: object[]) => tool({ action: "change", ops });
    const pin = (id: string, card: string) => tool({ action: "pin", id, card });
    return { app, tickets, tool, change, pin, shown };
  }

  it("come back to their ticket when a renumbering is undone, and never show on another", async () => {
    const { app, tool, change, pin, shown } = await board(2);
    const a = app.chart("a");
    await pin("T-01", a);
    await change({ op: "renumber", map: { "T-01": "T-07" } });
    expect(await shown()).toEqual([["T-07", a]]);
    await tool({ action: "undo" });
    expect(await shown()).toEqual([["T-01", a]]);
    await change({ op: "renumber", map: { "T-01": "T-02", "T-02": "T-01" } });
    expect(await shown()).toEqual([["T-02", a]]);
  });

  it("wait out a removal without holding a place", async () => {
    const { app, tool, change, pin, shown } = await board(21);
    const card = app.chart();
    for (let i = 1; i <= 20; i++) await pin(`T-${String(i).padStart(2, "0")}`, card);
    await expect(pin("T-21", card)).rejects.toThrow("At most 20");
    await change({ op: "remove", id: "T-01" });
    expect((await shown()).map(([key]) => key)).not.toContain("T-01");
    await tool({ action: "undo" });
    expect((await shown()).map(([key]) => key)).toContain("T-01");
    await change({ op: "remove", id: "T-01" });
    await expect(pin("T-21", card)).resolves.toEqual({ pinned: "T-21" });
    expect(await shown()).toHaveLength(20);
  });

  it("follow a merge, where the target's own card wins", async () => {
    const { app, tool, change, pin, shown } = await board(3);
    const a = app.chart("a"), b = app.chart("b");
    await pin("T-02", b);
    await change({ op: "merge", from: ["T-02"], into: "T-01" });
    expect(await shown()).toEqual([["T-01", b]]);
    await tool({ action: "undo" });
    expect(await shown()).toEqual([["T-02", b]]);
    // Merged twice over: still found.
    await change({ op: "merge", from: ["T-02"], into: "T-01" });
    await change({ op: "merge", from: ["T-01"], into: "T-03" });
    expect(await shown()).toEqual([["T-03", b]]);
    await pin("T-03", a);
    expect(await shown()).toEqual([["T-03", a]]);
    await pin("T-03", "");
    expect(await shown()).toEqual([]);
  });

  it("show the target's own card though the merged one was pinned later", async () => {
    const { app, change, pin, shown } = await board(2);
    const a = app.chart("a"), b = app.chart("b");
    await pin("T-01", a);
    await pin("T-02", b);
    await change({ op: "merge", from: ["T-02"], into: "T-01" });
    expect(await shown()).toEqual([["T-01", a]]);
  });

  it("are not written by a read-only bot", async () => {
    const { app, pin, shown } = await board(1);
    (app.host as { readOnly: boolean }).readOnly = true;
    await pin("T-01", app.chart());
    expect(await shown()).toEqual([]);
  });
});
