import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { desktop, tempDir } from "../helpers";
import {
  addStep, createReply, createTicket, listTickets, readReport, updateReview, updateState,
} from "../../builtin-plugins/botling.tickets/src/store";

// Each research ticket lives in its own `.bot/tickets/T-xx/ticket.json`; `.bot/tickets.json` keeps only the topic rules.
vi.mock("node:fs", async original => ({ ...await original<typeof fs>() }));
afterEach(() => { vi.restoreAllMocks(); });

const cli = join(desktop, "out", "builtin-plugins", "botling.tickets", "bin", "ticket.mjs");
const exec = promisify(execFile);
const ticket = (text = "為什麼 SPD 的結果不同？", parentId: string | null = null) => ({
  requestId: randomUUID(), text, type: "不懂的問題" as const, parentId, judgement: false,
});
const at = "2026-12-12T00:01:00.000Z";
const stored = (id: string, values: object = {}) => ({
  id, requestId: randomUUID(), text: `問題 ${id}`, type: "不懂的問題", parentId: null, judgement: false, topic: "待歸類",
  state: "待審視", steps: [], assigned: null, reportPath: null, delivery: "sent", deliveryVersion: 1, createdAt: at, updatedAt: at,
  ...values,
});
const index = (folder: string) => join(folder, ".bot", "tickets.json");
const ticketFile = (folder: string, id: string) => join(folder, ".bot", "tickets", id, "ticket.json");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const backups = (folder: string) => readdirSync(join(folder, ".bot")).filter(name => name.startsWith("tickets-backup")).sort();

/** A project still on the one-file store: every ticket inside `.bot/tickets.json`. */
function oneFileProject(name: string, tickets: object[], topics?: object[]) {
  const folder = tempDir(name);
  mkdirSync(join(folder, ".bot", "tickets"), { recursive: true });
  const text = JSON.stringify({ version: 1, tickets, ...(topics ? { topics } : {}) }, null, 2) + "\n";
  writeFileSync(index(folder), text);
  return { folder, text };
}

it("takes replies on every ticket after the project's tickets pass 512 KiB in total", async () => {
  const folder = tempDir("ticket-files-total");
  const words = "問".repeat(4000);
  for (let n = 0; n < 50; n++) await createTicket(folder, ticket(words));
  const sizes = Array.from({ length: 50 }, (_, n) => fs.statSync(ticketFile(folder, `T-${String(n + 1).padStart(2, "0")}`)).size);
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBeGreaterThan(512 * 1024);
  for (const id of ["T-01", "T-50"]) {
    await expect(createReply(folder, { requestId: randomUUID(), text: words, parentId: id })).resolves.toMatchObject({ id });
  }
  await expect(createTicket(folder, ticket(words))).resolves.toMatchObject({ id: "T-51" });
  const rows = listTickets(folder);
  expect(rows.map(row => row.id)).toEqual(Array.from({ length: 51 }, (_, n) => `T-${String(n + 1).padStart(2, "0")}`));
  expect(rows[49]?.reviews).toMatchObject([{ text: words, stage: "sent" }]);
  // The project file holds no ticket data, so it does not grow with the tickets.
  expect(readJson(index(folder))).toEqual({ version: 2 });
}, 60_000);

it("fits a ticket's largest legal CJK replies, so only the reply count limits it", async () => {
  const folder = tempDir("ticket-files-cjk");
  const words = "問".repeat(4000);
  const created = await createTicket(folder, ticket(words));
  for (let n = 0; n < 100; n++) await createReply(folder, { requestId: randomUUID(), text: words, parentId: created.id });
  await expect(createReply(folder, { requestId: randomUUID(), text: words, parentId: created.id })).rejects.toThrow(/100 則回覆/);
  const id = (n: number) => "s" + String(n).padStart(63, "0");
  const sections = Array.from({ length: 20 }, (_, n) => id(n));
  for (let reply = 1; reply <= 100; reply++) {
    await updateReview(folder, created.id, "done", { reply, answer: "答".repeat(600), added: sections.slice(0, 10), changed: sections.slice(10) });
  }
  expect(listTickets(folder)[0]?.reviews?.every(row => row.stage === "done")).toBe(true);
}, 120_000);

