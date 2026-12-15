import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { desktop, tempDir } from "../helpers";
import {
  addStep, answerQuestion, askQuestion, attachReport, createTicket, fromLegacy, listTickets, readReport, setTopic,
} from "../../builtin-plugins/botling.tickets/src/store";

// Each research ticket lives in its own `.bot/tickets/T-xx/ticket.json`; `.bot/tickets.json` keeps only the topic rules.
vi.mock("node:fs", async original => ({ ...await original<typeof fs>() }));
afterEach(() => { vi.restoreAllMocks(); });

const cli = join(desktop, "out", "builtin-plugins", "botling.tickets", "bin", "ticket.mjs");
const exec = promisify(execFile);
const ticket = (text = "為什麼 SPD 的結果不同？", parentId: string | null = null) => ({
  requestId: randomUUID(), text, type: "不懂的問題" as const, parentId,
});
const ask = (id: string, text = "那現在還差哪裡？") => ({ requestId: randomUUID(), text, id });
const at = "2026-12-12T00:01:00.000Z";
/** A ticket as the format before one ticket was one report stored it (a one-file store, or a version 1 ticket file). */
const stored = (id: string, values: object = {}) => ({
  id, requestId: randomUUID(), text: `問題 ${id}`, type: "不懂的問題", parentId: null, judgement: false, topic: "待歸類",
  state: "待審視", steps: [], assigned: null, reportPath: null, delivery: "sent", deliveryVersion: 1, createdAt: at, updatedAt: at,
  ...values,
});
/** How the store reads such a ticket now. */
const current = (row: object) => fromLegacy(row as Parameters<typeof fromLegacy>[0]);
const index = (folder: string) => join(folder, ".bot", "tickets.json");
const ticketFile = (folder: string, id: string) => join(folder, ".bot", "tickets", id, "ticket.json");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const backups = (folder: string) => readdirSync(join(folder, ".bot")).filter(name => name.startsWith("tickets-backup")).sort();
/** Report sections with the longest legal ids and titles, `n` of them, their text varied by `version`. */
const sectionId = (n: number) => "s" + String(n).padStart(63, "0");
const longReport = (count: number, version = 0) => Array.from({ length: count }, (_, n) =>
  `<section id="${sectionId(n)}"><h2>${"題".repeat(120)}</h2><p>${version}</p></section>`).join("");

/** A project still on the one-file store: every ticket inside `.bot/tickets.json`. */
function oneFileProject(name: string, tickets: object[], topics?: object[]) {
  const folder = tempDir(name);
  mkdirSync(join(folder, ".bot", "tickets"), { recursive: true });
  const text = JSON.stringify({ version: 1, tickets, ...(topics ? { topics } : {}) }, null, 2) + "\n";
  writeFileSync(index(folder), text);
  return { folder, text };
}

it("takes questions on every ticket after the project's tickets pass 512 KiB in total", async () => {
  const folder = tempDir("ticket-files-total");
  const words = "問".repeat(4000);
  for (let n = 0; n < 50; n++) await createTicket(folder, ticket(words));
  const sizes = Array.from({ length: 50 }, (_, n) => fs.statSync(ticketFile(folder, `T-${String(n + 1).padStart(2, "0")}`)).size);
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBeGreaterThan(512 * 1024);
  for (const id of ["T-01", "T-50"]) await expect(askQuestion(folder, ask(id, words))).resolves.toMatchObject({ id });
  await expect(createTicket(folder, ticket(words))).resolves.toMatchObject({ id: "T-51" });
  const rows = listTickets(folder);
  expect(rows.map(row => row.id)).toEqual(Array.from({ length: 51 }, (_, n) => `T-${String(n + 1).padStart(2, "0")}`));
  expect(rows[49]?.questions).toMatchObject([{ text: words, answer: null }]);
  // The project file holds no ticket data, so it does not grow with the tickets.
  expect(readJson(index(folder))).toEqual({ version: 2 });
}, 60_000);

