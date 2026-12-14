import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { CoreHarness, MAIN } from "../core-harness";
import { desktop, tempDir, until } from "../helpers";
import { saveProjectRow } from "../../src/core/projects";
import { projectProfile } from "../../src/core/store/workspace";
import { panelReportNavigation } from "../../src/main/card-page";
import { CardPages } from "../../src/main/card-pages";
import { RESEARCH_TICKETS_VIEW } from "../../src/contract/research-tickets";
import {
  attachReport, claimDelivery, createReply, createTicket, listTickets, readReport, setTopic, updateReview,
} from "../../builtin-plugins/botling.tickets/src/store";

const PLUGIN = "botling.tickets";
vi.mock("node:fs", async original => ({ ...await original<typeof fs>() }));

const PROJECT = "B0000000-0000-4000-8000-000000000001";
const built = join(desktop, "out", "builtin-plugins", PLUGIN);
const cli = join(built, "bin", "ticket.mjs");
const exec = promisify(execFile);
const ticket = (text = "為什麼 SPD 的結果不同？") => ({
  requestId: randomUUID(), text, type: "不懂的問題" as const, parentId: null, judgement: false,
});

let core: CoreHarness | undefined;
afterEach(async () => { vi.restoreAllMocks(); await core?.kill(); core = undefined; });