it("refuses, in Traditional Chinese, a reply that would take one ticket past 2 MiB, and keeps room for every open answer", async () => {
  const folder = tempDir("ticket-files-full");
  // A lone surrogate is JSON-escaped to six bytes, the most any legal character costs on disk.
  const words = "\ud800".repeat(4000);
  const created = await createTicket(folder, ticket(words));
  const other = await createTicket(folder, ticket());
  let count = 0, refusal = "";
  for (; count < 100; count++) {
    try { await createReply(folder, { requestId: randomUUID(), text: words, parentId: created.id }); }
    catch (error) { refusal = (error as Error).message; break; }
  }
  expect(count).toBeGreaterThan(40);
  expect(count).toBeLessThan(100);
  expect(refusal).toMatch(/^T-01 .*2 MiB 上限.*存不下這則回覆/);
  expect(refusal).not.toMatch(/512/);
  // Another ticket in the same project still takes replies.
  await expect(createReply(folder, { requestId: randomUUID(), text: words, parentId: other.id })).resolves.toMatchObject({ id: other.id });
  // Every stored reply still takes the largest legal answer, and the ticket still takes 40 of the longest steps.
  const sections = Array.from({ length: 20 }, (_, n) => "s" + String(n).padStart(63, "0"));
  for (let reply = 1; reply <= count; reply++) {
    await updateReview(folder, created.id, "done", { reply, answer: "\ud800".repeat(600), added: sections.slice(0, 10), changed: sections.slice(10) });
  }
  for (let step = 1; step <= 40; step++) await addStep(folder, created.id, `${step}/40`, "\ud800".repeat(400));
  await updateState(folder, created.id, "執行中", { worker: "w".repeat(100), taskId: "t".repeat(100) });
  expect(fs.statSync(ticketFile(folder, created.id)).size).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(listTickets(folder)[0]?.reviews?.every(row => row.stage === "done")).toBe(true);
}, 120_000);

it("moves a one-file store into per-ticket files on the first change, keeps the old file, and continues the ids", async () => {
  const one = stored("T-01", { reviews: [{ requestId: randomUUID(), text: "走 A", at, delivery: "sent", deliveryVersion: 1,
    stage: "done", from: "待審視", to: "已解", answer: "好", added: [], changed: [], updatedAt: at }] });
  const two = stored("T-02", { parentId: "T-01", judgement: true, state: "已解" });
  const rules = [{ name: "輸入品質", keywords: ["Calibration"] }];
  const { folder, text } = oneFileProject("ticket-files-move", [one, two], rules);
  // Reading changes nothing on disk.
  expect(listTickets(folder)).toEqual([one, two]);
  expect(readFileSync(index(folder), "utf8")).toBe(text);
  expect(existsSync(ticketFile(folder, "T-01"))).toBe(false);

  const created = await createTicket(folder, ticket("Does calibration help?"));
  expect(created).toMatchObject({ id: "T-03", topic: "輸入品質" });
  expect(readJson(ticketFile(folder, "T-01"))).toEqual({ version: 1, ticket: one });
  expect(readJson(ticketFile(folder, "T-02"))).toEqual({ version: 1, ticket: two });
  expect(readJson(index(folder))).toEqual({ version: 2, topics: rules });
  expect(backups(folder)).toEqual(["tickets-backup.json"]);
  expect(readFileSync(join(folder, ".bot", "tickets-backup.json"), "utf8")).toBe(text);
  expect(listTickets(folder)).toEqual([one, two, created]);

  // Later changes write only their own ticket and leave the backup alone.
  await addStep(folder, "T-01", "1/2", "Later step");
  expect(backups(folder)).toEqual(["tickets-backup.json"]);
  expect(readJson(ticketFile(folder, "T-02"))).toEqual({ version: 1, ticket: two });
  expect(readReport(folder, "T-01")).toBeNull();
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
  expect(listTickets(folder)).toEqual(tickets);

  // Cut at the commit: every ticket file and the backup are written, the project file is not replaced.
  cut(to => to === index(folder));
  await expect(addStep(folder, "T-02", "1/2", "Lost")).rejects.toThrow(/simulated crash/);
  vi.restoreAllMocks();
  expect(tickets.every(row => existsSync(ticketFile(folder, row.id)))).toBe(true);
  expect(readFileSync(index(folder), "utf8")).toBe(text);
  expect(listTickets(folder)).toEqual(tickets);

  await addStep(folder, "T-02", "1/2", "Kept");
  expect(readJson(index(folder))).toEqual({ version: 2 });
  expect(backups(folder)).toEqual(["tickets-backup.json"]);
  expect(readFileSync(join(folder, ".bot", "tickets-backup.json"), "utf8")).toBe(text);
  const rows = listTickets(folder);
  expect(rows.map(row => row.id)).toEqual(["T-01", "T-02", "T-03"]);
  expect(rows[1]?.steps).toMatchObject([{ step: "1/2", note: "Kept" }]);
  expect(rows[0]).toEqual(tickets[0]);
  await expect(createTicket(folder, ticket())).resolves.toMatchObject({ id: "T-04" });
});