it("fits a ticket's largest legal CJK questions and answers, so only the question count limits it", async () => {
  const folder = tempDir("ticket-files-cjk");
  const words = "問".repeat(4000);
  const created = await createTicket(folder, ticket(words));
  for (let n = 0; n < 99; n++) await askQuestion(folder, ask(created.id, words));
  await expect(askQuestion(folder, ask(created.id, words))).rejects.toThrow(/已有 100 題/);
  writeFileSync(join(folder, ".bot", "tickets", created.id, "report.html"), longReport(60));
  await attachReport(folder, created.id);
  const cites = Array.from({ length: 10 }, (_, n) => sectionId(n));
  for (let q = 1; q <= 100; q++) await answerQuestion(folder, created.id, { q, text: "答".repeat(120), cites });
  const [row] = listTickets(folder);
  expect([row?.answer, ...row!.questions.map(question => question.answer)].every(answer => answer?.cites.length === 10)).toBe(true);
}, 120_000);

it("refuses, in Traditional Chinese, a question that would take one ticket past 2 MiB, and keeps room for every open answer", async () => {
  const folder = tempDir("ticket-files-full");
  // A lone surrogate is JSON-escaped to six bytes, the most any legal character costs on disk.
  const words = "\ud800".repeat(4000);
  const created = await createTicket(folder, ticket(words));
  const other = await createTicket(folder, ticket());
  let count = 0, refusal = "";
  for (; count < 99; count++) {
    try { await askQuestion(folder, ask(created.id, words)); }
    catch (error) { refusal = (error as Error).message; break; }
  }
  expect(count).toBeGreaterThan(40);
  expect(count).toBeLessThan(99);
  expect(refusal).toMatch(/^T-01 .*2 MiB 上限.*存不下這一題/);
  expect(refusal).not.toMatch(/512/);
  // Another ticket in the same project still takes questions.
  await expect(askQuestion(folder, ask(other.id, words))).resolves.toMatchObject({ id: other.id });
  // The worst sections the ticket keeps: 100 (60 in the report, 40 removed), 120-character titles that cost six bytes a
  // character on disk (`&#1;` is stored as \u0001), 20 revisions each. Then every stored question still takes the largest
  // legal answer, and the ticket still takes 40 of the longest steps and an assignment.
  const report = join(folder, ".bot", "tickets", created.id, "report.html");
  const title = "&#1;".repeat(120);
  const worst = (from: number, version: number) => Array.from({ length: 60 }, (_, n) =>
    `<section id="${sectionId(from + n)}"><h2>${title}</h2><p>${version}</p></section>`).join("");
  for (let q = 1; q <= 39; q++) {
    writeFileSync(report, worst(q < 20 ? 0 : 40, q));
    await attachReport(folder, created.id, { q });
  }
  const kept = listTickets(folder)[0]!.sections;
  expect(kept).toHaveLength(100);
  expect(kept.filter(section => section.hash === null)).toHaveLength(40);
  expect(kept.every(section => section.log.length === 20 && section.title === "\u0001".repeat(120))).toBe(true);
  const cites = Array.from({ length: 10 }, (_, n) => sectionId(40 + n));
  for (let q = 1; q <= count + 1; q++) await answerQuestion(folder, created.id, { q, text: "\ud800".repeat(120), cites });
  for (let step = 1; step <= 40; step++) await addStep(folder, created.id, `${step}/40`, "\ud800".repeat(400));
  await addStep(folder, created.id, "40/40", "\ud800".repeat(400), { assigned: { worker: "w".repeat(100), taskId: "t".repeat(100) } });
  expect(fs.statSync(ticketFile(folder, created.id)).size).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(listTickets(folder)[0]?.questions.every(question => question.answer?.cites.length === 10)).toBe(true);
}, 120_000);