it("wakes the project coordinator from the shipped tab, hands off to Codex, and receives the user's own review words", async () => {
  const dir = tempDir("ticket-core");
  const folder = tempDir("ticket-project");
  const row = { id: PROJECT, folder, name: "Research", avatar: "triangle" };
  saveProjectRow(dir, row);
  const bot = projectProfile(dir, row);
  const stranger = { ...row, id: "B0000000-0000-4000-8000-000000000002",
    folder: tempDir("ticket-other-bot"), job: "Independent bot" };
  saveProjectRow(dir, stranger);
  mkdirSync(bot.storeDir, { recursive: true });
  writeFileSync(join(bot.storeDir, "bot.json"), JSON.stringify({ engine: "codex", heads: { engines: ["codex"], answerWith: "codex" } }));
  const log = join(dir, "codex-input");
  const gate = join(dir, "finish-worker");
  const judgeGate = join(dir, "finish-review");
  core = new CoreHarness(dir, {
    BOTLING_TEST_SEAL_KEY: "ticket-key", FAKE_CODEX_INPUT: log, FAKE_CODEX_WORKER_GATE: gate, FAKE_CODEX_TURN_GATE: judgeGate,
  });
  const app = core;
  const call = async (method: string, params: object = {}, botId = PROJECT) => (await app.call({
    type: "plugins.call", name: PLUGIN, method, from: "frame", params: { botId, ...params },
  })).result;
  await until(async () => (await app.call({ type: "plugins.list" })).plugins.some(
    (plugin: { name: string; hostState: string }) => plugin.name === PLUGIN && plugin.hostState === "running",
  ));
  await expect(call("submit", { submission: ticket() }, MAIN)).rejects.toThrow(/專案主 bot/);
  await expect(call("submit", { submission: ticket() }, stranger.id)).rejects.toThrow(/專案主 bot/);
  expect(existsSync(join(stranger.folder, ".bot", "tickets.json"))).toBe(false);
  const submission = ticket("/worker Examine the SPD baseline");
  const [first, repeated] = await Promise.all([call("submit", { submission }), call("submit", { submission })]);
  expect(first.id).toBe("T-01");
  expect(repeated.id).toBe(first.id);
  await until(async () => (await call("list"))[0]?.delivery === "sent");
  expect((await call("list"))).toMatchObject([{ id: "T-01", text: submission.text, delivery: "sent" }]);
  const logged = () => existsSync(log)
    ? readFileSync(log, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as { kind: string; text: string })
    : [];
  await until(() => logged().some(line => line.kind === "worker" && line.text.includes("Examine the SPD baseline")));
  expect(logged().filter(line => line.kind === "turn" && line.text.includes(submission.text))).toHaveLength(1);
  expect(logged().find(line => line.kind === "turn")?.text).toContain("〔研究工單 新工單 T-01〕");
  expect((await app.chat(PROJECT)).messages).not.toContainEqual(expect.objectContaining({ role: "user", text: submission.text }));

  await exec(process.execPath, [cli, "--project", folder, "state", "T-01", "待審視"]);
  // A reply is answered on T-01 itself: no child ticket, its own delivery, the same request deduplicated.
  const review = { requestId: randomUUID(), text: "走 A", parentId: "T-01" };
  const [replied, replayed] = await Promise.all([call("reply", { reply: review }), call("reply", { reply: review })]);
  expect(replied).toMatchObject({ id: "T-01", reviews: [{ text: "走 A", stage: "sent", from: "待審視" }] });
  expect(replayed.reviews).toHaveLength(1);
  await expect(call("reply", { reply: { ...review, requestId: randomUUID(), parentId: "T-09" } })).rejects.toThrow(/Unknown ticket/);
  await expect(call("reply", { reply: { ...review, requestId: submission.requestId } })).rejects.toThrow(/already used/);
  writeFileSync(gate, "");
  await until(() => logged().some(line => line.kind === "turn" && line.text.includes("〔研究工單 回覆 T-01 #1〕")
    && line.text.includes("review T-01 received|working|done --reply 1") && line.text.split("\n\n").includes("走 A")));
  expect(logged().filter(line => line.kind === "turn" && line.text.includes("回覆 T-01 #1"))).toHaveLength(1);
  // The coordinator's plain answer waits on the turn gate; the reply's receipt is written once that turn is through.
  writeFileSync(judgeGate, "");
  await until(async () => (await call("list"))[0]?.reviews?.[0]?.delivery === "sent");
  expect((await call("list")).map((row: { id: string }) => row.id)).toEqual(["T-01"]);
  expect((await app.chat(PROJECT)).messages).not.toContainEqual(expect.objectContaining({ role: "user", text: review.text }));

  // A reply whose delivery failed is sent again by its own request id with its own words, never the ticket's.
  const book = join(folder, ".bot", "tickets.json");
  const stored = JSON.parse(readFileSync(book, "utf8"));
  const failed = { ...stored.tickets[0].reviews[0], requestId: randomUUID(), text: "重送這則回覆", delivery: "failed" };
  delete failed.deliveryVersion;
  stored.tickets[0].reviews.push(failed);
  writeFileSync(book, JSON.stringify(stored, null, 2));
  const before = logged().length;
  await call("retry", { id: "T-01", requestId: failed.requestId });
  await until(() => logged().some(line => line.kind === "turn" && line.text.includes("〔研究工單 回覆 T-01 #2〕")
    && line.text.includes("--reply 2") && line.text.split("\n\n").includes("重送這則回覆")));
  await until(async () => (await call("list"))[0]?.reviews?.[1]?.delivery === "sent");
  expect(logged().slice(before).filter(line => line.kind === "turn" && line.text.includes("新工單 T-01"))).toEqual([]);
}, 30_000);