it("never overwrites a ticket file or a different backup when a one-file store appears again", async () => {
  const { folder } = oneFileProject("ticket-files-again", [stored("T-01"), stored("T-02")]);
  await addStep(folder, "T-01", "1/2", "Newer");
  // A restored copy of the old file: T-01's newer file wins, the restored text is kept in a second backup.
  const restored = { version: 1, tickets: [stored("T-01", { text: "older" }), stored("T-02"), stored("T-03")] };
  const restoredText = JSON.stringify(restored);
  writeFileSync(index(folder), restoredText);
  await updateState(folder, "T-03", "已解");
  expect(backups(folder)).toEqual(["tickets-backup-2.json", "tickets-backup.json"]);
  expect(readFileSync(join(folder, ".bot", "tickets-backup-2.json"), "utf8")).toBe(restoredText);
  const rows = listTickets(folder);
  expect(rows.map(row => [row.id, row.state])).toEqual([["T-01", "待審視"], ["T-02", "待審視"], ["T-03", "已解"]]);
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
    command("state", "T-02", "執行中", "--worker", "Codex", "--task-id", "job-02"),
    command("step", "T-02", "2/3", "Second"),
    command("list"),
    createTicket(folder, ticket("A new one")),
    createReply(folder, { requestId: randomUUID(), text: "走 B", parentId: "T-01" }),
    command("state", "T-01", "執行中"),
  ]);
  const rows = listTickets(folder);
  expect(rows.map(row => row.id)).toEqual(["T-01", "T-02", "T-03"]);
  expect(rows[0]).toMatchObject({ state: "執行中", steps: [{ note: "First" }], reviews: [{ text: "走 B" }] });
  expect(rows[1]).toMatchObject({ state: "執行中", assigned: { taskId: "job-02" }, steps: [{ note: "Second" }] });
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
  await expect(updateState(folder, "T-02", "已解")).rejects.toThrow(/real ticket directory/);
  expect(readJson(join(outside, "T-02", "ticket.json")).ticket.state).toBe("規劃中");
});

