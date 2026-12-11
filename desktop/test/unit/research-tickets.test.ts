import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { CoreHarness, MAIN } from "../core-harness";
import { desktop, tempDir, until } from "../helpers";
import { saveProjectRow } from "../../src/core/projects";
import { projectProfile } from "../../src/core/store/workspace";
import { panelReportNavigation } from "../../src/main/card-page";
import { createTicket, listTickets } from "../../builtin-plugins/botling.tickets/src/store";

const PLUGIN = "botling.tickets";
const PROJECT = "B0000000-0000-4000-8000-000000000001";
const built = join(desktop, "out", "builtin-plugins", PLUGIN);
const cli = join(built, "bin", "ticket.mjs");
const exec = promisify(execFile);
const ticket = (text = "為什麼 SPD 的結果不同？") => ({
  requestId: randomUUID(), text, type: "不懂的問題" as const, parentId: null, judgement: false,
});

let core: CoreHarness | undefined;
afterEach(async () => { await core?.kill(); core = undefined; });

it("wakes the project coordinator from the shipped tab, hands off to Codex, and receives the user's own review words", async () => {
  const dir = tempDir("ticket-core");
  const folder = tempDir("ticket-project");
  const row = { id: PROJECT, folder, name: "Research", avatar: "triangle" };
  saveProjectRow(dir, row);
  const bot = projectProfile(dir, row);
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
  const submission = ticket("/worker Examine the SPD baseline");
  const [first, repeated] = await Promise.all([call("submit", { submission }), call("submit", { submission })]);
  expect(first.id).toBe("T-01");
  expect(repeated.id).toBe(first.id);
  expect((await call("list"))).toMatchObject([{ id: "T-01", text: submission.text, delivery: "sent" }]);
  const logged = () => existsSync(log)
    ? readFileSync(log, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as { kind: string; text: string })
    : [];
  await until(() => logged().some(line => line.kind === "worker" && line.text.includes("Examine the SPD baseline")));
  expect(logged().filter(line => line.kind === "turn" && line.text.includes(submission.text))).toHaveLength(1);
  expect(logged().find(line => line.kind === "turn")?.text).toContain("〔研究工單 新工單 T-01〕");
  expect((await app.chat(PROJECT)).messages).not.toContainEqual(expect.objectContaining({ role: "user", text: submission.text }));

  await exec(process.execPath, [cli, "--project", folder, "state", "T-01", "待審視"]);
  const review = { ...ticket("走 A"), parentId: "T-01", judgement: true };
  await expect(call("submit", { submission: review })).resolves.toMatchObject({ id: "T-02", parentId: "T-01", delivery: "sent" });
  writeFileSync(gate, "");
  await until(() => logged().some(line => line.kind === "turn" && line.text.includes("審視 T-01") && line.text.split("\n\n").includes("走 A")));
  expect((await app.chat(PROJECT)).messages).not.toContainEqual(expect.objectContaining({ role: "user", text: review.text }));
  writeFileSync(judgeGate, "");
}, 25_000);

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
  const attach = () => exec(process.execPath, [cli, "--project", folder, "report", created.id]);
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


it("allows only a direct plugin panel to place its inline report iframe", () => {
  const panel = { url: "botling-card://page/PANEL", childOfApp: true };
  const isPanel = (token: string) => token === "PANEL";
  expect(panelReportNavigation("about:srcdoc", panel, true, isPanel)).toBe(true);
  expect(panelReportNavigation("about:srcdoc", panel, false, isPanel)).toBe(false);
  expect(panelReportNavigation("about:srcdoc", { ...panel, childOfApp: false }, true, isPanel)).toBe(false);
  expect(panelReportNavigation("about:srcdoc", { ...panel, url: "botling-card://page/CARD" }, true, isPanel)).toBe(false);
  expect(panelReportNavigation("https://example.invalid", panel, true, isPanel)).toBe(false);
});