it("moves a one-file store into per-ticket files on the first change, keeps the old file, and continues the ids", async () => {
  const one = stored("T-01", { reviews: [{ requestId: randomUUID(), text: "走 A", at, delivery: "sent", deliveryVersion: 1,
    stage: "done", from: "待審視", to: "已解", answer: "好", added: ["s1"], changed: [], updatedAt: at }] });
  const two = stored("T-02", { parentId: "T-01", judgement: true, state: "已解" });
  const rules = [{ name: "輸入品質", keywords: ["Calibration"] }];
  const { folder, text } = oneFileProject("ticket-files-move", [one, two], rules);
  // Reading changes nothing on disk; the old reply is the ticket's second question, its answer citing what it added.
  expect(listTickets(folder)).toEqual([current(one), current(two)]);
  expect(current(one).questions).toEqual([{ requestId: expect.any(String), text: "走 A", at, delivery: "sent", deliveryVersion: 1,
    answer: { text: "好", at, cites: [{ section: "s1", rev: 1 }] } }]);
  expect(readFileSync(index(folder), "utf8")).toBe(text);
  expect(existsSync(ticketFile(folder, "T-01"))).toBe(false);

  const created = await createTicket(folder, ticket("Does calibration help?"));
  expect(created).toMatchObject({ id: "T-03", topic: "輸入品質" });
  expect(readJson(ticketFile(folder, "T-01"))).toEqual({ version: 2, ticket: current(one) });
  expect(readJson(ticketFile(folder, "T-02"))).toEqual({ version: 2, ticket: current(two) });
  expect(readJson(index(folder))).toEqual({ version: 2, topics: rules });
  expect(backups(folder)).toEqual(["tickets-backup.json"]);
  expect(readFileSync(join(folder, ".bot", "tickets-backup.json"), "utf8")).toBe(text);
  expect(listTickets(folder)).toEqual([current(one), current(two), created]);

  // Later changes write only their own ticket and leave the backup alone.
  await addStep(folder, "T-01", "1/2", "Later step");
  expect(backups(folder)).toEqual(["tickets-backup.json"]);
  expect(readJson(ticketFile(folder, "T-02"))).toEqual({ version: 2, ticket: current(two) });
  expect(readReport(folder, "T-01")).toBeNull();
});

it("reads a version 1 ticket file as one report, and rewrites it only on its first change after keeping it once as ticket.v1.json", async () => {
  const folder = tempDir("ticket-files-v1");
  const review = (values: object) => ({ requestId: randomUUID(), text: "走 A", at, delivery: "sent", deliveryVersion: 1,
    stage: "done", from: "待審視", to: "待審視", answer: "答".repeat(600), added: ["s1"], changed: ["s2", "s1"], updatedAt: at, ...values });
  const later = "2026-12-12T00:05:00.000Z";
  const one = stored("T-01", {
    steps: [{ step: "1/2", note: "With the reply", at }, { step: "2/2", note: "After it", at: later }],
    reviews: [review({}), review({ at: later, updatedAt: later, stage: "working", answer: null, added: [], changed: [], text: "還有？" })],
    state: "執行中",
  });
  const two = stored("T-02", { parentId: "T-01", judgement: true, state: "已解" });
  const raw = (row: object) => JSON.stringify({ version: 1, ticket: row }, null, 2) + "\n";
  for (const row of [one, two]) {
    mkdirSync(join(folder, ".bot", "tickets", row.id), { recursive: true });
    writeFileSync(ticketFile(folder, row.id), raw(row));
  }
  const dir = join(folder, ".bot", "tickets", "T-01");
  const files = () => readdirSync(dir).sort();
  // A longer answer from before is kept as written; a reply still open is an open question; each step goes to the
  // question asked last before it.
  const [read] = listTickets(folder);
  expect(read).toEqual(current(one));
  expect(read).toMatchObject({
    answer: { text: null, at, cites: [] }, solvedAt: null, sections: [],
    steps: [{ note: "With the reply", q: 2 }, { note: "After it", q: 3 }],
    questions: [{ answer: { text: "答".repeat(600), cites: [{ section: "s1", rev: 1 }, { section: "s2", rev: 1 }] } }, { text: "還有？", answer: null }],
  });
  expect(readFileSync(ticketFile(folder, "T-01"), "utf8")).toBe(raw(one));
  expect(files()).toEqual(["ticket.json"]);

  await setTopic(folder, "T-01", "實驗設計");
  expect(files()).toEqual(["ticket.json", "ticket.v1.json"]);
  expect(readFileSync(join(dir, "ticket.v1.json"), "utf8")).toBe(raw(one));
  expect(readJson(ticketFile(folder, "T-01"))).toEqual({ version: 2, ticket: { ...current(one), topic: "實驗設計", updatedAt: expect.any(String) } });
  // Only the ticket that changed is rewritten.
  expect(readFileSync(ticketFile(folder, "T-02"), "utf8")).toBe(raw(two));
  await addStep(folder, "T-01", "1/1", "Again");
  expect(files()).toEqual(["ticket.json", "ticket.v1.json"]);

  // The old file copied back: the same text is not kept twice; another text gets its own backup, never replacing the first.
  writeFileSync(ticketFile(folder, "T-01"), raw(one));
  await setTopic(folder, "T-01", "再一次");
  expect(files()).toEqual(["ticket.json", "ticket.v1.json"]);
  const older = { ...one, text: "older" };
  writeFileSync(ticketFile(folder, "T-01"), raw(older));
  await askQuestion(folder, ask("T-01"));
  expect(files()).toEqual(["ticket.json", "ticket.v1-2.json", "ticket.v1.json"]);
  expect(readFileSync(join(dir, "ticket.v1.json"), "utf8")).toBe(raw(one));
  expect(readFileSync(join(dir, "ticket.v1-2.json"), "utf8")).toBe(raw(older));
  // A build from before reads only version 1 and refuses the new file instead of writing over it.
  expect(readJson(ticketFile(folder, "T-01")).version).toBe(2);
  expect(listTickets(folder)[0]).toMatchObject({ text: "older", questions: [{}, {}, { text: "那現在還差哪裡？" }] });
});