it("refuses a change that takes a ticket's file past 2 MiB, a file over the cap, and a file that grows while it is read", async () => {
  const folder = tempDir("ticket-files-cap");
  const created = await createTicket(folder, ticket());
  const path = ticketFile(folder, created.id);
  const limit = 2 * 1024 * 1024;
  const base = readJson(path).ticket;
  const reply = (text: string) => ({ requestId: randomUUID(), text, at, delivery: "sent", deliveryVersion: 1, stage: "done",
    from: "規劃中", to: "規劃中", answer: "好", added: [], changed: [], updatedAt: at });
  const size = (row: object) => Buffer.byteLength(JSON.stringify({ version: 1, ticket: row }, null, 2) + "\n");
  // Written by hand to land just under the cap: lone surrogates cost six bytes each on disk.
  const reviews: object[] = [];
  while (size({ ...base, reviews: [...reviews, reply("\ud800".repeat(4000))] }) < limit - 1000) reviews.push(reply("\ud800".repeat(4000)));
  const rest = size({ ...base, reviews: [...reviews, reply("x")] });
  reviews.push(reply("x" + "\ud800".repeat(Math.floor((limit - 1000 - rest) / 6))));
  const full = { ...base, reviews };
  const text = JSON.stringify({ version: 1, ticket: full }, null, 2) + "\n";
  expect(Buffer.byteLength(text)).toBeGreaterThan(limit - 1006);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(limit - 1000);
  writeFileSync(path, text);
  expect(listTickets(folder)[0]?.reviews).toHaveLength(reviews.length);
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
  expect(listTickets(folder)).toEqual([parent, child]);
  await expect(createTicket(folder, ticket())).resolves.toMatchObject({ id: "T-101" });
});

it("refuses a folder under a ticket file's name, and a ticket file swapped or a ticket folder swapped by a symlink while it is read or written", async () => {
  const folder = tempDir("ticket-files-swap");
  const outside = tempDir("ticket-files-swap-outside");
  await createTicket(folder, ticket());
  const two = await createTicket(folder, ticket());
  const path = ticketFile(folder, two.id), dir = join(folder, ".bot", "tickets", two.id);
  const good = readFileSync(path, "utf8");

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
    writeFileSync(join(dir, "other.json"), good.replace("規劃中", "已解"));
    fs.renameSync(join(dir, "other.json"), path);
  }, true);
  expect(() => listTickets(folder)).toThrow(/changed during open/);
  writeFileSync(path, good);

  // The ticket folder becomes a symlink to a folder outside while its file is opened for reading.
  const away = join(outside, "read");
  mkdirSync(away);
  writeFileSync(join(away, "ticket.json"), good.replace("規劃中", "已解"));
  onOpen(file => file === path, () => { fs.renameSync(dir, join(outside, "moved")); symlinkSync(away, dir); });
  expect(() => listTickets(folder)).toThrow(/directory changed|real ticket directory/);
  unlinkSync(dir);
  fs.renameSync(join(outside, "moved"), dir);

  // The same swap while the new file is staged: the outside file is never written.
  const target = join(outside, "write");
  mkdirSync(target);
  writeFileSync(join(target, "ticket.json"), good);
  onOpen(file => file.startsWith(join(dir, ".ticket.json.")), () => { fs.renameSync(dir, join(outside, "moved")); symlinkSync(target, dir); });
  await expect(updateState(folder, two.id, "已解")).rejects.toThrow(/directory changed|real ticket directory|staging/);
  expect(readFileSync(join(target, "ticket.json"), "utf8")).toBe(good);
  expect(readdirSync(target)).toEqual(["ticket.json"]);
});

it("leaves a one-file store in place when its tickets clash with ticket files already there", async () => {
  const { folder, text } = oneFileProject("ticket-files-clash", [stored("T-01"), stored("T-02")]);
  // A ticket file left from elsewhere reuses T-01's request id: the whole set would be invalid after the move.
  const stray = stored("T-03", { requestId: JSON.parse(text).tickets[0].requestId });
  mkdirSync(join(folder, ".bot", "tickets", "T-03"), { recursive: true });
  writeFileSync(ticketFile(folder, "T-03"), JSON.stringify({ version: 1, ticket: stray }));
  await expect(updateState(folder, "T-02", "已解")).rejects.toThrow(/ticket files are invalid/);
  expect(readFileSync(index(folder), "utf8")).toBe(text);
  expect(backups(folder)).toEqual([]);
  expect(listTickets(folder).map(row => [row.id, row.state])).toEqual([["T-01", "待審視"], ["T-02", "待審視"]]);
});