it("serializes independent CLI writers and reloads state, progress, and a report from the project", async () => {
  const folder = tempDir("ticket-cli");
  const [a, b] = await Promise.all([createTicket(folder, ticket()), createTicket(folder, ticket("EA 的前處理"))]);
  expect(new Set([a.id, b.id])).toEqual(new Set(["T-01", "T-02"]));
  const command = (...args: string[]) => exec(process.execPath, [cli, "--project", folder, ...args]);
  await Promise.all([
    command("step", a.id, "1/3", "Initial evidence"),
    command("step", b.id, "2/3", "Check regression"),
    command("state", a.id, "執行中", "--worker", "Codex", "--task-id", "job-01"),
  ]);
  writeFileSync(join(folder, ".bot", "tickets", a.id, "report.html"), "<h1>Evidence</h1>");
  await command("report", a.id);
  const persisted = JSON.parse((await command("list")).stdout);
  expect(persisted).toEqual([
    expect.objectContaining({
      id: a.id, state: "執行中", assigned: { worker: "Codex", taskId: "job-01" },
      steps: [expect.objectContaining({ step: "1/3", note: "Initial evidence" })],
      reportPath: `.bot/tickets/${a.id}/report.html`,
    }),
    expect.objectContaining({ id: b.id, steps: [expect.objectContaining({ step: "2/3" })] }),
  ]);
  await expect(command("create", "unauthorized")).rejects.toThrow();
  await expect(command("step", "../T-01", "1/3", "Invalid path")).rejects.toThrow();
  await expect(command("step", a.id, "4/3", "Invalid step")).rejects.toThrow();
  expect(listTickets(folder)).toEqual(persisted);
});

it("walks a reply through the CLI to an answer with its report sections, and refuses out-of-order or oversized input", async () => {
  const folder = tempDir("ticket-review-cli");
  const created = await createTicket(folder, ticket());
  const command = (...args: string[]) => exec(process.execPath, [cli, "--project", folder, ...args]);
  await expect(command("review", created.id, "received")).rejects.toThrow(/no open reply/);
  // The largest legal reply and answer: CJK text at the character limits, kept intact through the store.
  const words = "問".repeat(4000);
  const reply = { requestId: randomUUID(), text: words, parentId: created.id };
  await createReply(folder, reply);
  await expect(createReply(folder, reply)).resolves.toMatchObject({ reviews: [{ text: words }] });
  expect(() => createReply(folder, { ...reply, text: "問".repeat(4001), requestId: randomUUID() })).toThrow(/4000/);
  await expect(createReply(folder, { ...reply, requestId: created.requestId })).rejects.toThrow(/already used/);
  await expect(createTicket(folder, { ...ticket(), requestId: reply.requestId })).rejects.toThrow(/already used/);

  await command("review", created.id, "working");
  await expect(command("review", created.id, "received")).rejects.toThrow(/already working/);
  await expect(command("review", created.id, "working", "--answer", "early")).rejects.toThrow(/go with done/);
  await expect(command("step", created.id, "1/2", "note", "--answer", "x")).rejects.toThrow(/go with review/);
  await expect(command("review", created.id, "done")).rejects.toThrow(/needs --answer/);
  await expect(command("review", created.id, "done", "--answer", "答".repeat(601))).rejects.toThrow();
  await expect(command("review", created.id, "done", "--answer", "ok", "--added", "s1\"]{}")).rejects.toThrow();
  const many = Array.from({ length: 21 }, (_, i) => "s" + i).join(",");
  await expect(command("review", created.id, "done", "--answer", "ok", "--changed", many)).rejects.toThrow();
  await expect(command("review", created.id, "done", "--answer", "ok", "--reply", "0")).rejects.toThrow(/reply number/);
  await expect(command("review", created.id, "done", "--answer", "ok", "--reply", "2")).rejects.toThrow(/no reply 2/);
  await expect(command("review", created.id, "finished", "--answer", "ok")).rejects.toThrow();
  expect(listTickets(folder)[0]?.reviews?.[0]).toMatchObject({ stage: "working", answer: null, added: [], changed: [] });

  await command("state", created.id, "待審視");
  const answer = "答".repeat(600);
  await command("review", created.id, "done", "--answer", answer, "--added", "s4", "--changed", "s1,s2", "--changed", "s2", "--changed", "s4");
  const [persisted] = listTickets(folder);
  expect(persisted?.reviews).toEqual([expect.objectContaining({
    text: words, stage: "done", answer, from: "規劃中", to: "待審視", added: ["s4"], changed: ["s1", "s2"],
  })]);
  await expect(command("review", created.id, "working")).rejects.toThrow(/no open reply/);
  // A done reply can be corrected by number; it never goes back to an earlier stage.
  await command("review", created.id, "done", "--reply", "1", "--answer", "更正");
  await expect(command("review", created.id, "received", "--reply", "1")).rejects.toThrow(/already done/);
  expect(listTickets(folder)[0]?.reviews?.[0]).toMatchObject({ answer: "更正", added: [], changed: [] });
});