it("reads a version 1 ticket with the 100 replies the format before allowed, answers the last, and takes no new question", async () => {
  const folder = tempDir("ticket-files-100-replies");
  const reply = (done: boolean) => ({ requestId: randomUUID(), text: "走 A", at, delivery: "sent", deliveryVersion: 1,
    stage: done ? "done" : "sent", from: "待審視", to: null, answer: done ? "好" : null, added: [], changed: [], updatedAt: at });
  const write = (id: string, row: object) => {
    mkdirSync(join(folder, ".bot", "tickets", id), { recursive: true });
    writeFileSync(ticketFile(folder, id), JSON.stringify({ version: 1, ticket: row }));
  };
  write("T-01", stored("T-01", { state: "執行中", reviews: [...Array.from({ length: 99 }, () => reply(true)), reply(false)] }));
  expect(listTickets(folder)[0]?.questions).toHaveLength(100);
  await expect(askQuestion(folder, ask("T-01"))).rejects.toThrow(/T-01 已有 100 題/);
  await answerQuestion(folder, "T-01", { text: "最後一題" });
  await addStep(folder, "T-01", "1/1", "On Q101", { q: 101 });
  expect(() => addStep(folder, "T-01", "1/1", "No Q102", { q: 102 })).toThrow();
  expect(readJson(ticketFile(folder, "T-01")).version).toBe(2);
  expect(listTickets(folder)[0]).toMatchObject({ steps: [{ note: "On Q101", q: 101 }] });
  expect(listTickets(folder)[0]?.questions[99]?.answer?.text).toBe("最後一題");
  // More replies than the format before allowed is not a ticket it wrote.
  write("T-02", stored("T-02", { reviews: Array.from({ length: 101 }, () => reply(true)) }));
  expect(() => listTickets(folder)).toThrow(/T-02\/ticket\.json is invalid/);
});

it("records a converted ticket's first report naming no question, and a new ticket's first sections with their question", async () => {
  const folder = tempDir("ticket-files-untracked");
  const dir = join(folder, ".bot", "tickets", "T-01");
  mkdirSync(dir, { recursive: true });
  writeFileSync(ticketFile(folder, "T-01"), JSON.stringify({ version: 1, ticket: stored("T-01", { reportPath: ".bot/tickets/T-01/report.html" }) }));
  const old = '<section id="s1"><h2>Old</h2><p>Before sections were tracked</p></section>';
  writeFileSync(join(dir, "report.html"), old);
  expect(listTickets(folder)[0]).toMatchObject({ untracked: true, sections: [] });
  await attachReport(folder, "T-01");
  // What the report held already gets no 「Qn 新增」; what comes later names its question.
  expect(listTickets(folder)[0]?.sections).toMatchObject([{ id: "s1", rev: 1, log: [{ rev: 1, q: null }] }]);
  expect(readJson(ticketFile(folder, "T-01")).ticket).not.toHaveProperty("untracked");
  await askQuestion(folder, ask("T-01"));
  writeFileSync(join(dir, "report.html"), old + '<section id="s2"><h2>New</h2></section>');
  await attachReport(folder, "T-01");
  expect(listTickets(folder)[0]?.sections.map(section => section.log)).toEqual([[{ rev: 1, q: null }], [{ rev: 1, q: 2 }]]);

  // A new ticket whose first report has no section yet is tracked from the start.
  const fresh = await createTicket(folder, ticket());
  const report = join(folder, ".bot", "tickets", fresh.id, "report.html");
  writeFileSync(report, "<h1>Plan</h1>");
  await attachReport(folder, fresh.id);
  writeFileSync(report, '<h1>Plan</h1><section id="s1"><h2>First</h2></section>');
  await attachReport(folder, fresh.id);
  expect(listTickets(folder)[1]?.sections).toMatchObject([{ id: "s1", log: [{ rev: 1, q: 1 }] }]);
});

