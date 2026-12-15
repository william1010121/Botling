// Sub bots: a running subagent moved out into a hidden bot under its project bot. The tag, the hand-off
// (wait, force only on timeout, handoff.md written by the app), the hidden bot's profile and view, what
// every walk over the bots skips, and what the project bot wakes with.
import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BotView } from "../../src/contract";
import { Core } from "../../src/core/server";
import { Bot } from "../../src/core/bot";
import { parseReply, unsupportedRequest } from "../../src/core/reply";
import { botPrompts, desktopPrompts, RELAY_PREFIX, SUB_BOT_RELAY_PREFIX } from "../../src/core/prompts";
import { saveProjectRow } from "../../src/core/projects";
import { fallbackHandoff, handoffFile, progressFile, progressStatus, runHandoff, safeToken, subBotBriefing, subBotEngine, wrapUpMessage, type HandoffPorts } from "../../src/core/sub-bots";
import { Layout, projectProfile } from "../../src/core/store/workspace";
import { MAIN_BOT_ID, newId, toSwiftDate } from "../../src/core/store/records";
import { tempDir } from "../helpers";
import { coreInternals } from "../helpers/typed-fakes";
import type { Engine } from "../../src/core/heads";

const PROJECT = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const SUB = "A1B2C3D4-0000-4000-8000-000000000001";

describe("the <sub-bot> tag", () => {
  it("is read from the tail of a reply and taken out of the text", () => {
    const parsed = parseReply('Moved to the settings bot.\n<sub-bot name="Settings page" subagent="a1b2c3"/>');
    expect(parsed.body).toBe("Moved to the settings bot.");
    expect(parsed.requests).toEqual([{ kind: "subBot", name: "Settings page", subagent: "a1b2c3", note: "" }]);
  });
  it("may carry words, in either attribute order, and ignores one in code or missing an attribute", () => {
    expect(parseReply("<sub-bot subagent='x1' name='API'>keep the schema</sub-bot>").requests).toEqual([{ kind: "subBot", name: "API", subagent: "x1", note: "keep the schema" }]);
    expect(parseReply('`<sub-bot name="A" subagent="b"/>`').requests).toEqual([]);
    expect(parseReply('```\n<sub-bot name="A" subagent="b"/>\n```').requests).toEqual([]);
    expect(parseReply('<sub-bot name="A"/>').requests).toEqual([]);
    expect(parseReply('<sub-bot name="A"/>').body).toBe("");
  });
  it("with no subagent, the words inside the tag are the first task of a new sub bot (and an engine may be named)", () => {
    expect(parseReply('Started.\n<sub-bot name="Docs">Write the README</sub-bot>').requests).toEqual([{ kind: "subBot", name: "Docs", subagent: "", note: "Write the README" }]);
    expect(parseReply('<sub-bot name="Docs" engine="Codex">Write the README</sub-bot>').requests).toEqual([{ kind: "subBot", name: "Docs", subagent: "", note: "Write the README", engine: "codex" }]);
    expect(parseReply('<sub-bot name="Docs">   </sub-bot>').requests).toEqual([]);
    expect(parseReply('<sub-bot name="Docs" subagent="x1">hi</sub-bot>').requests).toEqual([{ kind: "subBot", name: "Docs", subagent: "x1", note: "hi" }]);
  });
  it("says out loud, never silently, what an engine that cannot do it was refused", () => {
    expect(unsupportedRequest({ kind: "subBot", name: "A", subagent: "b", note: "" })).toMatch(/sub bot/);
  });
});

function ports(over: Partial<HandoffPorts> & { statuses?: HandoffPorts["status"] extends () => infer R ? R[] : never }) {
  let t = 0;
  const statuses = [...(over.statuses ?? ["completed"])];
  const calls: string[] = [];
  let text: string | null = null;
  const p: HandoffPorts = {
    status: () => (statuses.length > 1 ? statuses.shift()! : statuses[0]!),
    forceStop: async () => { calls.push("force"); statuses.splice(0, statuses.length, "stopped"); },
    fallbackText: (reason) => { calls.push("fallback"); return `FALLBACK ${reason}`; },
    written: () => text !== null && text.trim().length > 0,
    write: (value) => { text = value; calls.push("write"); },
    sleep: async (ms) => { t += ms; },
    now: () => t,
    waitMs: 1_000, pollMs: 100,
    ...over,
  };
  return { p, calls, text: () => text, setText: (value: string) => { text = value; } };
}

describe("the hand-off wait", () => {
  it("lets a subagent that wrote handoff.md and ended go, with nothing forced or written by the app", async () => {
    const h = ports({ statuses: ["running", "running", "completed"] });
    h.setText("# handoff\nnext: x");
    expect(await runHandoff(h.p)).toEqual({ outcome: "ended", wroteFallback: false });
    expect(h.calls).toEqual([]);
  });
  it("stops the whole turn and writes handoff.md itself when the subagent is still running at the deadline", async () => {
    const h = ports({ statuses: ["running"] });
    expect(await runHandoff(h.p)).toEqual({ outcome: "forced", wroteFallback: true });
    expect(h.calls).toEqual(["force", "fallback", "write"]);
    expect(h.text()).toContain("did not end in time");
  });
  it("keeps a handoff.md the subagent wrote before it was cut off", async () => {
    const h = ports({ statuses: ["running"] });
    h.setText("partial but real");
    expect(await runHandoff(h.p)).toEqual({ outcome: "forced", wroteFallback: false });
    expect(h.text()).toBe("partial but real");
  });
  it("writes the file when the subagent ended without writing one, without stopping anything", async () => {
    const h = ports({ statuses: ["completed"] });
    expect(await runHandoff(h.p)).toEqual({ outcome: "ended", wroteFallback: true });
    expect(h.calls).toEqual(["fallback", "write"]);
  });
  it("waits no longer than waitMs", async () => {
    const h = ports({ statuses: ["running"], waitMs: 90_000, pollMs: 500 });
    let slept = 0;
    h.p.sleep = async (ms) => { slept += ms; };
    let t = 0; h.p.now = () => (t += 0) + slept;
    await runHandoff(h.p);
    expect(slept).toBe(90_000);
  });
});