it("refuses shared request ids, extra keys and too many replies in a stored file, and claims only an unsent reply", async () => {
  const folder = tempDir("ticket-review-limits");
  mkdirSync(join(folder, ".bot", "tickets"), { recursive: true });
  const at = "2026-12-12T00:01:00.000Z";
  const base = { type: "不懂的問題", topic: "待歸類", steps: [], assigned: null, reportPath: null, delivery: "sent",
    parentId: null, judgement: false, state: "待審視", createdAt: at, updatedAt: at };
  const reply = (values: object = {}) => ({ requestId: randomUUID(), text: "走 A", at, delivery: "sent", deliveryVersion: 1,
    stage: "sent", from: "待審視", to: null, answer: null, added: [], changed: [], updatedAt: at, ...values });
  const one = { ...base, id: "T-01", requestId: randomUUID(), text: "A" };
  const two = { ...base, id: "T-02", requestId: randomUUID(), text: "B" };
  const save = (tickets: object[]) => writeFileSync(join(folder, ".bot", "tickets.json"), JSON.stringify({ version: 1, tickets }));
  // Tickets and replies share one request id namespace (the core keys its receipts by it).
  save([one, { ...two, reviews: [reply({ requestId: one.requestId })] }]);
  expect(() => listTickets(folder)).toThrow(/invalid/);
  save([{ ...one, reviews: [reply({ note: "extra" })] }]);
  expect(() => listTickets(folder)).toThrow(/invalid/);
  save([{ ...one, reviews: Array.from({ length: 101 }, () => reply({ stage: "done", answer: "好" })) }]);
  expect(() => listTickets(folder)).toThrow(/invalid/);
  save([{ ...one, reviews: Array.from({ length: 100 }, () => reply({ stage: "done", answer: "好" })) }, two]);
  expect(listTickets(folder)[0]?.reviews).toHaveLength(100);
  await expect(createReply(folder, { requestId: randomUUID(), text: "再一則", parentId: "T-01" })).rejects.toThrow(/100 則回覆/);

  // A delivered or unsure reply is never claimed again; a failed one only by an explicit retry.
  const sent = reply(), uncertain = reply({ delivery: "uncertain" }), failed = reply({ delivery: "failed" });
  save([{ ...one, reviews: [sent, uncertain, failed] }, two]);
  for (const target of [sent, uncertain, failed]) expect((await claimDelivery(folder, "T-01", false, target.requestId)).claimed).toBe(false);
  for (const target of [sent, uncertain]) expect((await claimDelivery(folder, "T-01", true, target.requestId)).claimed).toBe(false);
  expect((await claimDelivery(folder, "T-01", true, failed.requestId)).claimed).toBe(true);
  expect(listTickets(folder)[0]?.reviews?.map(row => row.delivery)).toEqual(["sent", "uncertain", "sending"]);

  // A reply's request id stays on its ticket.
  const own = { requestId: randomUUID(), text: "問 T-01", parentId: "T-01" };
  await createReply(folder, own);
  await expect(createReply(folder, { ...own, parentId: "T-02" })).rejects.toThrow(/another ticket's reply/);
  expect(listTickets(folder)[1]?.reviews).toBeUndefined();

  // Four open replies: a review without the wake's --reply is refused, so no answer lands on another reply.
  const command = (...args: string[]) => exec(process.execPath, [cli, "--project", folder, ...args]);
  await expect(command("review", "T-01", "received")).rejects.toThrow(/4 open replies; pass --reply/);
  await expect(updateReview(folder, "T-01", "done", { answer: "給第四則" })).rejects.toThrow(/open replies/);
  expect(listTickets(folder)[0]?.reviews?.map(row => row.stage)).toEqual(["sent", "sent", "sent", "sent"]);
  await command("review", "T-01", "received", "--reply", "4");
  const ids = (count: number, from = 0) => Array.from({ length: count }, (_, i) => "s" + (i + from));
  expect(() => updateReview(folder, "T-01", "done", { reply: 4, answer: "好", added: ids(11), changed: ids(10, 11) }))
    .toThrow(/At most 20 sections/);
  expect(() => updateReview(folder, "T-01", "done", { reply: 4, answer: "好\u0007" })).toThrow();
  await expect(command("review", "T-01", "done", "--reply", "4", "--answer", "好\u001b[2J")).rejects.toThrow();
  // The answer allows what the user's text allows: tab and line breaks.
  const answer = "第一行\n\t縮排\r\n第二行";
  await updateReview(folder, "T-01", "done", { reply: 4, answer, added: ids(10), changed: ids(10, 10) });
  expect(listTickets(folder)[0]?.reviews?.map(row => [row.stage, row.answer])).toEqual([
    ["sent", null], ["sent", null], ["sent", null], ["done", answer],
  ]);
});

it("keeps room for every open reply's answer and refuses, in Traditional Chinese, a reply that does not fit", async () => {
  const folder = tempDir("ticket-review-full");
  const words = "問".repeat(4000);
  const created = await createTicket(folder, ticket(words));
  let stored = 0, refusal = "";
  for (; stored < 100; stored++) {
    try { await createReply(folder, { requestId: randomUUID(), text: words, parentId: created.id }); }
    catch (error) { refusal = (error as Error).message; break; }
  }
  expect(stored).toBeGreaterThan(20);
  expect(refusal).toMatch(/512 KiB 上限.*請把回覆寫短一點。$/);
  expect(Buffer.byteLength(readFileSync(join(folder, ".bot", "tickets.json"), "utf8"))).toBeLessThanOrEqual(512 * 1024);
  // The largest legal answer still fits on every stored reply: 600 CJK characters and 20 section ids of 64 characters.
  const id = (n: number) => "s" + String(n).padStart(63, "0");
  const sections = Array.from({ length: 20 }, (_, n) => id(n));
  for (let reply = 1; reply <= stored; reply++) {
    await updateReview(folder, created.id, "done", { reply, answer: "答".repeat(600), added: sections.slice(0, 10), changed: sections.slice(10) });
  }
  const reviews = listTickets(folder)[0]!.reviews!;
  expect(reviews).toHaveLength(stored);
  expect(reviews.every(row => row.stage === "done" && row.answer === "答".repeat(600) && row.changed.length === 10)).toBe(true);
}, 60_000);

it("loads a tickets.json written before replies, keeps old judgement children, and adds reviews only where a reply lands", async () => {
  const folder = tempDir("ticket-review-legacy");
  mkdirSync(join(folder, ".bot", "tickets"), { recursive: true });
  const at = "2026-12-12T00:01:00.000Z";
  const base = { type: "不懂的問題", topic: "待歸類", steps: [], assigned: null, reportPath: null, delivery: "sent",
    deliveryVersion: 1, createdAt: at, updatedAt: at };
  const legacy = { version: 1, tickets: [
    { ...base, id: "T-01", requestId: randomUUID(), text: "μ 的估計為什麼偏高？", parentId: null, judgement: false, state: "待審視" },
    { ...base, id: "T-02", requestId: randomUUID(), text: "走 A", parentId: "T-01", judgement: true, state: "已解" },
  ] };
  const path = join(folder, ".bot", "tickets.json");
  writeFileSync(path, JSON.stringify(legacy, null, 2));
  expect(listTickets(folder)).toEqual(legacy.tickets);

  await createReply(folder, { requestId: randomUUID(), text: "那現在還差哪裡？", parentId: "T-01" });
  const saved = JSON.parse(readFileSync(path, "utf8"));
  expect(saved.tickets[1]).toEqual(legacy.tickets[1]);
  expect(saved.tickets[0]).toMatchObject({ ...legacy.tickets[0], updatedAt: expect.any(String) });
  expect(saved.tickets[0].reviews).toMatchObject([{ text: "那現在還差哪裡？", stage: "sent", delivery: "pending", from: "待審視" }]);
  expect(Object.hasOwn(saved.tickets[1], "reviews")).toBe(false);
  await expect(claimDelivery(folder, "T-01", false, randomUUID())).rejects.toThrow(/Unknown reply/);
  const claimed = await claimDelivery(folder, "T-01", false, saved.tickets[0].reviews[0].requestId);
  expect(claimed.claimed).toBe(true);
  expect(listTickets(folder)[0]).toMatchObject({ delivery: "sent", reviews: [{ delivery: "sending", deliveryVersion: 1 }] });
});

it("refuses malformed stores, symlinked ticket paths, nonregular reports, and oversized reports", async () => {
  const folder = tempDir("ticket-files");
  const outside = tempDir("ticket-outside");
  const bot = join(folder, ".bot");
  symlinkSync(outside, bot);
  await expect(createTicket(folder, ticket())).rejects.toThrow(/real ticket directory/);
  expect(existsSync(join(outside, "tickets.json"))).toBe(false);
  unlinkSync(bot);
  const created = await createTicket(folder, ticket());
  const report = join(bot, "tickets", created.id, "report.html");
  const outsideReport = join(outside, "report.html");
  writeFileSync(outsideReport, "<p>Outside</p>");
  symlinkSync(outsideReport, report);
  const attach = () => exec(process.execPath, [cli, "--project", folder, "report", created.id], { timeout: 3000 });
  await expect(attach()).rejects.toThrow();
  unlinkSync(report);
  expect(spawnSync("mkfifo", [report]).status).toBe(0);
  await expect(attach()).rejects.toThrow(/not a regular file/);
  unlinkSync(report);
  writeFileSync(report, "a".repeat(128 * 1024 + 1));
  await expect(attach()).rejects.toThrow(/size limit/);
  expect(listTickets(folder)[0]?.reportPath).toBeNull();
  const store = join(bot, "tickets.json");
  writeFileSync(store, "{ corrupt");
  await expect(createTicket(folder, ticket())).rejects.toThrow(/invalid/);
  expect(readFileSync(store, "utf8")).toBe("{ corrupt");
});

it("recovers an abandoned claim and an unwritten receipt without dispatching either ticket twice", async () => {
  const home = tempDir("ticket-recovery-core");
  const folder = tempDir("ticket-recovery-project");
  const row = { id: PROJECT, folder, name: "Research", avatar: "triangle" };
  saveProjectRow(home, row);
  const bot = projectProfile(home, row);
  mkdirSync(bot.storeDir, { recursive: true });
  writeFileSync(join(bot.storeDir, "bot.json"), JSON.stringify({ engine: "codex" }));
  const input = join(home, "codex-input");
  const gate = join(home, "finish-turn");
  const queued = await createTicket(folder, ticket("Recover this question"));
  const uncertain = await createTicket(folder, ticket("Reconcile this question"));
  await claimDelivery(folder, queued.id, false);
  await claimDelivery(folder, uncertain.id, false);
  writeFileSync(join(bot.storeDir, `ticket-${uncertain.requestId}.json`), JSON.stringify("uncertain"));

  const environment = { BOTLING_TEST_SEAL_KEY: "ticket-key", FAKE_CODEX_INPUT: input, FAKE_CODEX_TURN_GATE: gate };
  const start = async () => {
    const app = core = new CoreHarness(home, environment);
    await until(async () => (await app.call({ type: "plugins.list" })).plugins.some(
      (plugin: { name: string; hostState: string }) => plugin.name === PLUGIN && plugin.hostState === "running",
    ));
    return app;
  };
  const list = async (app: CoreHarness) => (await app.call({
    type: "plugins.call", name: PLUGIN, method: "list", from: "frame", params: { botId: PROJECT },
  })).result;
  const delivered = () => existsSync(input)
    ? readFileSync(input, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as { kind: string; text: string })
      .filter(line => line.kind === "turn").map(line => line.text)
    : [];

  const app = await start();
  await app.call({ type: "chat.send", botId: PROJECT, text: "Hold the coordinator" });
  await until(() => delivered().some(text => text.includes("Hold the coordinator")));
  for (let refresh = 0; refresh < 2; refresh++) {
    expect(await list(app)).toMatchObject([{ delivery: "sending" }, { delivery: "uncertain" }]);
  }
  expect(delivered()).toHaveLength(1);
  writeFileSync(gate, "");
  await until(async () => (await list(app))[0]?.delivery === "sent");
  expect(delivered().filter(text => text.includes(queued.text))).toHaveLength(1);
  await app.kill();

  const book = join(folder, ".bot", "tickets.json");
  // Reproduce termination after the head acknowledged delivery, before the plugin could update its own file.
  writeFileSync(book, readFileSync(book, "utf8").replace('"delivery": "sent"', '"delivery": "sending"'));
  const restarted = await start();
  expect(await list(restarted)).toMatchObject([{ delivery: "sent" }, { delivery: "uncertain" }]);
  expect(delivered().filter(text => text.includes(queued.text))).toHaveLength(1);
  expect(delivered().some(text => text.includes(uncertain.text))).toBe(false);
}, 25_000);

it("a CLI writer clears a dead process's ticket lock", async () => {
  const folder = tempDir("ticket-stale-lock");
  const created = await createTicket(folder, ticket());
  const dead = spawnSync(process.execPath, ["-e", ""]);
  expect(dead.status).toBe(0);
  const lock = join(folder, ".bot", "tickets.json.lock");
  writeFileSync(lock, JSON.stringify({ pid: dead.pid, boot: "terminated-run", at: Date.now() }));
  await exec(process.execPath, [cli, "--project", folder, "step", created.id, "1/2", "Recovered"]);
  expect(listTickets(folder)[0]?.steps).toMatchObject([{ step: "1/2", note: "Recovered" }]);
  expect(existsSync(lock)).toBe(false);
});

it("clears an expired ticket lock even when its PID has been reused", async () => {
  const folder = tempDir("ticket-reused-pid");
  await createTicket(folder, ticket());
  const lock = join(folder, ".bot", "tickets.json.lock");
  writeFileSync(lock, JSON.stringify({ pid: process.pid, boot: "previous-process", at: Date.now() - 16 * 60_000 }));

  await expect(createTicket(folder, ticket("After reboot"))).resolves.toMatchObject({ id: "T-02" });
  expect(existsSync(lock)).toBe(false);
});

it("classifies from project keywords and persists a user's topic change", async () => {
  const folder = tempDir("ticket-topics");
  const uncategorized = await createTicket(folder, ticket());
  expect(uncategorized.topic).toBe("待歸類");
  const path = join(folder, ".bot", "tickets.json");
  const rules = [{ name: "輸入品質", keywords: ["Calibration"] }];
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), topics: rules }));

  const matched = await createTicket(folder, ticket("Does calibration help?"));
  expect(matched.topic).toBe("輸入品質");
  await setTopic(folder, matched.id, "  實驗設計  ");
  const child = await createTicket(folder, { ...ticket(), parentId: matched.id });
  expect(child.topic).toBe("實驗設計");
  expect(listTickets(folder).find(row => row.id === matched.id)?.topic).toBe("實驗設計");
  expect(JSON.parse(readFileSync(path, "utf8")).topics).toEqual(rules);
});