it("resumes a move cut short at any point, and a reader sees the one-file store until it is done", async () => {
  const tickets = [stored("T-01"), stored("T-02"), stored("T-03", { parentId: "T-01" })];
  const { folder, text } = oneFileProject("ticket-files-resume", tickets);
  const rename = fs.renameSync;
  const cut = (target: (to: string) => boolean) => vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (target(String(to))) throw Object.assign(new Error("simulated crash"), { code: "EIO" });
    return rename(from, to);
  });

  // Cut after the first ticket file landed.
  cut(to => to === ticketFile(folder, "T-02"));
  await expect(addStep(folder, "T-02", "1/2", "Lost")).rejects.toThrow(/simulated crash/);
  vi.restoreAllMocks();
  expect(existsSync(ticketFile(folder, "T-01"))).toBe(true);
  expect(existsSync(ticketFile(folder, "T-02"))).toBe(false);
  expect(readFileSync(index(folder), "utf8")).toBe(text);
  // The backup comes after every ticket file, just before the project file is replaced.
  expect(backups(folder)).toEqual([]);
  expect(listTickets(folder)).toEqual(tickets.map(current));

  // Cut at the commit: every ticket file and the backup are written, the project file is not replaced.
  cut(to => to === index(folder));
  await expect(addStep(folder, "T-02", "1/2", "Lost")).rejects.toThrow(/simulated crash/);
  vi.restoreAllMocks();
  expect(tickets.every(row => existsSync(ticketFile(folder, row.id)))).toBe(true);
  expect(readFileSync(index(folder), "utf8")).toBe(text);
  expect(listTickets(folder)).toEqual(tickets.map(current));

  await addStep(folder, "T-02", "1/2", "Kept");
  expect(readJson(index(folder))).toEqual({ version: 2 });
  expect(backups(folder)).toEqual(["tickets-backup.json"]);
  expect(readFileSync(join(folder, ".bot", "tickets-backup.json"), "utf8")).toBe(text);
  const rows = listTickets(folder);
  expect(rows.map(row => row.id)).toEqual(["T-01", "T-02", "T-03"]);
  expect(rows[1]?.steps).toMatchObject([{ step: "1/2", note: "Kept" }]);
  expect(rows[0]).toEqual(current(tickets[0]!));
  await expect(createTicket(folder, ticket())).resolves.toMatchObject({ id: "T-04" });
});

it("never overwrites a ticket file or a different backup when a one-file store appears again", async () => {
  const { folder } = oneFileProject("ticket-files-again", [stored("T-01"), stored("T-02")]);
  await addStep(folder, "T-01", "1/2", "Newer");
  // A restored copy of the old file: T-01's newer file wins, the restored text is kept in a second backup.
  const restored = { version: 1, tickets: [stored("T-01", { text: "older" }), stored("T-02"), stored("T-03")] };
  const restoredText = JSON.stringify(restored);
  writeFileSync(index(folder), restoredText);
  await setTopic(folder, "T-03", "新主題");
  expect(backups(folder)).toEqual(["tickets-backup-2.json", "tickets-backup.json"]);
  expect(readFileSync(join(folder, ".bot", "tickets-backup-2.json"), "utf8")).toBe(restoredText);
  const rows = listTickets(folder);
  expect(rows.map(row => [row.id, row.text, row.topic])).toEqual([
    ["T-01", "問題 T-01", "待歸類"], ["T-02", "問題 T-02", "待歸類"], ["T-03", "問題 T-03", "新主題"],
  ]);
  expect(rows[0]?.steps).toMatchObject([{ note: "Newer" }]);
});

