import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { BotView } from "../../src/contract";
import { Layout } from "../../src/core/store/workspace";
import { CoreHarness, MAIN } from "../core-harness";
import { desktop, tempDir, until } from "../helpers";

type Entry = { kind: "begin"; uuid: string } | { kind: "tools"; names: string[] };
const fixture = join(desktop, "test", "fixtures", "fake-workflow-claude.mjs");

it.each(["after approval write", "after dispatch claim", "after provider receipt"] as const)("recovers Workflow begin %s", async cut => {
  const data = tempDir("workflow-start-recovery");
  const input = join(data, "provider.jsonl");
  const rows = (): Entry[] => existsSync(input) ? readFileSync(input, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const env = { BOTLING_FAKE_CLI: fixture, WORKFLOW_FIXTURE_LOG: input };
  const preload = join(data, "cut.cjs");
  const file = Layout.projectsFile(data);
  const beforeReceipt = cut !== "after provider receipt";
  if (beforeReceipt) {
    const launch = cut === "after approval write" ? "ready" : "attempted";
    writeFileSync(preload, `
      const fs = require("node:fs");
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        rename(from, to);
        if (to === ${JSON.stringify(file)} && JSON.parse(fs.readFileSync(to, "utf8")).some(row => row.workflow?.review?.launch === ${JSON.stringify(launch)})) {
          process.kill(process.pid, "SIGKILL");
        }
      };
    `);
  }
  let core = new CoreHarness(data, beforeReceipt ? { ...env, NODE_OPTIONS: "--require " + JSON.stringify(preload) } : env);
  try {
    const { botId } = await core.call({ type: "projects.add", folder: tempDir("workflow-start-project") });
    const { subBotId } = await core.call({
      type: "workflow.start", botId, goal: "Compare the reports", requestId: "647ccd98-38e9-4726-bb8e-558c878f2209",
    });
    await until(() => core.of("turn.finished").find(row => "botId" in row.event && row.event.botId === subBotId), { what: "planning turn completion" });
    const snapshot = async (): Promise<BotView> => (await core.call({ type: "chat.snapshot", botId })).bots.find((bot: BotView) => bot.id === subBotId);
    const review = (await snapshot()).workflow?.review;
    if (review?.state !== "pending") throw new Error("The fixture's plan was not persisted.");
    const command = { type: "workflow.control", botId, subBotId, action: "begin", planId: review.plan.id };
    if (cut === "after approval write") {
      await expect(core.call(command)).rejects.toThrow(/SIGKILL/);
      expect(rows().filter(row => row.kind === "begin")).toHaveLength(0);
    } else if (cut === "after dispatch claim") {
      // The response can race the claim, but the preload must be what actually killed the core.
      core.send(command);
      await until(() => core.child.signalCode === "SIGKILL", { what: "Core killed after claiming dispatch" });
    } else {
      await core.call(command);
      await until(() => rows().find(row => row.kind === "begin"), { what: "provider receipt of Workflow begin" });
    }
    await core.kill("SIGKILL");
    expect(core.child.signalCode).toBe("SIGKILL");
    core = new CoreHarness(data, env);
    expect((await snapshot()).workflow?.review).toMatchObject({
      state: "approved", launch: cut === "after approval write" ? "ready" : "attempted",
    });
    expect(rows().filter(row => row.kind === "begin")).toHaveLength(beforeReceipt ? 0 : 1);
    // Use the exact same confirmation identity, then resend the same wire ID as well.
    await core.call(command);
    for (let resend = 0; resend < 2; resend++) {
      const requestId = core.send(command, "duplicate-begin");
      await until(() => core.responses.get(requestId), { what: "replayed command response" });
      expect(core.responses.get(requestId)?.ok).toBe(true);
      core.responses.delete(requestId);
    }
    const chat = await core.chat(subBotId);
    expect(chat.messages.filter((message: { id: string }) => message.id === review.plan.id)).toHaveLength(1);
    if (cut === "after approval write") {
      await until(() => rows().find(row => row.kind === "begin"), { what: "retry reaching the provider" });
    }
    if (cut === "after provider receipt") {
      const reconcile = { ...command, action: "reconcile" };
      await expect(core.call(reconcile)).resolves.toEqual({ ok: true });
      await core.kill();
      core = new CoreHarness(data, env);
      await expect(core.call(reconcile)).resolves.toEqual({ ok: true });
      expect((await snapshot()).workflow?.review).toMatchObject({ state: "approved", launch: "attempted", reconciled: true });
      await core.call(command);
    }
    await core.kill();
    expect(rows().filter(row => row.kind === "begin")).toEqual(cut === "after dispatch claim"
      ? [] : [{ kind: "begin", uuid: review.plan.id }]);
  } finally { await core.kill(); }
});

it("exposes only reads and plan submission to the Claude SDK during planning after restart", async () => {
  const data = tempDir("workflow-planning-inventory");
  const log = join(data, "provider.jsonl");
  const env = { BOTLING_FAKE_CLI: fixture, WORKFLOW_FIXTURE_LOG: log };
  let core = new CoreHarness(data, env);
  try {
    const { botId } = await core.call({ type: "projects.add", folder: tempDir("workflow-planning-project") });
    const { subBotId } = await core.call({
      type: "workflow.start", botId, goal: "Compare the reports", requestId: "647ccd98-38e9-4726-bb8e-558c878f2209",
    });
    const settled = () => until(() => core.of("turn.finished").find(row => "botId" in row.event && row.event.botId === subBotId),
      { what: "planning turn completion" });
    await settled();
    await core.kill();
    core = new CoreHarness(data, env);
    await core.call({ type: "chat.send", botId: subBotId, text: "Recheck plan" });
    await settled();
    const rows: Entry[] = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const tools = rows.filter(row => row.kind === "tools");
    expect(tools).toHaveLength(2);
    for (const { names } of tools) {
      expect(names.toSorted()).toEqual([
        "app_browser_extract", "app_browser_requests", "app_browser_tabs", "app_component_usage", "app_list_models",
        "app_note_outline", "app_note_read", "app_note_search", "app_workflow_plan",
      ]);
    }
  } finally { await core.kill(); }
});


it.each([null, { state: "unknown-future-state" }])("quarantines an unreadable workflow review after reboot (%j)", async damaged => {
  const data = tempDir("workflow-invalid-review");
  const log = join(data, "provider.jsonl");
  const env = { BOTLING_FAKE_CLI: fixture, WORKFLOW_FIXTURE_LOG: log };
  const file = Layout.projectsFile(data);
  let core = new CoreHarness(data, env);
  try {
    const { botId } = await core.call({ type: "projects.add", folder: tempDir("workflow-invalid-project") });
    const { subBotId } = await core.call({
      type: "workflow.start", botId, goal: "Compare the reports", requestId: "647ccd98-38e9-4726-bb8e-558c878f2209",
    });
    await until(() => core.of("turn.finished").find(row => "botId" in row.event && row.event.botId === subBotId),
      { what: "planning turn completion" });
    await core.kill();
    const rows: { id: string; workflow?: Record<string, unknown> }[] = JSON.parse(readFileSync(file, "utf8"));
    const row = rows.find(row => row.id === subBotId)!;
    row.workflow = { ...row.workflow, review: damaged };
    writeFileSync(file, JSON.stringify(rows));
    const before = readFileSync(log, "utf8");
    core = new CoreHarness(data, env);
    const snapshot = await core.call({ type: "chat.snapshot", botId });
    expect(snapshot.bots.find((row: BotView) => row.id === subBotId)?.problem).toMatch(/workflow/i);
    await expect(core.call({ type: "chat.send", botId: subBotId, text: "Run the steps anyway" })).rejects.toThrow(/workflow/i);
    await core.kill();
    expect(readFileSync(log, "utf8")).toBe(before);
  } finally { await core.kill(); }
});

it("keeps planning text away from plugin reply hooks and emits execution replies normally", async () => {
  const data = tempDir("workflow-planning-plugin");
  const plugin = join(data, "plugins", "workflow-probe");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "package.json"), JSON.stringify({
    name: "workflow-probe", version: "1.0.0", engines: { ccb: "^2.0.0" }, ccb: { host: "host.mjs" },
  }));
  writeFileSync(join(plugin, "host.mjs"), `
    export function activate(ccb) {
      ccb.hooks.afterReply(message => message.text + " (filter observed)");
      ccb.bots.onReply((bot, reply) => ccb.notify("probe reply: " + reply));
      ccb.notify("probe ready");
    }
  `);
  const core = new CoreHarness(data, { BOTLING_FAKE_CLI: fixture, WORKFLOW_FIXTURE_LOG: join(data, "provider.jsonl"),
    WORKFLOW_FIXTURE_COMPLETE_BEGIN: "1" });
  try {
    const notices = async (): Promise<string[]> => (await core.chat(MAIN)).messages.filter(
      (message: { role: string }) => message.role === "notice").map((message: { text: string }) => message.text);
    await until(async () => (await notices()).some(text => text.includes("probe ready")));
    const { botId } = await core.call({ type: "projects.add", folder: tempDir("workflow-planning-plugin-project") });
    const { subBotId } = await core.call({
      type: "workflow.start", botId, goal: "Compare the reports", requestId: "647ccd98-38e9-4726-bb8e-558c878f2209",
    });
    await until(() => core.of("turn.finished").some(row => "botId" in row.event && row.event.botId === subBotId));
    const snapshot = await core.call({ type: "chat.snapshot", botId });
    const review = snapshot.bots.find((bot: BotView) => bot.id === subBotId)?.workflow?.review;
    expect(review?.state).toBe("pending");
    expect((await core.chat(subBotId)).messages).toContainEqual(expect.objectContaining({ text: "Plan ready." }));
    await core.call({ type: "workflow.control", botId, subBotId, action: "begin", planId: review.plan.id });
    await until(async () => (await notices()).some(text => text.includes("probe reply: Work started. (filter observed)")));
    expect(await notices()).not.toContainEqual(expect.stringContaining("probe reply: Plan ready."));
    const after = await core.call({ type: "chat.snapshot", botId });
    expect(after.bots.find((bot: BotView) => bot.id === subBotId)?.workflow?.review).toMatchObject({ state: "approved", launch: "settled" });
  } finally { await core.kill(); }
});