describe("the hand-off for Codex and Antigravity workers", () => {
  it("asks a running Codex worker to wrap up once, then waits for it like a Claude subagent", async () => {
    let asked = 0;
    const h = ports({ statuses: ["running", "running", "completed"], ask: () => { asked++; } });
    h.setText("# handoff");
    expect(await runHandoff(h.p)).toEqual({ outcome: "ended", wroteFallback: false });
    expect(asked).toBe(1);
    expect(h.calls).toEqual([]);
  });
  it("does not ask a worker that already ended", async () => {
    let asked = 0;
    const h = ports({ statuses: ["completed"], ask: () => { asked++; } });
    expect(await runHandoff(h.p)).toEqual({ outcome: "ended", wroteFallback: true });
    expect(asked).toBe(0);
  });
  it("cancels a Codex worker that ignores the request at the deadline and writes handoff.md from its record", async () => {
    let asked = 0;
    const h = ports({ statuses: ["running"], ask: () => { asked++; } });
    expect(await runHandoff(h.p)).toEqual({ outcome: "forced", wroteFallback: true });
    expect(asked).toBe(1);
    expect(h.calls).toEqual(["force", "fallback", "write"]);
    expect(h.text()).toContain("did not end in time");
  });
  it("stops a worker that takes no message (Antigravity, busy) at once, without waiting", async () => {
    let slept = 0;
    const h = ports({ statuses: ["running"], stopAtOnce: true, sleep: async () => { slept++; } });
    expect(await runHandoff(h.p)).toEqual({ outcome: "forced", wroteFallback: true });
    expect(slept).toBe(0);
    expect(h.calls).toEqual(["force", "fallback", "write"]);
    expect(h.text()).toContain("cannot take a message");
  });
  it("keeps a handoff.md an Antigravity worker wrote before it was stopped", async () => {
    const h = ports({ statuses: ["running"], stopAtOnce: true });
    h.setText("real");
    expect(await runHandoff(h.p)).toEqual({ outcome: "forced", wroteFallback: false });
    expect(h.text()).toBe("real");
  });
  it("the wrap-up request names the file and says to end", () => {
    const text = wrapUpMessage("/p/.bot/subagents/t1/handoff.md");
    expect(text).toContain("/p/.bot/subagents/t1/handoff.md");
    expect(text).toMatch(/end your turn/);
  });
  it("a sub bot runs on the worker's engine when its project bot has it, else on the project bot's own, with a note", () => {
    expect(subBotEngine("codex", { engine: "claude", heads: ["claude", "codex"] })).toEqual({ engine: "codex", note: "" });
    expect(subBotEngine("agy", { engine: "agy", heads: ["agy"] })).toEqual({ engine: "agy", note: "" });
    const fallback = subBotEngine("codex", { engine: "agy", heads: ["agy"] });
    expect(fallback.engine).toBe("agy");
    expect(fallback.note).toMatch(/Codex/);
    expect(fallback.note).toMatch(/Antigravity/);
  });
  it("handoff.md names where a Codex worker's own record is", () => {
    const text = fallbackHandoff({ name: "X", description: "d", prompt: "p", steps: [], status: "stopped", result: "", reason: "r", engine: "codex", id: "task-1", threadId: "thr-9", run: 2 });
    expect(text).toContain("Codex worker (task task-1, run 2, thread thr-9)");
    expect(fallbackHandoff({ name: "X", description: "d", prompt: "p", steps: [], status: "stopped", result: "", reason: "r", engine: "claude" })).not.toContain("worker");
  });
});

describe("handoff.md written by the app", () => {
  it("lists what it was asked and what it is known to have done, from its recorded steps", () => {
    const text = fallbackHandoff({
      name: "Settings", description: "build the settings page", prompt: "Build the settings page with tabs", status: "stopped", result: "",
      reason: "the subagent did not end in time.",
      steps: [
        { id: "1", kind: "tool", tool: "Edit", title: "settings.tsx", done: true, failed: false },
        { id: "2", kind: "tool", tool: "Bash", title: "npm test", done: true, failed: true },
        { id: "3", kind: "text", title: "tabs done, api next", done: true, failed: false },
      ],
    });
    expect(text).toContain("# Handoff: Settings");
    expect(text).toContain("Build the settings page with tabs");
    expect(text).toContain("- Edit: settings.tsx");
    expect(text).toContain("- Bash: npm test (failed)");
    expect(text).toContain("tabs done, api next");
    expect(text).toContain("## Next steps");
  });
  it("puts files under the shared folder's .bot/subagents/<id>/, with an id that cannot leave it", () => {
    expect(handoffFile("/p/", "abc-1")).toBe("/p/.bot/subagents/abc-1/handoff.md");
    expect(progressFile("/p", "abc-1")).toBe("/p/.bot/subagents/abc-1/progress.md");
    expect(safeToken("../../etc/x")).toBe("______etc_x");
    expect(handoffFile("/p", "../../x")).not.toContain("..");
  });
  it("reads a progress file's status and lists sub bots for the wake note", () => {
    expect(progressStatus("Status: Done\nmore")).toBe("done");
    expect(progressStatus("nothing")).toBeNull();
    expect(subBotBriefing([])).toBe("");
    const note = subBotBriefing([{ name: "Settings", progress: "/p/.bot/subagents/a/progress.md", working: true, status: "working" }]);
    expect(note).toContain("Settings (working) (working now): progress file /p/.bot/subagents/a/progress.md");
    expect(note).toContain("do not wake it");
  });
  it("tells a project bot how to message a sub bot: a line starting with @ and its exact name (eeg thought it could not)", () => {
    const note = subBotBriefing([{ name: "sess-align-validation", progress: "/p/progress.md", working: true, status: "working" }]);
    expect(note).toContain('@sess-align-validation');
    expect(note).toMatch(/start a line of your reply with @ and its exact name/);
    // The tools a model reaches for first do not reach a sub bot; say so, so it does not do the job itself instead.
    expect(note).toMatch(/SendMessage and app_send_message do not reach a sub bot/);
    expect(note).toMatch(/do not do its job yourself/);
  });
  it("tells a project bot the full name, @Parent/Sub, for a sub bot whose name another bot also has", () => {
    const note = subBotBriefing([{ name: "TLA", progress: "/p/progress.md", working: false, status: null }], "botling");
    expect(note).toContain('"@botling/TLA ..."');
  });
});

