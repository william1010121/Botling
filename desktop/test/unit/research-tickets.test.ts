import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
  answerQuestion, askQuestion, attachReport, claimDelivery, createTicket, fromLegacy, listTickets, readReport, reopenTicket,
  setTopic, solveTicket, withState,
} from "../../builtin-plugins/botling.tickets/src/store";
import { ticketState } from "../../builtin-plugins/botling.tickets/src/model";
import { parseCommand } from "../../builtin-plugins/botling.tickets/src/args";
import { findChrome, previewPage } from "../../builtin-plugins/botling.tickets/src/preview";
import { bodyChars, repeatLines, repeatedNumbers, tickValues } from "../../builtin-plugins/botling.tickets/src/report-facts";
import { reportSections } from "../../builtin-plugins/botling.tickets/src/sections";
import { reportMarks } from "../../builtin-plugins/botling.tickets/src/qa";

const PLUGIN = "botling.tickets";
vi.mock("node:fs", async original => ({ ...await original<typeof fs>() }));

const PROJECT = "B0000000-0000-4000-8000-000000000001";
const built = join(desktop, "out", "builtin-plugins", PLUGIN);
const cli = join(built, "bin", "ticket.mjs");
const exec = promisify(execFile);
const ticket = (text = "為什麼 SPD 的結果不同？") => ({
  requestId: randomUUID(), text, type: "不懂的問題" as const, parentId: null as string | null,
});
const ask = (id: string, text = "那現在還差哪裡？") => ({ requestId: randomUUID(), text, id });
type Legacy = Parameters<typeof fromLegacy>[0];

let core: CoreHarness | undefined;
afterEach(async () => { vi.restoreAllMocks(); await core?.kill(); core = undefined; });