async function reportFixture() {
  const folder = tempDir("ticket-report");
  const created = await createTicket(folder, ticket());
  const dir = join(folder, ".bot", "tickets", created.id);
  const path = join(dir, "report.html");
  writeFileSync(path, "<p>Evidence</p>");
  return { folder, id: created.id, dir, path };
}

it("only serves the worker's report after the worker attaches it", async () => {
  const f = await reportFixture();
  expect(readReport(f.folder, f.id)).toBeNull();
  await attachReport(f.folder, f.id);
  expect(readReport(f.folder, f.id)).toBe("<p>Evidence</p>");
});

it("opens reports without following a symlink swapped in after validation", async () => {
  const f = await reportFixture();
  await attachReport(f.folder, f.id);
  const outside = join(f.folder, "followed.html");
  writeFileSync(outside, "<p>Outside</p>");
  const open = fs.openSync;
  vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (path !== f.path) return open(path, flags, mode);
    fs.renameSync(f.path, `${f.path}.saved`);
    symlinkSync(outside, f.path);
    try { return open(path, flags, mode); }
    finally {
      unlinkSync(f.path);
      fs.renameSync(outside, f.path);
    }
  });
  expect(() => readReport(f.folder, f.id)).toThrow(expect.objectContaining({ code: "ELOOP" }));
});