function fixture(extra: { sub?: boolean; subName?: string } = {}) {
  const dir = tempDir("sub-bot");
  const folder = tempDir("sub-bot-project");
  mkdirSync(join(folder, ".bot"), { recursive: true });
  saveProjectRow(dir, { id: PROJECT, name: "botling", folder, avatar: "triangle" });
  if (extra.sub !== false) saveProjectRow(dir, { id: SUB, name: extra.subName ?? "Settings page", folder, avatar: "triangle", job: "Continue the settings page", parent: PROJECT, createdAt: 1_700_000_000_000, handoff: "a1b2c3" });
  const events: any[] = [];
  const open = (more: Record<string, unknown> = {}) => new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit(event) { events.push(event); }, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0, ...more });
  return { dir, folder, events, open };
}
const bots = (core: Core): Map<string, Bot> => core.bots;

describe("a sub bot in the core", () => {
  it("is a full bot hidden from the left column: its view names its project bot, and the project bot's rows list it", async () => {
    const h = fixture(), core = h.open();
    try {
      const snapshot = core.snapshot();
      const sub = snapshot.bots.find((bot) => bot.id === SUB)!;
      expect(BotView.safeParse(sub).success).toBe(true);
      expect(sub.parent).toBe(PROJECT);
      expect(snapshot.bots.find((bot) => bot.id === PROJECT)!.parent ?? null).toBeNull();
      const row = snapshot.bots.find((bot) => bot.id === PROJECT)!.subagentRows.find((r) => r.id === SUB)!;
      expect(row).toMatchObject({ subBot: SUB, title: "Settings page", status: "running", prompt: "Continue the settings page" });
      expect(sub.subagentRows).toEqual([]);
    } finally { await core.shutdown(); }
  });

  it("shares the folder but keeps its own notes, memory and tools; the project bot has no worktree for it", () => {
    const profile = projectProfile("/data", { id: SUB, name: "S", folder: "/tmp", avatar: "x", job: "j", parent: PROJECT });
    expect(profile.parent).toBe(PROJECT);
    expect(profile.memoryPath).toBe(`.bot/sub-bots/${SUB}/memory.md`);
    expect(profile.tools).toContain("Bash");
    expect(profile.role).toBe("bot");
  });

  it("is skipped by every walk over the bots: briefing, inboxes, waiting, whiteboard", async () => {
    const h = fixture(), core = h.open();
    try {
      expect(core.projectBriefing()).not.toContain("Settings page");
      expect(core.projectBriefing()).toContain("botling");
      // The folder's inbox is the project bot's: delivered once, to it, never to the sub bot.
      writeFileSync(join(h.folder, ".bot", "inbox.md"), "do the thing");
      const relayed: string[] = [];
      for (const [id, bot] of bots(core)) vi.spyOn(bot, "relay").mockImplementation(() => { relayed.push(id); return { messageId: "m", turnId: "t" }; });
      core.deliverInboxes();
      expect(relayed).toEqual([PROJECT]);
      expect(core.waiting().items.map((item) => item.botId)).not.toContain(SUB);
      expect(await core.addProject(h.folder)).toEqual({ botId: PROJECT, added: false });
    } finally { await core.shutdown(); }
  });

  it("is listed in the project bot's wake note with its progress file, and only there", async () => {
    const h = fixture(), core = h.open();
    try {
      mkdirSync(join(h.folder, ".bot", "subagents", "a1b2c3"), { recursive: true });
      writeFileSync(progressFile(h.folder, "a1b2c3"), "Status: working\n");
      const note = coreInternals(core).subBotNote(core.profiles.find((p) => p.id === PROJECT)!);
      expect(note).toContain(`Settings page (working): progress file ${progressFile(h.folder, "a1b2c3")}`);
      expect(coreInternals(core).subBotNote(core.profiles.find((p) => p.id === SUB)!)).toBe("");
    } finally { await core.shutdown(); }
  });

  it("keeps workflow chats lightweight and reports their state without progress files", async () => {
    const h = fixture({ sub: false }), core = h.open();
    try {
      await core.handle({ type: "boot.commit" }, new AbortController().signal);
      const parent = bots(core).get(PROJECT)!;
      const workflow = { startedAt: 123 };
      const id = core.makeSubBot(parent.profile, "Compare", "Compare results", undefined, parent.engine, { workflow });
      const sub = bots(core).get(id)!;
      sub.add({ id: newId(), date: toSwiftDate(), role: "bot", text: "Comparison in progress." });
      for (const dir of ["sub-bots", "subagents"]) expect(existsSync(join(h.folder, ".bot", dir, id))).toBe(false);
      expect(sub.profile).toMatchObject({ workflow });
      const note = coreInternals(core).subBotNote(parent.profile);
      expect(note).toContain("Compare");
      expect(note).toContain("Comparison in progress.");
      expect(note).not.toContain("progress.md");
      Object.assign(sub.profile.workflow!, { endedAt: 456, outcome: "failed" });
      expect(parent.view().subagentRows).toContainEqual(expect.objectContaining({ subBot: id, status: "failed", endedAt: 456 }));
      expect(coreInternals(core).subBotNote(parent.profile)).not.toContain("Compare");
      const prompts = botPrompts({ profile: sub.profile });
      expect(prompts.system).not.toMatch(/memory\.md|routines\.cron|progress\.md/);
    } finally { await core.shutdown(); }
  });

  it("removing the project bot removes its sub bots", async () => {
    const h = fixture(), core = h.open();
    try {
      await core.removeBot(PROJECT);
      expect(bots(core).has(SUB)).toBe(false);
      expect(core.snapshot().bots.map((bot) => bot.id)).not.toContain(SUB);
    } finally { await core.shutdown(); }
  });

  it("tells its project bot once when its progress file says done", async () => {
    const h = fixture(), core = h.open();
    try {
      mkdirSync(join(h.folder, ".bot", "subagents", "a1b2c3"), { recursive: true });
      const parent = bots(core).get(PROJECT)!;
      const notice = vi.spyOn(parent, "appNotice");
      const note = vi.spyOn(parent, "queueNote");
      const sub = bots(core).get(SUB)!;
      writeFileSync(progressFile(h.folder, "a1b2c3"), "Status: working\n");
      core.subBotReplied(sub);
      expect(notice).not.toHaveBeenCalled();
      writeFileSync(progressFile(h.folder, "a1b2c3"), "Status: done\nall shipped\n");
      core.subBotReplied(sub);
      core.subBotReplied(sub);
      expect(notice).toHaveBeenCalledTimes(1);
      expect(note.mock.calls[0]![0]).toContain("Settings page");
    } finally { await core.shutdown(); }
  });

  it("is called into its project bot's chat by a line of the project bot's reply that starts with @ and its name, and by yours", async () => {
    const h = fixture({ subName: "bench-correction" }), core = h.open();
    try {
      const parent = bots(core).get(PROJECT)!;
      const sub = bots(core).get(SUB)!;
      const asked: string[] = [];
      vi.spyOn(sub, "groupTurn").mockImplementation(async (text: string) => { asked.push(text); return { kind: "busy" }; });
      vi.spyOn(parent, "appNotice").mockImplementation(() => "n");
      // The eeg reply of 2026-11-02 01:36 (Claude, 7 steps and a subagent card above it): the @ line is its third paragraph.
      const text = [
        "都確認過了。2080 Ti 的實驗沒有因為 Botling 重啟而中斷：2a 主實驗和靜息基線對齊在 01:30 已經跑完，OpenBMI 正在跑。我已經叫回那個 worker，讓它接著等結果、寫報告，每 30 分鐘的自動檢查也重新設好了，下一次在 01:53。",
        "",
        "4090-2 有一個問題：gctnet 的 EMG 舊切分昨天 17:57 就因為 GPU 記憶體不足掛掉了，狀態檔卻一直顯示「執行中、0 epoch」，sub bot 從 16:40 起也沒再更新進度，所以我請它接手。",
        "",
        "@bench-correction Botling 剛重啟過，請照 4090-2 上的狀態接續工作，不要重跑已完成的部分。另外 `gctnet_EMG_old_s0` 在 17:57 OOM 掛掉了（log 在 ~/eeg-bench-baselines/logs/gctnet_EMG_old_s0.log），dispatcher 卻還把它算成 running 0ep，請在 GPU 記憶體有空時重新排進佇列。之後每 30 分鐘更新一次 progress.md。",
      ].join("\n");
      core.conversations.receiveBotMention({ id: "R1", role: "bot", text, date: 0 }, parent);
      await vi.waitFor(() => expect(asked).toHaveLength(1));
      expect(asked[0]).toContain("Botling 剛重啟過，請照 4090-2 上的狀態接續工作");
      expect(JSON.parse(readFileSync(join(h.dir, "bot-mentions.json"), "utf8"))).toMatchObject([{ sender: PROJECT, recipient: SUB }]);
      // Yours in its project bot's chat calls it in too; from any other chat it is not there to call.
      expect(core.conversations.calledIn("@bench-correction 你有收到嗎", PROJECT).map((m) => m.id)).toEqual([SUB]);
      expect(core.conversations.calledIn("@bench-correction 你有收到嗎", MAIN_BOT_ID)).toEqual([]);
    } finally { vi.restoreAllMocks(); await core.shutdown(); }
  });

  it("is called in by a sub bot's reply that starts a line with @ and a project bot's name", async () => {
    const h = fixture({ subName: "bench-correction" }), core = h.open();
    try {
      const parent = bots(core).get(PROJECT)!;
      const sub = bots(core).get(SUB)!;
      const asked: string[] = [];
      vi.spyOn(parent, "groupTurn").mockImplementation(async (text: string) => { asked.push(text); return { kind: "busy" }; });
      vi.spyOn(sub, "appNotice").mockImplementation(() => "n");
      core.conversations.receiveBotMention({ id: "R2", role: "bot", text: `@${parent.profile.name} please fetch the data`, date: 0 }, sub);
      await vi.waitFor(() => expect(asked).toHaveLength(1));
      expect(asked[0]).toContain("please fetch the data");
    } finally { vi.restoreAllMocks(); await core.shutdown(); }
  });
});