it("wakes the project coordinator from the shipped tab, hands off to Codex, and wakes it again for a question asked on the ticket", async () => {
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
  const turnGate = join(dir, "finish-turn");
  core = new CoreHarness(dir, {
    BOTLING_TEST_SEAL_KEY: "ticket-key", FAKE_CODEX_INPUT: log, FAKE_CODEX_WORKER_GATE: gate, FAKE_CODEX_TURN_GATE: turnGate,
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
  expect(logged().find(line => line.kind === "turn")?.text).toContain("〔研究工單 T-01 Q1〕");
  expect((await app.chat(PROJECT)).messages).not.toContainEqual(expect.objectContaining({ role: "user", text: submission.text }));

  await exec(process.execPath, [cli, "--project", folder, "answer", "T-01", "基線不同。"]);
  expect(withState((await call("list"))[0]).state).toBe("待審視");
  // Another question is asked on T-01 itself: no new ticket, its own delivery, the same request deduplicated.
  const question = ask("T-01", "走 A");
  const [asked, replayed] = await Promise.all([call("ask", { question }), call("ask", { question })]);
  expect(asked).toMatchObject({ id: "T-01", questions: [{ text: "走 A", answer: null }] });
  expect(replayed.questions).toHaveLength(1);
  await expect(call("ask", { question: { ...question, requestId: randomUUID(), id: "T-09" } })).rejects.toThrow(/Unknown ticket/);
  await expect(call("ask", { question: { ...question, requestId: submission.requestId } })).rejects.toThrow(/already used/);
  writeFileSync(gate, "");
  await until(() => logged().some(line => line.kind === "turn" && line.text.includes("〔研究工單 T-01 Q2〕")
    && line.text.includes("answer T-01 --q 2") && line.text.split("\n\n").includes("走 A")));
  expect(logged().filter(line => line.kind === "turn" && line.text.includes("〔研究工單 T-01 Q2〕"))).toHaveLength(1);
  // The coordinator's plain answer waits on the turn gate; the question's receipt is written once that turn is through.
  writeFileSync(turnGate, "");
  await until(async () => (await call("list"))[0]?.questions?.[0]?.delivery === "sent");
  expect((await call("list")).map((row: { id: string }) => row.id)).toEqual(["T-01"]);
  expect((await app.chat(PROJECT)).messages).not.toContainEqual(expect.objectContaining({ role: "user", text: question.text }));

  // A question whose delivery failed is sent again by its own request id with its own words, never the ticket's.
  const book = join(folder, ".bot", "tickets", "T-01", "ticket.json");
  const stored = JSON.parse(readFileSync(book, "utf8"));
  expect(stored.version).toBe(2);
  const failed = { ...stored.ticket.questions[0], requestId: randomUUID(), text: "重送這一題", delivery: "failed" };
  delete failed.deliveryVersion;
  stored.ticket.questions.push(failed);
  writeFileSync(book, JSON.stringify(stored, null, 2));
  const before = logged().length;
  await call("retry", { id: "T-01", requestId: failed.requestId });
  await until(() => logged().some(line => line.kind === "turn" && line.text.includes("〔研究工單 T-01 Q3〕")
    && line.text.includes("--q 3") && line.text.split("\n\n").includes("重送這一題")));
  await until(async () => (await call("list"))[0]?.questions?.[1]?.delivery === "sent");
  expect(logged().slice(before).filter(line => line.kind === "turn" && line.text.includes("T-01 Q1"))).toEqual([]);

  // A sub-ticket from Q2 says so in its wake; solving needs every question answered, and asking again reopens.
  await expect(call("solve", { id: "T-01" })).rejects.toThrow(/Q2 還在研究/);
  const sub = { ...ticket("邊界效應有多大？"), parentId: "T-01", origin: { q: 2 } };
  expect(await call("submit", { submission: sub })).toMatchObject({ id: "T-02", parentId: "T-01", origin: { q: 2 } });
  await until(() => logged().some(line => line.kind === "turn" && line.text.includes("〔研究工單 T-02 Q1，從 T-01 Q2「走 A」分出〕")));
}, 30_000);

it("serializes independent CLI writers and reloads progress, the assignment and a report from the project", async () => {
  const folder = tempDir("ticket-cli");
  const [a, b] = await Promise.all([createTicket(folder, ticket()), createTicket(folder, ticket("EA 的前處理"))]);
  expect(new Set([a.id, b.id])).toEqual(new Set(["T-01", "T-02"]));
  const command = (...args: string[]) => exec(process.execPath, [cli, "--project", folder, ...args]);
  // The coordinator's assignment rides on a step; the same step written twice is kept once.
  await Promise.all([
    command("step", a.id, "1/3", "Initial evidence"),
    command("step", b.id, "2/3", "Check regression"),
    command("step", a.id, "1/3", "Initial evidence", "--worker", "Codex", "--task-id", "job-01"),
  ]);
  writeFileSync(join(folder, ".bot", "tickets", a.id, "report.html"), "<h1>Evidence</h1>");
  expect(JSON.parse((await command("report", a.id)).stdout)).toEqual({ id: a.id, q: 1, added: [], changed: [], removed: [], sections: 0 });
  const persisted = JSON.parse((await command("list")).stdout);
  expect(persisted).toEqual([
    expect.objectContaining({
      id: a.id, state: "執行中", assigned: { worker: "Codex", taskId: "job-01" },
      steps: [expect.objectContaining({ step: "1/3", note: "Initial evidence", q: 1 })],
      reportPath: `.bot/tickets/${a.id}/report.html`,
    }),
    expect.objectContaining({ id: b.id, state: "執行中", steps: [expect.objectContaining({ step: "2/3" })] }),
  ]);
  await expect(command("create", "unauthorized")).rejects.toThrow();
  await expect(command("step", "../T-01", "1/3", "Invalid path")).rejects.toThrow();
  await expect(command("step", a.id, "4/3", "Invalid step")).rejects.toThrow();
  expect(listTickets(folder).map(withState)).toEqual(persisted);
});

it("reads the CLI's command line and refuses an option that does not belong to the command", () => {
  expect(parseCommand(["--project", "/p", "answer", "T-01", "--q", "2", "One line.", "--cite", "s1, s2", "--cite", "s3"])).toEqual({
    project: "/p", help: false, run: { command: "answer", id: "T-01", q: 2, text: "One line.", cites: ["s1", "s2", "s3"] },
  });
  expect(parseCommand(["answer", "T-01", "One line."]).run).toEqual({ command: "answer", id: "T-01", text: "One line.", cites: [] });
  expect(parseCommand(["step", "T-01", "1/2", "Note", "--worker", "Codex", "--task-id", "job"]).run).toEqual({
    command: "step", id: "T-01", step: "1/2", note: "Note", assigned: { worker: "Codex", taskId: "job" },
  });
  expect(parseCommand(["report", "T-01", "--q", "3"]).run).toEqual({ command: "report", id: "T-01", q: 3 });
  expect(parseCommand(["list"]).run).toEqual({ command: "list" });
  expect(parseCommand(["--help"])).toEqual({ project: undefined, help: true });
  expect(parseCommand(["step", "--help"])).toEqual({ project: undefined, help: true, topic: "step" });
  expect(parseCommand(["report", "T-01", "--preview"]).run).toEqual({ command: "report", id: "T-01", preview: "dark" });
  expect(parseCommand(["report", "T-01", "--preview", "--theme", "light"]).run).toEqual({ command: "report", id: "T-01", preview: "light" });
  for (const [args, message] of [
    [["step", "T-01", "1/2", "Note", "--preview"], /--preview goes with report/],
    [["report", "T-01", "--theme", "light"], /--theme goes with report --preview/],
    [["report", "T-01", "--preview", "--theme", "sepia"], /light or dark/],
    [["report", "T-01", "--preview", "--q", "2"], /takes no --q/],
  ] as [string[], RegExp][]) expect(() => parseCommand(args)).toThrow(message);
  const refused: [string[], RegExp][] = [
    [["state", "T-01", "待審視"], /state was removed/],
    [["review", "T-01", "done"], /review was removed/],
    [["step", "T-01", "1/2", "Note", "--worker", "Codex"], /go together/],
    [["answer", "T-01", "x", "--task-id", "job"], /go together/],
    [["step", "T-01", "1/2", "Note", "--cite", "s1"], /--cite goes with answer/],
    [["list", "--q", "1"], /--q goes with/],
    [["answer", "T-01", "x", "--q", "0"], /question number/],
    [["answer", "T-01", "x", "--q", "1000"], /question number/],
    [["answer", "T-01"], /Usage/],
    [["answer", "T-01", "x", "y"], /Usage/],
    [["list", "extra"], /Usage/],
    [["answer", "T-01", "x", "--reply", "1"], /Unknown option/],
  ];
  for (const [args, message] of refused) expect(() => parseCommand(args)).toThrow(message);
});

it("derives the state: 規劃中 only before a new ticket's first worker, 執行中 while a question is open, then 待審視 or the user's 已解", () => {
  const base = { answer: null, questions: [], assigned: null, steps: [], solvedAt: null };
  const answered = { answer: {} };
  expect(ticketState(base)).toBe("規劃中");
  expect(ticketState({ ...base, assigned: {} })).toBe("執行中");
  expect(ticketState({ ...base, steps: [{}] })).toBe("執行中");
  expect(ticketState({ ...base, ...answered })).toBe("待審視");
  expect(ticketState({ ...base, ...answered, solvedAt: "2026-12-12T00:01:00.000Z" })).toBe("已解");
  // A later question with no worker yet is 執行中, never 規劃中; an open question outranks 已解.
  expect(ticketState({ ...base, ...answered, questions: [{ answer: null }] })).toBe("執行中");
  expect(ticketState({ ...base, ...answered, questions: [{ answer: null }], solvedAt: "2026-12-12T00:01:00.000Z" })).toBe("執行中");
  expect(ticketState({ ...base, ...answered, questions: [answered, answered] })).toBe("待審視");
});

it("finds the report's sections by id and direct heading, and hashes each one's own content only", () => {
  const html = (inner: string, outer = "x") => `<h1>Title</h1><section id="s1"><h2>A &amp; B</h2><p>${outer}</p>`
    + `<section id="s2"><h3>Inner</h3><p>${inner}</p></section></section>`
    + `<div id="bad id"><h2>no</h2></div><div id="d"><p>no heading</p></div><section id="s3"><div><h2>deep</h2></div></section>`
    + `<details id="ev"><summary>Evidence</summary><code>run.log</code></details>`
    + `<section id="s4"><h2>Script</h2><script>"<section id='s5'><h2>x</h2></section>"</script></section><section id="s1"><h2>dup</h2></section>`;
  const sections = reportSections(html("y"));
  expect(sections.map(row => [row.id, row.title])).toEqual([["s1", "A & B"], ["s2", "Inner"], ["ev", "Evidence"], ["s4", "Script"]]);
  expect(sections.every(row => /^[0-9a-f]{16}$/.test(row.hash))).toBe(true);
  const hash = (text: string, outer?: string) => new Map(reportSections(html(text, outer)).map(row => [row.id, row.hash]));
  // A change inside the nested section marks only it; one around it marks only the outer one; whitespace runs count once.
  expect([...hash("z")].filter(([id, value]) => value !== hash("y").get(id)).map(([id]) => id)).toEqual(["s2"]);
  expect([...hash("y", "w")].filter(([id, value]) => value !== hash("y").get(id)).map(([id]) => id)).toEqual(["s1"]);
  expect(hash("y  \n ", "x")).toEqual(hash("y ", "x"));
});

it("answers each question through the CLI in one line citing report sections, and refuses out-of-order or oversized input", async () => {
  const folder = tempDir("ticket-answer-cli");
  const created = await createTicket(folder, ticket());
  const command = (...args: string[]) => exec(process.execPath, [cli, "--project", folder, ...args]);
  const id = created.id;
  // The largest legal question: CJK text at the character limit, kept intact through the store.
  const words = "問".repeat(4000);
  const question = { requestId: randomUUID(), text: words, id };
  await askQuestion(folder, question);
  await expect(askQuestion(folder, question)).resolves.toMatchObject({ questions: [{ text: words }] });
  expect(() => askQuestion(folder, { ...question, text: "問".repeat(4001), requestId: randomUUID() })).toThrow(/4000/);
  await expect(askQuestion(folder, { ...question, requestId: created.requestId })).rejects.toThrow(/already used/);
  await expect(createTicket(folder, { ...ticket(), requestId: question.requestId })).rejects.toThrow(/already used/);

  // Two open questions: an answer must name its question.
  await expect(command("answer", id, "x")).rejects.toThrow(/2 open questions \(Q1, Q2\); pass --q/);
  await expect(command("answer", id, "--q", "3", "x")).rejects.toThrow(/has no question 3/);
  await expect(command("answer", id, "--q", "2", "答".repeat(121))).rejects.toThrow();
  await expect(command("answer", id, "--q", "2", "ok", "--cite", "s1\"]{}")).rejects.toThrow();
  await expect(command("answer", id, "--q", "2", "ok", "--cite", "s1")).rejects.toThrow(/沒有 s1 這一段/);
  const many = Array.from({ length: 11 }, (_, i) => "s" + i).join(",");
  await expect(command("answer", id, "--q", "2", "ok", "--cite", many)).rejects.toThrow(/At most 10 sections/);
  expect(listTickets(folder)[0]?.questions[0]?.answer).toBeNull();

  const report = join(folder, ".bot", "tickets", id, "report.html");
  writeFileSync(report, '<section id="s1"><h2>偏差</h2><p>暖機</p></section><section id="s2"><h2>等你決定</h2><p>重跑？</p></section>');
  expect(JSON.parse((await command("report", id, "--q", "2")).stdout)).toEqual({
    id, q: 2, added: ["s1", "s2"], changed: [], removed: [], sections: 2,
  });
  const answer = "答".repeat(120);
  await command("answer", id, "--q", "2", answer, "--cite", "s2,s1", "--cite", "s1");
  expect(listTickets(folder)[0]?.questions[0]?.answer).toEqual({ text: answer, at: expect.any(String), cites: [{ section: "s2", rev: 1 }, { section: "s1", rev: 1 }] });
  expect(ticketState(listTickets(folder)[0]!)).toBe("執行中");
  // Only Q1 is open now: no --q needed.
  await command("answer", id, "暖機樣本把均值拉高。", "--cite", "s1");
  expect(JSON.parse((await command("list")).stdout)[0].state).toBe("待審視");
  await expect(command("answer", id, "x")).rejects.toThrow(/no open question; pass --q/);
  // An answered question can be corrected by number.
  await command("answer", id, "--q", "2", "更正");
  expect(listTickets(folder)[0]?.questions[0]?.answer).toMatchObject({ text: "更正", cites: [] });

  // A third question changes s1, removes s2 and adds s3: each section's revision says which question changed it.
  await askQuestion(folder, ask(id));
  writeFileSync(report, '<section id="s1"><h2>偏差</h2><p>暖機前 200 步</p></section><section id="s3"><h2>邊界</h2></section>');
  expect(JSON.parse((await command("report", id)).stdout)).toMatchObject({ q: 3, added: ["s3"], changed: ["s1"], removed: ["s2"] });
  const sections = () => listTickets(folder)[0]!.sections;
  expect(sections()).toEqual([
    { id: "s1", title: "偏差", hash: expect.any(String), rev: 2, log: [{ rev: 1, q: 2 }, { rev: 2, q: 3 }] },
    { id: "s2", title: "等你決定", hash: null, rev: 2, log: [{ rev: 1, q: 2 }, { rev: 2, q: 3 }] },
    { id: "s3", title: "邊界", hash: expect.any(String), rev: 1, log: [{ rev: 1, q: 3 }] },
  ]);
  // Saved again while Q3 is still open: the same revision.
  writeFileSync(report, '<section id="s1"><h2>偏差</h2><p>暖機前 250 步</p></section><section id="s3"><h2>邊界</h2></section>');
  await command("report", id);
  expect(sections()[0]).toMatchObject({ rev: 2, log: [{ rev: 1, q: 2 }, { rev: 2, q: 3 }] });
  // Q1 still cites s1 at revision 1, which the tab shows as 已更新. A removed section cannot be cited.
  expect(listTickets(folder)[0]?.answer?.cites).toEqual([{ section: "s1", rev: 1 }]);
  await expect(command("answer", id, "--q", "3", "x", "--cite", "s2")).rejects.toThrow(/沒有 s2 這一段/);
  // An answer that cites the open question's revision keeps it: the next save is a new revision.
  await command("answer", id, "--q", "1", "改看暖機前 250 步。", "--cite", "s1");
  writeFileSync(report, '<section id="s1"><h2>偏差</h2><p>暖機前 300 步</p></section><section id="s3"><h2>邊界</h2></section>');
  await command("report", id);
  expect(sections()[0]).toMatchObject({ rev: 3, log: [{ rev: 1, q: 2 }, { rev: 2, q: 3 }, { rev: 3, q: 3 }] });
  expect(listTickets(folder)[0]?.answer?.cites).toEqual([{ section: "s1", rev: 2 }]);
  await command("answer", id, "--q", "3", "看 §1。", "--cite", "s1,s3");
  expect(listTickets(folder)[0]?.questions[1]?.answer?.cites).toEqual([{ section: "s1", rev: 3 }, { section: "s3", rev: 1 }]);
});

it("keeps one revision while a question is open, and marks a section saved again after its answer as a new 更新", async () => {
  const folder = tempDir("ticket-revision-after-answer");
  const { id } = await createTicket(folder, ticket());
  const report = join(folder, ".bot", "tickets", id, "report.html");
  const save = async (text: string, q?: number) => {
    writeFileSync(report, `<section id="s1"><h2>A</h2><p>${text}</p></section>`);
    await attachReport(folder, id, q === undefined ? {} : { q });
    return listTickets(folder)[0]!;
  };
  await save("1");
  expect(reportMarks(await save("2"))).toEqual([{ id: "s1", text: "Q1 新增", latest: false }]);
  expect(listTickets(folder)[0]?.sections[0]).toMatchObject({ rev: 1, log: [{ rev: 1, q: 1 }] });
  // Answered without citing it: a later save for Q1 is a change the user has not seen.
  await answerQuestion(folder, id, { text: "見報告。" });
  const after = await save("3", 1);
  expect(after.sections[0]).toMatchObject({ rev: 2, log: [{ rev: 1, q: 1 }, { rev: 2, q: 1 }] });
  expect(reportMarks(after)).toEqual([{ id: "s1", text: "Q1 更新", latest: false }]);
});

it("converts a ticket of the format before: Q1 answered only once it left 規劃中, 已解 only when every reply was done", () => {
  const at = "2026-12-12T00:01:00.000Z";
  type Reply = NonNullable<Legacy["reviews"]>[number];
  const base: Omit<Legacy, "state"> = { id: "T-01", requestId: randomUUID(), text: "μ", type: "不懂的問題", parentId: null,
    judgement: false, topic: "待歸類", steps: [], assigned: null, reportPath: null, delivery: "sent", createdAt: at, updatedAt: at };
  const reply = (stage: Reply["stage"]): Reply => ({ requestId: randomUUID(), text: "走 A", at, delivery: "sent", stage, from: "待審視",
    to: null, answer: stage === "done" ? "好" : null, added: [], changed: [], updatedAt: at });
  const convert = (values: Pick<Legacy, "state"> & Partial<Legacy>) => fromLegacy({ ...base, ...values });
  const planned = convert({ state: "規劃中", reviews: [reply("done")] });
  expect(planned.answer).toBeNull();
  expect(ticketState(planned)).toBe("執行中");
  expect(convert({ state: "規劃中" }).answer).toBeNull();
  expect(convert({ state: "執行中" }).answer).toBeNull();
  expect(convert({ state: "執行中", reviews: [reply("sent")] }).answer).toEqual({ text: null, at, cites: [] });
  expect(convert({ state: "已解", reviews: [reply("done")] })).toMatchObject({ solvedAt: at });
  const unfinished = convert({ state: "已解", reviews: [reply("done"), reply("working")] });
  expect(unfinished.solvedAt).toBeNull();
  expect(ticketState(unfinished)).toBe("執行中");
  // Only a ticket with a report from before sections were tracked waits for its first `report` to start tracking.
  expect(convert({ state: "待審視", reportPath: ".bot/tickets/T-01/report.html" }).untracked).toBe(true);
  expect(convert({ state: "待審視" })).not.toHaveProperty("untracked");
});

it("opens a sub-ticket from a question or a live report section, and lets only the user mark 已解, reopened by a new question", async () => {
  const folder = tempDir("ticket-origin");
  const parent = await createTicket(folder, ticket());
  await askQuestion(folder, ask(parent.id));
  writeFileSync(join(folder, ".bot", "tickets", parent.id, "report.html"), '<section id="s1"><h2>A</h2></section><section id="s2"><h2>B</h2></section>');
  await attachReport(folder, parent.id);
  writeFileSync(join(folder, ".bot", "tickets", parent.id, "report.html"), '<section id="s1"><h2>A</h2></section>');
  await attachReport(folder, parent.id);
  await setTopic(folder, parent.id, "實驗設計");
  const sub = (origin: object | null) => ({ ...ticket("子題"), parentId: parent.id, origin }) as Parameters<typeof createTicket>[1];
  await expect(createTicket(folder, sub({ q: 3 }))).rejects.toThrow(/T-01 has no question 3/);
  await expect(createTicket(folder, sub({ section: "s2" }))).rejects.toThrow(/T-01 的報告沒有 §2 這一段/);
  await expect(createTicket(folder, sub({ section: "s9" }))).rejects.toThrow(/沒有 §9/);
  expect(() => createTicket(folder, { ...sub({ q: 1 }), parentId: null })).toThrow();
  expect(() => createTicket(folder, { ...sub({ q: 1 }), origin: { q: 1, section: "s1" } } as Parameters<typeof createTicket>[1])).toThrow();
  await expect(createTicket(folder, sub({ q: 2 }))).resolves.toMatchObject({ id: "T-02", parentId: "T-01", origin: { q: 2 }, topic: "實驗設計" });
  await expect(createTicket(folder, sub({ section: "s1" }))).resolves.toMatchObject({ id: "T-03", origin: { section: "s1" } });
  await expect(createTicket(folder, sub(null))).resolves.toMatchObject({ id: "T-04", origin: null });

  await expect(solveTicket(folder, parent.id)).rejects.toThrow(/T-01 的 Q1 還在研究，答完才能標為已解/);
  await answerQuestion(folder, parent.id, { q: 1, text: "一", cites: ["s1"] });
  await expect(solveTicket(folder, parent.id)).rejects.toThrow(/Q2 還在研究/);
  await answerQuestion(folder, parent.id, { text: "二" });
  const solved = await solveTicket(folder, parent.id);
  expect(ticketState(solved)).toBe("已解");
  await expect(solveTicket(folder, parent.id)).resolves.toMatchObject({ solvedAt: solved.solvedAt });
  expect(ticketState(await reopenTicket(folder, parent.id))).toBe("待審視");
  await solveTicket(folder, parent.id);
  const reopened = await askQuestion(folder, ask(parent.id, "還有一題"));
  expect(reopened.solvedAt).toBeNull();
  expect(ticketState(reopened)).toBe("執行中");
  expect(listTickets(folder).map(row => [row.id, ticketState(row)])).toEqual([["T-01", "執行中"], ["T-02", "規劃中"], ["T-03", "規劃中"], ["T-04", "規劃中"]]);
});

it("refuses shared request ids, extra keys and too many questions in a stored file, and claims only an unsent question", async () => {
  const folder = tempDir("ticket-question-limits");
  mkdirSync(join(folder, ".bot", "tickets"), { recursive: true });
  const at = "2026-12-12T00:01:00.000Z";
  const base = { type: "不懂的問題", topic: "待歸類", steps: [], assigned: null, reportPath: null, delivery: "sent",
    parentId: null, judgement: false, origin: null, answer: { text: "好", at, cites: [] }, questions: [], sections: [],
    solvedAt: null, createdAt: at, updatedAt: at };
  const question = (values: object = {}) => ({ requestId: randomUUID(), text: "走 A", at, delivery: "sent", deliveryVersion: 1,
    answer: null, ...values });
  const one = { ...base, id: "T-01", requestId: randomUUID(), text: "A" };
  const two = { ...base, id: "T-02", requestId: randomUUID(), text: "B" };
  // Each ticket in its own file, as the store keeps them.
  const save = (tickets: Record<string, unknown>[]) => {
    rmSync(join(folder, ".bot", "tickets"), { recursive: true, force: true });
    for (const row of tickets) {
      const dir = join(folder, ".bot", "tickets", String(row.id));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "ticket.json"), JSON.stringify({ version: 2, ticket: row }));
    }
  };
  // Tickets and questions share one request id namespace (the core keys its receipts by it).
  save([one, { ...two, questions: [question({ requestId: one.requestId })] }]);
  expect(() => listTickets(folder)).toThrow(/invalid/);
  save([{ ...one, questions: [question({ note: "extra" })] }]);
  expect(() => listTickets(folder)).toThrow(/invalid/);
  save([{ ...one, state: "待審視" }]);
  expect(() => listTickets(folder)).toThrow(/invalid/);
  const answered = { answer: { text: "好", at, cites: [] } };
  // A stored ticket holds at most 101 questions (one converted from the 100 replies of the format before).
  save([{ ...one, questions: Array.from({ length: 101 }, () => question(answered)) }]);
  expect(() => listTickets(folder)).toThrow(/invalid/);
  save([{ ...one, questions: Array.from({ length: 100 }, () => question(answered)) }, two]);
  expect(listTickets(folder)[0]?.questions).toHaveLength(100);
  save([{ ...one, questions: Array.from({ length: 99 }, () => question(answered)) }, two]);
  expect(listTickets(folder)[0]?.questions).toHaveLength(99);
  await expect(askQuestion(folder, ask("T-01", "再一題"))).rejects.toThrow(/T-01 已有 100 題，請改開子工單/);

  // A delivered or unsure question is never claimed again; a failed one only by an explicit retry.
  const sent = question(), uncertain = question({ delivery: "uncertain" }), failed = question({ delivery: "failed" });
  save([{ ...one, questions: [sent, uncertain, failed] }, two]);
  for (const target of [sent, uncertain, failed]) expect((await claimDelivery(folder, "T-01", false, target.requestId)).claimed).toBe(false);
  for (const target of [sent, uncertain]) expect((await claimDelivery(folder, "T-01", true, target.requestId)).claimed).toBe(false);
  expect((await claimDelivery(folder, "T-01", true, failed.requestId)).claimed).toBe(true);
  expect(listTickets(folder)[0]?.questions.map(row => row.delivery)).toEqual(["sent", "uncertain", "sending"]);
  await expect(claimDelivery(folder, "T-01", false, randomUUID())).rejects.toThrow(/Unknown question/);

  // A question's request id stays on its ticket.
  const own = ask("T-01", "問 T-01");
  await askQuestion(folder, own);
  await expect(askQuestion(folder, { ...own, id: "T-02" })).rejects.toThrow(/another ticket's question/);
  expect(listTickets(folder)[1]?.questions).toEqual([]);

  // Four open questions: an answer without the wake's --q is refused, so no answer lands on another question.
  const command = (...args: string[]) => exec(process.execPath, [cli, "--project", folder, ...args]);
  await expect(command("answer", "T-01", "給第五題")).rejects.toThrow(/4 open questions \(Q2, Q3, Q4, Q5\); pass --q/);
  await expect(answerQuestion(folder, "T-01", { text: "給第五題" })).rejects.toThrow(/open questions/);
  expect(listTickets(folder)[0]?.questions.map(row => row.answer)).toEqual([null, null, null, null]);
  await command("step", "T-01", "1/2", "For Q5", "--q", "5");
  expect(listTickets(folder)[0]?.steps).toMatchObject([{ note: "For Q5", q: 5 }]);
  expect(() => answerQuestion(folder, "T-01", { q: 5, text: "好\u0007" })).toThrow();
  await expect(command("answer", "T-01", "--q", "5", "好\u001b[2J")).rejects.toThrow();
  expect(() => answerQuestion(folder, "T-01", { q: 5, text: "   " })).toThrow(/one or two sentences/);
  // The answer allows what the user's text allows: tab and line breaks.
  const text = "第一行\n\t縮排\r\n第二行";
  await answerQuestion(folder, "T-01", { q: 5, text });
  expect(listTickets(folder)[0]?.questions.map(row => row.answer?.text ?? null)).toEqual([null, null, null, text]);
});

it("reads a one-file tickets.json from before one ticket was one report, keeps old judgement children, and moves it on the first change", async () => {
  const folder = tempDir("ticket-legacy-book");
  mkdirSync(join(folder, ".bot", "tickets"), { recursive: true });
  const at = "2026-12-12T00:01:00.000Z";
  const base = { type: "不懂的問題", topic: "待歸類", steps: [], assigned: null, reportPath: null, delivery: "sent",
    deliveryVersion: 1, createdAt: at, updatedAt: at };
  const legacy = { version: 1, tickets: [
    { ...base, id: "T-01", requestId: randomUUID(), text: "μ 的估計為什麼偏高？", parentId: null, judgement: false, state: "待審視" },
    { ...base, id: "T-02", requestId: randomUUID(), text: "走 A", parentId: "T-01", judgement: true, state: "已解" },
  ] };
  const path = join(folder, ".bot", "tickets.json");
  const text = JSON.stringify(legacy, null, 2);
  writeFileSync(path, text);
  const converted = legacy.tickets.map(row => fromLegacy(row as Legacy));
  expect(listTickets(folder)).toEqual(converted);
  expect(converted.map(row => ticketState(row))).toEqual(["待審視", "已解"]);
  expect(converted[0]).toMatchObject({ answer: { text: null, at, cites: [] }, questions: [], sections: [], origin: null, solvedAt: null });
  expect(converted[1]).toMatchObject({ judgement: true, solvedAt: at });

  await askQuestion(folder, ask("T-01", "那現在還差哪裡？"));
  const saved = ["T-01", "T-02"].map(id => JSON.parse(readFileSync(join(folder, ".bot", "tickets", id, "ticket.json"), "utf8")));
  expect(saved.map(file => file.version)).toEqual([2, 2]);
  expect(saved[1].ticket).toEqual(converted[1]);
  expect(saved[0].ticket).toMatchObject({ ...converted[0], updatedAt: expect.any(String), questions: [{ text: "那現在還差哪裡？", delivery: "pending", answer: null }] });
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ version: 2 });
  expect(readFileSync(join(folder, ".bot", "tickets-backup.json"), "utf8")).toBe(text);
  const claimed = await claimDelivery(folder, "T-01", false, saved[0].ticket.questions[0].requestId);
  expect(claimed.claimed).toBe(true);
  expect(listTickets(folder)[0]).toMatchObject({ delivery: "sent", questions: [{ delivery: "sending", deliveryVersion: 1 }] });
  expect(readReport(folder, "T-01")).toBeNull();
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

  const book = join(folder, ".bot", "tickets", queued.id, "ticket.json");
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

it("draws report --preview with a Chromium browser it finds (BOTLING_CHROME first), the report inline in the page", () => {
  const have = (...paths: string[]) => (path: string) => paths.includes(path);
  expect(findChrome({ BOTLING_CHROME: "/opt/chrome", PATH: "/usr/bin" }, have("/opt/chrome", "/usr/bin/chromium"))).toBe("/opt/chrome");
  expect(findChrome({ BOTLING_CHROME: "/opt/gone", PATH: "/usr/bin" }, have("/usr/bin/chromium"))).toBeNull();
  expect(findChrome({ PATH: "/usr/bin:/snap/bin" }, have("/snap/bin/chromium"))).toBe("/snap/bin/chromium");
  expect(findChrome({ PATH: "/usr/bin" }, have())).toBeNull();
  // The worker's own text never ends the page's script: every < in the data is escaped, and the drawing script's own too.
  const page = previewPage("var x = '</script>';", { text: "</script><script>alert(1)</script>", cards: { a: "<b>x</b>" } });
  expect(page.match(/<\/script>/g)).toHaveLength(2);
  expect(page).toContain("\\u003c/script>\\u003cscript>alert(1)");
});

it("prints with report --preview the report's length and the result numbers it shows more than once, with where", () => {
  const text = [
    "**v3 is 4.02%** against 5.92%. {#x}",
    "## Result {#s1}",
    "",
    "v3: 4.02% on 2,844 rows; p080 is 25.7%, chunk 512, 1024, on 12/8, 2026-12-08, T-01, `9.99%`, done in 676 ms.",
    "",
    '<render file="cards/kpi.html"/>',
    "",
    "## Pages {#s2}",
    "",
    "p080 again: 25.7%, and (2,844 rows); 676 ms; chunk 512, 1024.",
    "```",
    "9.99% in code",
    "```",
  ].join("\n");
  const kpi = "<style>.a{width:4.02%}</style><b>4.02%</b><svg><text>0%</text><text>5%</text><text>10%</text><text>15%</text>"
    + "<text>2%</text><circle><title>25.7%</title></circle><text>1.6</text><text>1.8</text><text>2.0</text></svg>";
  // The body: no render lines, ids, Markdown marks or white space.
  expect(bodyChars("## A {#s1}\n\n**ab** c\n\n<render file=\"cards/x.html\"/>\n- d | e")).toBe(6);
  // Axis ticks: an even run, written either way.
  expect([...tickValues(["0%", "5%", "10%", "15%", "4.02%", "1.6", "1.8", "2.0", "2.5"])].sort()).toEqual(["0%", "1.6", "1.8", "10%", "15%", "2.0", "5%"]);
  const repeats = repeatedNumbers(text, new Map([["kpi", kpi], ["unused", "<b>4.02%</b>"]]));
  // Ids, dates, settings, bare integers, code, styles, tooltips, ticks and an unplaced card are left out.
  expect(repeats).toEqual([
    { value: "4.02%", places: ["top", "s1", "cards/kpi.html"] },
    { value: "2,844", places: ["s1", "s2"] },
    { value: "25.7%", places: ["s1", "s2"] },
    { value: "676", places: ["s1", "s2"] },
  ]);
  expect(repeatLines([{ value: "10.1%", places: ["s1", "s2", "s2", "cards/kpi.html"] }])).toEqual(["10.1% — s1, s2 ×2, cards/kpi.html"]);
});