it("refuses a corrupt or invalid one-file store and leaves it and the ticket folder as they were", async () => {
  const duplicate = stored("T-01");
  const cases = [
    "{ corrupt",
    JSON.stringify({ version: 1, tickets: [duplicate, { ...stored("T-02"), requestId: duplicate.requestId }] }),
    JSON.stringify({ version: 1, tickets: [stored("T-01", { extra: true })] }),
    JSON.stringify({ version: 3, tickets: [] }),
  ];
  for (const text of cases) {
    const folder = tempDir("ticket-files-corrupt");
    mkdirSync(join(folder, ".bot"), { recursive: true });
    writeFileSync(index(folder), text);
    expect(() => listTickets(folder)).toThrow(/tickets\.json is invalid/);
    await expect(createTicket(folder, ticket())).rejects.toThrow(/tickets\.json is invalid/);
    await expect(exec(process.execPath, [cli, "--project", folder, "step", "T-01", "1/2", "x"])).rejects.toThrow(/invalid/);
    expect(readFileSync(index(folder), "utf8")).toBe(text);
    expect(existsSync(join(folder, ".bot", "tickets"))).toBe(false);
    expect(backups(folder)).toEqual([]);
  }
});

it("moves the store once and loses no change when CLI writers and the app write at the same time", async () => {
  const { folder, text } = oneFileProject("ticket-files-race", [stored("T-01"), stored("T-02")]);
  const command = (...args: string[]) => exec(process.execPath, [cli, "--project", folder, ...args]);
  await Promise.all([
    command("step", "T-01", "1/3", "First"),
    command("step", "T-02", "1/3", "Assigned", "--worker", "Codex", "--task-id", "job-02"),
    command("step", "T-02", "2/3", "Second"),
    command("list"),
    createTicket(folder, ticket("A new one")),
    askQuestion(folder, ask("T-01", "走 B")),
    command("answer", "T-02", "--q", "1", "改答"),
  ]);
  const rows = listTickets(folder);
  expect(rows.map(row => row.id)).toEqual(["T-01", "T-02", "T-03"]);
  expect(rows[0]).toMatchObject({ steps: [{ note: "First" }], questions: [{ text: "走 B" }] });
  expect(rows[1]).toMatchObject({ assigned: { taskId: "job-02" }, answer: { text: "改答" } });
  expect(rows[1]?.steps.map(step => step.note).sort()).toEqual(["Assigned", "Second"]);
  expect(backups(folder)).toEqual(["tickets-backup.json"]);
  expect(readFileSync(join(folder, ".bot", "tickets-backup.json"), "utf8")).toBe(text);
  expect(existsSync(join(folder, ".bot", "tickets.json.lock"))).toBe(false);
});

it("refuses a ticket file that is invalid, names another ticket, escapes by symlink or is a FIFO, without blocking", async () => {
  const folder = tempDir("ticket-files-unsafe");
  const outside = tempDir("ticket-files-outside");
  await createTicket(folder, ticket());
  const two = await createTicket(folder, ticket());
  const path = ticketFile(folder, two.id);
  const good = readFileSync(path, "utf8");
  const list = () => exec(process.execPath, [cli, "--project", folder, "list"], { timeout: 3000 });

  writeFileSync(path, "{ corrupt");
  expect(() => listTickets(folder)).toThrow(/T-02\/ticket\.json is invalid/);
  // A change to another ticket goes ahead; a new ticket needs every ticket and is refused, leaving the file as it was.
  await expect(addStep(folder, "T-01", "1/2", "Unaffected")).resolves.toMatchObject({ id: "T-01" });
  await expect(createTicket(folder, ticket())).rejects.toThrow(/T-02\/ticket\.json is invalid/);
  expect(readFileSync(path, "utf8")).toBe("{ corrupt");

  writeFileSync(path, good.replace(/"id": "T-02"/, '"id": "T-01"'));
  expect(() => listTickets(folder)).toThrow(/T-02\/ticket\.json is invalid/);
  // A version 1 file naming another ticket too: a change to T-02 must never write T-01's file.
  const first = readFileSync(ticketFile(folder, "T-01"), "utf8");
  writeFileSync(path, JSON.stringify({ version: 1, ticket: stored("T-01") }));
  expect(() => listTickets(folder)).toThrow(/T-02\/ticket\.json is invalid/);
  await expect(setTopic(folder, "T-02", "外面")).rejects.toThrow(/T-02\/ticket\.json is invalid/);
  expect(readFileSync(ticketFile(folder, "T-01"), "utf8")).toBe(first);

  writeFileSync(join(outside, "ticket.json"), good);
  unlinkSync(path);
  symlinkSync(join(outside, "ticket.json"), path);
  await expect(list()).rejects.toThrow();
  expect(() => listTickets(folder)).toThrow();
  unlinkSync(path);
  expect(spawnSync("mkfifo", [path]).status).toBe(0);
  await expect(list()).rejects.toThrow(/not a regular file/);
  unlinkSync(path);
  writeFileSync(path, good);
  expect(listTickets(folder).map(row => row.id)).toEqual(["T-01", "T-02"]);

  // A ticket folder replaced by a symlink to another real folder is refused too.
  const dir = join(folder, ".bot", "tickets", "T-02");
  fs.renameSync(dir, join(outside, "T-02"));
  symlinkSync(join(outside, "T-02"), dir);
  expect(() => listTickets(folder)).toThrow(/real ticket directory/);
  await expect(setTopic(folder, "T-02", "外面")).rejects.toThrow(/real ticket directory/);
  expect(readJson(join(outside, "T-02", "ticket.json")).ticket.topic).toBe("待歸類");
});