describe("making a sub bot directly", () => {
  async function direct(request: { name: string; note: string; engine?: string }, over: { heads?: Engine[]; parentId?: string } = {}) {
    const h = fixture({ sub: false }), core = h.open();
    const parent = bots(core).get(over.parentId ?? PROJECT)!;
    if (over.heads) vi.spyOn(parent, "headEngines", "get").mockReturnValue(over.heads);
    const notices: string[] = [];
    vi.spyOn(parent, "appNotice").mockImplementation((text: string) => { notices.push(text); return "n"; });
    vi.spyOn(parent, "queueNote").mockImplementation(() => {});
    const relays: { text: string; id: string }[] = [];
    vi.spyOn(Bot.prototype, "relay").mockImplementation(function (this: Bot, text: string) { relays.push({ text, id: this.id }); return { messageId: "m", turnId: "t" }; });
    await core.subBotRequested(parent, { subagent: "", ...request });
    return { h, core, notices, relays, subs: [...bots(core).values()].filter((bot) => bot.profile.parent) };
  }

  it("makes a hidden sub bot under the project bot and sends it the task, with no subagent involved", async () => {
    const r = await direct({ name: "Docs", note: "Write the README" });
    try {
      expect(r.subs).toHaveLength(1);
      const sub = r.subs[0]!;
      expect(sub.profile.parent).toBe(PROJECT);
      expect(sub.profile.name).toBe("Docs");
      expect(sub.profile.folder).toBe(r.h.folder);
      expect(sub.profile.job).toBe("Write the README");
      const progress = progressFile(r.h.folder, sub.id);
      expect(readFileSync(progress, "utf8")).toBe("Status: working\n");
      expect(r.relays).toHaveLength(1);
      expect(r.relays[0]!.id).toBe(sub.id);
      expect(r.relays[0]!.text).toContain("Write the README");
      expect(r.relays[0]!.text).toContain(progress);
      expect(r.notices.join("\n")).toContain('Made the sub bot "Docs"');
      const rows = JSON.parse(readFileSync(join(r.h.dir, "projects.json"), "utf8"));
      const row = rows.find((x: any) => x.id === sub.id);
      expect(row).toMatchObject({ parent: PROJECT });
      expect(row.handoff).toBeUndefined();
      expect(r.core.snapshot().bots.find((bot) => bot.id === PROJECT)!.subagentRows.some((x) => x.subBot === sub.id)).toBe(true);
      // Its progress file is found again for the wake note.
      expect(coreInternals(r.core).subBotNote(r.core.profiles.find((p) => p.id === PROJECT)!)).toContain(`Docs (working): progress file ${progress}`);
    } finally { vi.restoreAllMocks(); await r.core.shutdown(); }
  });

  it("runs on an engine the project bot has when one is named, else on the project bot's own, saying so", async () => {
    const named = await direct({ name: "Docs", note: "t", engine: "codex" }, { heads: ["claude", "codex"] });
    try {
      expect(named.subs[0]!.engine).toBe("codex");
    } finally { vi.restoreAllMocks(); await named.core.shutdown(); }
    const missing = await direct({ name: "Docs", note: "t", engine: "agy" }, { heads: ["claude"] });
    try {
      expect(missing.subs[0]!.engine).toBe("claude");
      expect(missing.notices.join("\n")).toContain("not one of this project bot's engines");
    } finally { vi.restoreAllMocks(); await missing.core.shutdown(); }
  });

  it("is refused out loud for the main bot and for a sub bot", async () => {
    const main = await direct({ name: "Docs", note: "t" }, { parentId: MAIN_BOT_ID });
    try {
      expect(main.subs).toHaveLength(0);
      expect(main.notices.join("\n")).toContain("No sub bot was made");
    } finally { vi.restoreAllMocks(); await main.core.shutdown(); }
    const h = fixture(), core = h.open();
    try {
      const sub = bots(core).get(SUB)!;
      const notices: string[] = [];
      vi.spyOn(sub, "appNotice").mockImplementation((text: string) => { notices.push(text); return "n"; });
      vi.spyOn(sub, "queueNote").mockImplementation(() => {});
      const before = bots(core).size;
      await core.subBotRequested(sub, { name: "X", subagent: "", note: "t" });
      expect(bots(core).size).toBe(before);
      expect(notices.join("\n")).toContain("cannot make another sub bot");
    } finally { vi.restoreAllMocks(); await core.shutdown(); }
  });
});