it("rejects a replaced report filename even though the original descriptor is readable", async () => {
  const f = await reportFixture();
  await attachReport(f.folder, f.id);
  const open = fs.openSync;
  vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    const fd = open(path, flags, mode);
    if (path === f.path) {
      fs.renameSync(f.path, `${f.path}.saved`);
      writeFileSync(f.path, "<p>Replacement</p>");
    }
    return fd;
  });
  expect(() => readReport(f.folder, f.id)).toThrow(/file changed/);
});

it("rejects a replaced report directory even though its report has the same inode", async () => {
  const f = await reportFixture();
  await attachReport(f.folder, f.id);
  const open = fs.openSync;
  vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    const fd = open(path, flags, mode);
    if (path === f.path) {
      const moved = `${f.dir}.saved`;
      fs.renameSync(f.dir, moved);
      mkdirSync(f.dir);
      fs.linkSync(join(moved, "report.html"), f.path);
    }
    return fd;
  });
  expect(() => readReport(f.folder, f.id)).toThrow(/Report directory changed/);
});

it("only lets the shipped tickets panel place its inline report iframe", () => {
  const pages = new CardPages();
  const knownId = `${PLUGIN}/${RESEARCH_TICKETS_VIEW}`;
  const ticketPanel = pages.add("panel", true, false, undefined, knownId);
  const otherPanel = pages.add("panel", true, false, undefined, `other-plugin/${RESEARCH_TICKETS_VIEW}`);
  const card = pages.add("panel", false, false, undefined, knownId);
  const panel = { url: `botling-card://page/${ticketPanel}`, childOfApp: true };
  const isTicketPanel = (token: string) => pages.isTicketPanel(token);
  expect(panelReportNavigation("about:srcdoc", panel, true, isTicketPanel)).toBe(true);
  expect(panelReportNavigation("about:srcdoc", panel, false, isTicketPanel)).toBe(false);
  expect(panelReportNavigation("about:srcdoc", { ...panel, childOfApp: false }, true, isTicketPanel)).toBe(false);
  for (const token of [otherPanel, card]) {
    expect(panelReportNavigation("about:srcdoc", { ...panel, url: `botling-card://page/${token}` }, true, isTicketPanel)).toBe(false);
  }
  expect(panelReportNavigation("https://example.invalid", panel, true, isTicketPanel)).toBe(false);
});