it("refuses a change that takes a ticket's file past 2 MiB, a file over the cap, and a file that grows while it is read", async () => {
  const folder = tempDir("ticket-files-cap");
  const created = await createTicket(folder, ticket());
  const path = ticketFile(folder, created.id);
  const limit = 2 * 1024 * 1024;
  const base = readJson(path).ticket;
  const question = (text: string) => ({ requestId: randomUUID(), text, at, delivery: "sent", deliveryVersion: 1,
    answer: { text: "好", at, cites: [] } });
  const size = (row: object) => Buffer.byteLength(JSON.stringify({ version: 2, ticket: row }, null, 2) + "\n");
  // Written by hand to land just under the cap: lone surrogates cost six bytes each on disk.
  const questions: object[] = [];
  while (size({ ...base, questions: [...questions, question("\ud800".repeat(4000))] }) < limit - 1000) questions.push(question("\ud800".repeat(4000)));
  const rest = size({ ...base, questions: [...questions, question("x")] });
  questions.push(question("x" + "\ud800".repeat(Math.floor((limit - 1000 - rest) / 6))));
  const full = { ...base, questions };
  const text = JSON.stringify({ version: 2, ticket: full }, null, 2) + "\n";
  expect(Buffer.byteLength(text)).toBeGreaterThan(limit - 1006);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(limit - 1000);
  writeFileSync(path, text);
  expect(listTickets(folder)[0]?.questions).toHaveLength(questions.length);
  await expect(addStep(folder, created.id, "1/2", "\ud800".repeat(400))).rejects.toThrow(/^T-01 .*2 MiB 上限，存不下這次變更/);
  expect(readFileSync(path, "utf8")).toBe(text);

  writeFileSync(path, text.replace(/\n$/, " ".repeat(2000) + "\n"));
  expect(() => listTickets(folder)).toThrow(/size limit/);
  writeFileSync(path, text);

  const fstat = fs.fstatSync;
  vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number) => {
    const stat = fstat(fd);
    Object.defineProperty(stat, "size", { value: stat.size - 1 });
    return stat;
  }) as typeof fs.fstatSync);
  expect(() => listTickets(folder)).toThrow(/changed during read/);
}, 60_000);

it("moves a one-file store only while it holds the project lock", async () => {
  const { folder } = oneFileProject("ticket-files-locked", [stored("T-01"), stored("T-02")]);
  const lock = join(folder, ".bot", "tickets.json.lock");
  const rename = fs.renameSync, held: [string, boolean][] = [];
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    held.push([String(to).slice(folder.length), existsSync(lock)]);
    return rename(from, to);
  });
  await addStep(folder, "T-01", "1/2", "Locked");
  vi.restoreAllMocks();
  // Two ticket files, the backup, the project file and T-01's step: every one written under the lock.
  expect(held.map(([path]) => path)).toEqual([
    "/.bot/tickets/T-01/ticket.json", "/.bot/tickets/T-02/ticket.json", "/.bot/tickets-backup.json", "/.bot/tickets.json",
    "/.bot/tickets/T-01/ticket.json",
  ]);
  expect(held.every(([, locked]) => locked)).toBe(true);
});