describe("a sub bot's engine when none is named or the worker's is not the bot's: the main head the user chose", () => {
  /** The project bot as if created on codex, with heads codex and claude, its main head `answerWith` (null: none chosen). */
  function onCodex(parent: Bot, answerWith: Engine | null) {
    Object.defineProperty(parent, "engine", { value: "codex" });
    vi.spyOn(parent, "headEngines", "get").mockReturnValue(["codex", "claude"]);
    vi.spyOn(parent, "headsSettings", "get").mockReturnValue({ ...parent.headsSettings, engines: ["codex", "claude"], answerWith });
  }
  async function made(answerWith: Engine | null, request: { subagent: string; note: string; engine?: string }, workerEngine?: Engine) {
    const h = fixture({ sub: false }), core = h.open();
    const parent = bots(core).get(PROJECT)!;
    onCodex(parent, answerWith);
    if (workerEngine) {
      vi.spyOn(parent, "findSubagent").mockReturnValue({ id: "w1", status: "completed", head: "claude", engine: workerEngine, description: "d", prompt: "p", result: "done", steps: [], threadId: null, run: null });
      vi.spyOn(parent, "handoffMode").mockReturnValue("stop");
    }
    const notices: string[] = [];
    vi.spyOn(parent, "appNotice").mockImplementation((text: string) => { notices.push(text); return "n"; });
    vi.spyOn(parent, "queueNote").mockImplementation(() => {});
    vi.spyOn(Bot.prototype, "relay").mockImplementation(() => ({ messageId: "m", turnId: "t" }));
    try {
      await core.subBotRequested(parent, { name: "Docs", ...request });
      return { engines: [...bots(core).values()].filter((bot) => bot.profile.parent).map((bot) => bot.engine), notices };
    } finally { vi.restoreAllMocks(); await core.shutdown(); }
  }

  it("<sub-bot> with no engine: created on codex, main head claude: claude", async () => {
    expect((await made("claude", { subagent: "", note: "Write the README" })).engines).toEqual(["claude"]);
  });

  it("<sub-bot engine=\"codex\">: the named engine still wins over the main head", async () => {
    expect((await made("claude", { subagent: "", note: "t", engine: "codex" })).engines).toEqual(["codex"]);
  });

  it("<sub-bot> with an engine that is not one: the main head, and the notice names it", async () => {
    const r = await made("claude", { subagent: "", note: "t", engine: "gpt" });
    expect(r.engines).toEqual(["claude"]);
    expect(r.notices.join("\n")).toContain("so the sub bot runs on Claude");
  });

  it("no main head chosen: as before, the first engine (codex)", async () => {
    expect((await made(null, { subagent: "", note: "t" })).engines).toEqual(["codex"]);
  });

  it("a moved worker whose engine the bot lacks (Antigravity): the main head; one it has (codex): its own", async () => {
    expect((await made("claude", { subagent: "w1", note: "" }, "agy")).engines).toEqual(["claude"]);
    expect((await made("claude", { subagent: "w1", note: "" }, "codex")).engines).toEqual(["codex"]);
  });
});

describe("making a sub bot from a subagent", () => {
  type Found = NonNullable<ReturnType<Bot["findSubagent"]>>;
  const found = (over: Partial<Found> = {}): Found => ({ id: "toolu_1", status: "running", head: "claude", engine: "claude", description: "build settings", prompt: "Build the settings page", result: "", steps: [], threadId: null, run: null, ...over });

  async function run(opts: { statuses: Found["status"][]; head?: Engine; engine?: Engine; subagent?: unknown; handoffBefore?: boolean; parentId?: string; mode?: "ask" | "steer" | "stop"; heads?: Engine[]; over?: Partial<Found>; wrapUp?: (text: string, statuses: Found["status"][]) => void; waitMs?: number }) {
    const h = fixture({ sub: false }), core = h.open({ subBotWaitMs: opts.waitMs ?? 100 });
    const parent = bots(core).get(opts.parentId ?? PROJECT)!;
    const statuses = [...opts.statuses];
    const lookup = opts.subagent === null ? () => null : () => found({ status: statuses.length > 1 ? statuses.shift()! : statuses[0]!, ...(opts.head ? { head: opts.head } : {}), ...(opts.engine ? { engine: opts.engine } : {}), ...(opts.over ?? {}) });
    vi.spyOn(parent, "findSubagent").mockImplementation(lookup);
    vi.spyOn(parent, "handoffMode").mockImplementation(() => opts.mode ?? "ask");
    if (opts.heads) vi.spyOn(parent, "headEngines", "get").mockReturnValue(opts.heads);
    const asks: string[] = [];
    vi.spyOn(parent, "askForHandoff").mockImplementation((_id: string, text: string) => { asks.push(text); opts.wrapUp?.(text, statuses); return true; });
    const stop = vi.spyOn(parent, "stopForHandoff").mockImplementation(async () => { statuses.splice(0, statuses.length, "stopped"); });
    const notices: string[] = [];
    vi.spyOn(parent, "appNotice").mockImplementation((text: string) => { notices.push(text); return "n"; });
    vi.spyOn(parent, "queueNote").mockImplementation(() => {});
    const relays: { text: string; id: string }[] = [];
    vi.spyOn(Bot.prototype, "relay").mockImplementation(function (this: Bot, text: string) { relays.push({ text, id: this.id }); return { messageId: "m", turnId: "t" }; });
    const file = handoffFile(h.folder, "agent-1");
    if (opts.handoffBefore) { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, "# written by the subagent\nnext: finish tabs"); }
    await core.subBotRequested(parent, { name: "Settings page", subagent: "agent-1", note: "" });
    return { h, core, notices, relays, stop, asks, file, subs: [...bots(core).values()].filter((bot) => bot.profile.parent) };
  }

  it("a subagent that wrote its handoff and ended becomes a hidden sub bot that is told to read it", async () => {
    const r = await run({ statuses: ["running", "completed"], handoffBefore: true });
    try {
      expect(r.stop).not.toHaveBeenCalled();
      expect(r.subs).toHaveLength(1);
      const sub = r.subs[0]!;
      expect(sub.profile.parent).toBe(PROJECT);
      expect(sub.profile.folder).toBe(r.h.folder);
      expect(readFileSync(r.file, "utf8")).toContain("written by the subagent");
      expect(readFileSync(progressFile(r.h.folder, "agent-1"), "utf8")).toBe("Status: working\n");
      expect(r.relays).toHaveLength(1);
      expect(r.relays[0]!.id).toBe(sub.id);
      expect(r.relays[0]!.text).toContain(r.file);
      expect(r.relays[0]!.text).toContain(progressFile(r.h.folder, "agent-1"));
      expect(r.notices.join("\n")).toContain('Moved "build settings" to the sub bot "Settings page"');
      // It is saved: a restart finds it again under its project bot.
      const rows = JSON.parse(readFileSync(join(r.h.dir, "projects.json"), "utf8"));
      expect(rows.find((row: any) => row.id === sub.id)).toMatchObject({ parent: PROJECT, handoff: "agent-1" });
      expect(r.core.snapshot().bots.find((bot) => bot.id === PROJECT)!.subagentRows.some((row) => row.subBot === sub.id)).toBe(true);
    } finally { vi.restoreAllMocks(); await r.core.shutdown(); }
  });

  it("a subagent still running at the deadline: the turn is stopped and the app writes handoff.md from the known steps", async () => {
    const r = await run({ statuses: ["running"] });
    try {
      expect(r.stop).toHaveBeenCalledWith("toolu_1");
      expect(readFileSync(r.file, "utf8")).toContain("Build the settings page");
      expect(readFileSync(r.file, "utf8")).toContain("did not end in time");
      expect(r.subs).toHaveLength(1);
      expect(r.notices.join("\n")).toContain("did not end in time");
    } finally { vi.restoreAllMocks(); await r.core.shutdown(); }
  });

  it("a Codex worker is asked by the app to write handoff.md and end; no stop, and the sub bot runs on Codex", async () => {
    const r = await run({ statuses: ["running"], head: "codex", engine: "codex", mode: "steer", heads: ["claude", "codex"], handoffBefore: true,
      wrapUp: (_text, statuses) => { statuses.splice(0, statuses.length, "completed"); } });
    try {
      expect(r.asks).toHaveLength(1);
      expect(r.asks[0]).toContain(r.file);
      expect(r.stop).not.toHaveBeenCalled();
      expect(r.subs).toHaveLength(1);
      expect(readFileSync(r.file, "utf8")).toContain("written by the subagent");
      expect(r.subs[0]!.engine).toBe("codex");
      expect(r.relays[0]!.text).toContain(r.file);
      const settings = JSON.parse(readFileSync(join(Layout.bot(r.h.dir, r.subs[0]!.id), "bot.json"), "utf8"));
      expect(settings.engine).toBe("codex");
      expect(settings.heads.engines).toEqual(["codex"]);
    } finally { vi.restoreAllMocks(); await r.core.shutdown(); }
  });

  it("a Codex worker that ignores the request is cancelled at the deadline and handoff.md is written from its record", async () => {
    const r = await run({ statuses: ["running"], head: "codex", engine: "codex", mode: "steer", heads: ["claude", "codex"], over: { steps: [{ id: "1", kind: "tool", tool: "Bash", title: "npm test", done: true, failed: false }], threadId: "thr-1", run: 3 } });
    try {
      expect(r.asks).toHaveLength(1);
      expect(r.stop).toHaveBeenCalledWith("toolu_1");
      const text = readFileSync(r.file, "utf8");
      expect(text).toContain("did not end in time");
      expect(text).toContain("Bash: npm test");
      expect(text).toContain("thread thr-1");
      expect(r.subs).toHaveLength(1);
    } finally { vi.restoreAllMocks(); await r.core.shutdown(); }
  });

  it("a busy Antigravity worker takes no message: it is stopped at once and handoff.md is written from its record", async () => {
    // A long wait budget: stopping "at once" must not spend any of it. (A tight bound on the
    // wall clock also counted fixture setup and was flaky on slow CI runners.)
    const started = Date.now();
    const r = await run({ statuses: ["running"], head: "agy", engine: "agy", mode: "stop", heads: ["agy"], over: { result: "half done" }, waitMs: 5000 });
    try {
      expect(Date.now() - started).toBeLessThan(2500);
      expect(r.asks).toEqual([]);
      expect(r.stop).toHaveBeenCalledWith("toolu_1");
      const text = readFileSync(r.file, "utf8");
      expect(text).toContain("cannot take a message");
      expect(text).toContain("half done");
      expect(r.subs).toHaveLength(1);
      expect(r.subs[0]!.engine).toBe("agy");
      expect(r.notices.join("\n")).toContain("stopped at once");
    } finally { vi.restoreAllMocks(); await r.core.shutdown(); }
  });

  it("an Antigravity worker that already finished moves from its record, without a stop", async () => {
    const r = await run({ statuses: ["completed"], head: "agy", engine: "agy", mode: "stop", heads: ["agy"], over: { result: "all done" } });
    try {
      expect(r.stop).not.toHaveBeenCalled();
      expect(readFileSync(r.file, "utf8")).toContain("all done");
      expect(r.subs).toHaveLength(1);
    } finally { vi.restoreAllMocks(); await r.core.shutdown(); }
  });

  it("a worker whose engine the project bot does not have becomes a sub bot on the project bot's engine, and says so", async () => {
    const r = await run({ statuses: ["completed"], head: "claude", engine: "codex", mode: "ask", heads: ["claude"], over: { result: "done" } });
    try {
      expect(r.subs).toHaveLength(1);
      expect(r.subs[0]!.engine).toBe("claude");
      expect(r.notices.join("\n")).toMatch(/Codex is not one of this project bot's engines/);
    } finally { vi.restoreAllMocks(); await r.core.shutdown(); }
  });

  it("refuses an unknown subagent, one that ended without any record, and a sub bot or the main bot as the asker, saying why", async () => {
    const cases: [string, Parameters<typeof run>[0], RegExp][] = [
      ["unknown", { statuses: ["running"], subagent: null }, /no subagent/],
      ["codex ended, no record", { statuses: ["completed"], head: "codex", engine: "codex", mode: "steer" }, /no record/],
      ["agy ended, no record", { statuses: ["failed"], head: "agy", engine: "agy", mode: "stop" }, /no record/],
      ["main", { statuses: ["running"], parentId: MAIN_BOT_ID }, /only a project/],
    ];
    for (const [what, opts, why] of cases) {
      const r = await run(opts);
      try {
        expect(r.subs, what).toHaveLength(0);
        expect(r.notices.join("\n"), what).toMatch(/No sub bot was made/);
        expect(r.notices.join("\n"), what).toMatch(why);
        expect(r.stop, what).not.toHaveBeenCalled();
        expect(r.asks, what).toEqual([]);
        expect(existsSync(r.file), what).toBe(false);
      } finally { vi.restoreAllMocks(); await r.core.shutdown(); }
    }
  });

  it("will not move the same subagent twice", async () => {
    const h = fixture({ sub: false }), core = h.open({ subBotWaitMs: 50 });
    const parent = bots(core).get(PROJECT)!;
    vi.spyOn(parent, "findSubagent").mockImplementation(() => found({ status: "completed", result: "done" }));
    const notices: string[] = [];
    vi.spyOn(parent, "appNotice").mockImplementation((text: string) => { notices.push(text); return "n"; });
    vi.spyOn(Bot.prototype, "relay").mockImplementation(() => ({ messageId: "m", turnId: "t" }));
    try {
      await core.subBotRequested(parent, { name: "A", subagent: "agent-1", note: "" });
      await core.subBotRequested(parent, { name: "B", subagent: "agent-1", note: "" });
      expect([...bots(core).values()].filter((bot) => bot.profile.parent)).toHaveLength(1);
      expect(notices.at(-1)).toMatch(/already moved/);
    } finally { vi.restoreAllMocks(); await core.shutdown(); }
  });
});