it("lists ticket folders in number order and skips names that are not ticket ids", async () => {
  const folder = tempDir("ticket-files-names");
  const write = (row: { id: string }) => {
    mkdirSync(join(folder, ".bot", "tickets", row.id), { recursive: true });
    writeFileSync(ticketFile(folder, row.id), JSON.stringify({ version: 1, ticket: row }));
  };
  // T-100 sorts before T-99 as text; its parent must still come first.
  const parent = stored("T-99"), child = stored("T-100", { parentId: "T-99" });
  write(parent);
  write(child);
  writeFileSync(join(folder, ".bot", "tickets", ".DS_Store"), "Finder");
  mkdirSync(join(folder, ".bot", "tickets", "notes"));
  expect(listTickets(folder)).toEqual([current(parent), current(child)]);
  await expect(createTicket(folder, ticket())).resolves.toMatchObject({ id: "T-101" });
});

it("refuses a folder under a ticket file's name, and a ticket file swapped or a ticket folder swapped by a symlink while it is read or written", async () => {
  const folder = tempDir("ticket-files-swap");
  const outside = tempDir("ticket-files-swap-outside");
  await createTicket(folder, ticket());
  const two = await createTicket(folder, ticket());
  const path = ticketFile(folder, two.id), dir = join(folder, ".bot", "tickets", two.id);
  const good = readFileSync(path, "utf8");
  const elsewhere = good.replace('"topic": "待歸類"', '"topic": "外面"');

  unlinkSync(path);
  mkdirSync(path);
  expect(() => listTickets(folder)).toThrow(/not a regular file/);
  fs.rmdirSync(path);
  writeFileSync(path, good);

  const open = fs.openSync;
  // Runs `swap` once, just before (or just after) the first open of a matching path.
  const onOpen = (match: (path: string) => boolean, swap: () => void, after = false) => vi.spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
    if (!match(String(file))) return (open as (...args: unknown[]) => number)(file, ...rest);
    vi.restoreAllMocks();
    if (!after) swap();
    const fd = (open as (...args: unknown[]) => number)(file, ...rest);
    if (after) swap();
    return fd;
  }) as typeof fs.openSync);

  // The file at the path is replaced between the open and the check: the opened node is not the one named.
  onOpen(file => file === path, () => {
    writeFileSync(join(dir, "other.json"), elsewhere);
    fs.renameSync(join(dir, "other.json"), path);
  }, true);
  expect(() => listTickets(folder)).toThrow(/changed during open/);
  writeFileSync(path, good);

  // The ticket folder becomes a symlink to a folder outside while its file is opened for reading.
  const away = join(outside, "read");
  mkdirSync(away);
  writeFileSync(join(away, "ticket.json"), elsewhere);
  onOpen(file => file === path, () => { fs.renameSync(dir, join(outside, "moved")); symlinkSync(away, dir); });
  expect(() => listTickets(folder)).toThrow(/directory changed|real ticket directory/);
  unlinkSync(dir);
  fs.renameSync(join(outside, "moved"), dir);

  // The same swap while the new file is staged: the outside file is never written.
  const target = join(outside, "write");
  mkdirSync(target);
  writeFileSync(join(target, "ticket.json"), good);
  onOpen(file => file.startsWith(join(dir, ".ticket.json.")), () => { fs.renameSync(dir, join(outside, "moved")); symlinkSync(target, dir); });
  await expect(setTopic(folder, two.id, "改")).rejects.toThrow(/directory changed|real ticket directory|staging/);
  expect(readFileSync(join(target, "ticket.json"), "utf8")).toBe(good);
  expect(readdirSync(target)).toEqual(["ticket.json"]);
});

it("leaves a one-file store in place when its tickets clash with ticket files already there", async () => {
  const { folder, text } = oneFileProject("ticket-files-clash", [stored("T-01"), stored("T-02")]);
  // A ticket file left from elsewhere reuses T-01's request id: the whole set would be invalid after the move.
  const stray = stored("T-03", { requestId: JSON.parse(text).tickets[0].requestId });
  mkdirSync(join(folder, ".bot", "tickets", "T-03"), { recursive: true });
  writeFileSync(ticketFile(folder, "T-03"), JSON.stringify({ version: 1, ticket: stray }));
  await expect(setTopic(folder, "T-02", "新主題")).rejects.toThrow(/ticket files are invalid/);
  expect(readFileSync(index(folder), "utf8")).toBe(text);
  expect(backups(folder)).toEqual([]);
  expect(listTickets(folder).map(row => [row.id, row.topic])).toEqual([["T-01", "待歸類"], ["T-02", "待歸類"]]);
});