describe("prompts", () => {
  const manager = { name: "botling", role: "manager" as "main" | "manager" | "bot", folder: "/p", memoryPath: ".bot/memory.md", job: null, id: PROJECT };
  const desktop = (profile: Parameters<typeof botPrompts>[0]["profile"] & Parameters<typeof desktopPrompts>[1], engine: "claude" | "codex" | "agy" = "claude") => desktopPrompts(botPrompts({ profile, engine }), profile, engine).system;
  it("lists the bot's own .bot/ files in <bot>", () => {
    expect(botPrompts({ profile: manager }).system).toContain("Your files: .bot/memory.md, .bot/routines.cron, .bot/inbox.md, .bot/artifacts/, .bot/card-scripts/");
  });
  it("Claude and Codex bots (except main) own .bot/card-scripts/; Antigravity and main do not (L-023)", () => {
    const sub = { ...manager, name: "Settings page", role: "bot" as "main" | "manager" | "bot", job: "Continue it", id: SUB, parent: PROJECT, memoryPath: `.bot/sub-bots/${SUB}/memory.md` };
    const mainBot = { ...manager, name: "main", role: "main" as "main" | "manager" | "bot", memoryPath: "memory.md" };
    const own = { ...manager, role: "bot" as "main" | "manager" | "bot", job: "Do it", id: "11111111-1111-4111-8111-111111111111" };
    for (const engine of ["claude", "codex"] as const) {
      for (const profile of [manager, own, sub]) {
        expect(desktop(profile, engine), `${engine}/${profile.role}`).toContain(".bot/card-scripts/");
      }
    }
    for (const profile of [manager, own]) {
      expect(desktop(profile, "agy"), `agy/${profile.role}`).not.toContain("card-scripts");
    }
    expect(desktop(mainBot)).not.toContain("card-scripts");
  });
  it("a Claude project bot (native subagents, the hidden fallback) is offered <sub-bot> with SendMessage and owns handoff.md and progress.md", () => {
    const system = desktopPrompts(botPrompts({ profile: manager }), manager, "claude", false).system;
    expect(system).toContain("<sub-bot …>");
    expect(system).toContain("SendMessage");
    expect(system).toContain("handoff.md and progress.md files under .bot/subagents/<id>/");
    expect(system).toContain(".bot/inbox.md, .bot/artifacts/");
  });
  it("Claude (app workers, the default), Codex and Antigravity project bots are offered <sub-bot> for their app-managed workers and own handoff.md and progress.md", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      const system = desktop(manager, engine);
      expect(system, engine).toContain("<sub-bot …>");
      expect(system, engine).toContain("moves workers you started into a sub bot");
      expect(system, engine).toContain("handoff.md and progress.md files under .bot/subagents/<id>/");
      expect(system, engine).not.toContain("SendMessage");
    }
  });
  it("a Codex or Antigravity sub bot reads the handoff and keeps progress.md too", () => {
    const profile = { ...manager, name: "Settings page", role: "bot" as "main" | "manager" | "bot", job: "Continue it", id: SUB, parent: PROJECT, memoryPath: `.bot/sub-bots/${SUB}/memory.md` };
    for (const engine of ["codex", "agy"] as const) {
      const system = desktopPrompts(botPrompts({ profile, parentName: "botling", engine }), profile, engine).system;
      expect(system, engine).toContain("sub bot");
      expect(system, engine).toContain("progress.md");
      expect(system, engine).toContain(SUB_BOT_RELAY_PREFIX.trim());
      expect(system, engine).not.toContain("<sub-bot");
    }
  });
  it("the main bot and Maintainer are not offered it", () => {
    expect(desktop({ ...manager, role: "main", id: MAIN_BOT_ID })).not.toContain("<sub-bot");
    expect(desktop({ ...manager, id: "DEC0DE00-0000-4000-8000-00000000DEC0" })).not.toContain("<sub-bot");
  });
  it("a sub bot reads the handoff, keeps progress.md, reports to its project bot, and is not told it works for the main bot", () => {
    const profile = { ...manager, name: "Settings page", role: "bot" as "main" | "manager" | "bot", job: "Continue it", id: SUB, parent: PROJECT, memoryPath: `.bot/sub-bots/${SUB}/memory.md` };
    const system = desktopPrompts(botPrompts({ profile, parentName: "botling" }), profile).system;
    expect(system).toContain("a sub bot");
    expect(system).toContain('"botling"');
    expect(system).toContain("progress.md");
    expect(system).toContain(SUB_BOT_RELAY_PREFIX.trim());
    expect(system).not.toContain(RELAY_PREFIX.trim());
    expect(system).not.toContain("<sub-bot");
    expect(system).toContain(`.bot/sub-bots/${SUB}/routines.cron`);
  });
});
