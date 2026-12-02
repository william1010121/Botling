// The ChatState the reused Web/src chat page draws, built from the contract (as ChatPayload.swift builds it).
import { describe, expect, it } from "vitest";
import { ComponentsContext, displayView as coreDisplay } from "../../src/core/components/service";
import { tempDir } from "../helpers";
import { chatState, displayView, routineChips, stamp } from "../../src/renderer/payload";
import { keybindingsOf, offered, runsInHost } from "../../src/renderer/plugin-commands";
import { apply, type WorkspaceView } from "../../src/renderer/store";
import type { BotView, MessageView, PluginsView, RoutineView } from "../../src/contract";

const bot: BotView = { id: "B", name: "blog", role: "manager", avatar: "square", folder: "/w", phase: "awake", working: true, approvals: 1, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const at = (minute: number) => new Date(Date.UTC(2026, 9, 25, 8, minute)).toISOString();

describe("chat state for the Web/src page", () => {
  it("keeps a shown card's stable id from the core and preserves legacy cards without one", () => {
    const context = new ComponentsContext(tempDir("preview-source"), () => []);
    for (const id of ["shown-id", undefined]) {
      const display = coreDisplay(context, { id, name: "chart", data: "42" }, "m/0", "bot", "/work");
      const web = displayView(display);
      expect(web).toMatchObject({ name: "chart", data: "42" });
      if (id) expect(web.id).toBe(id);
      else expect(web).not.toHaveProperty("id");
    }
  });

  it("maps ignored questions to notifications and excludes approvals from Ignore", () => {
    const question: MessageView = { id: "q", role: "bot", text: "Proceed?", time: at(0), choices: [{ label: "Yes", detail: null, recommended: true, action: "allowOnce" }] };
    const messages = [question, { ...question, id: "ignored", ignoredAt: at(1) }, { ...question, id: "approval", approval: { tool: "Bash", expires: null } }];
    const { state } = chatState(bot, { botId: "B", messages, running: null, live: [] });
    expect(state.messages[0]).toMatchObject({ open: true, canIgnoreQuestion: true });
    expect(state.messages[1]).toMatchObject({ open: false, ignoredAt: at(1), chosen: null, answer: null });
    expect(state.messages[2]).toMatchObject({ open: true, canIgnoreQuestion: false });
  });

  it("maps a reply's worker cards (status, task id, place, words and components) and leaves a message without them alone", () => {
    const plain: MessageView = { id: "p", role: "bot", text: "No card", time: at(0) };
    const withCard: MessageView = {
      id: "c", role: "bot", text: "Look", time: at(1),
      workerCards: [{ id: "k1", title: "Data", status: "done", run: 2, taskId: "T1", at: 4, text: "Found it", warning: "⚠ not kept", waiting: "late", model: "opus", displays: [{ name: "inline-chart", data: "{}", at: 0 } as never] }, { id: "k2", title: "Soon", status: "starting", run: 0 }],
    };
    const { state } = chatState(bot, { botId: "B", messages: [plain, withCard], running: null, live: [] });
    expect(state.messages[0]).not.toHaveProperty("workerCards", expect.anything());
    const cards = (state.messages[1] as unknown as { workerCards: Array<Record<string, unknown>> }).workerCards;
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ id: "k1", title: "Data", status: "done", run: 2, taskId: "T1", at: 4, text: "Found it", warning: "⚠ not kept", waiting: "late", model: "opus", displays: [{ name: "inline-chart", data: "{}" }] });
    expect(cards[1]).toMatchObject({ id: "k2", status: "starting", run: 0 });
    expect(cards[1]).not.toHaveProperty("taskId", expect.anything());
  });

  it("projects chartOverlay onto WebMessage with { id, name, data, at } and omits it when absent", () => {
    const plain: MessageView = { id: "p", role: "bot", text: "Plain", time: at(0) };
    const withCharts: MessageView = {
      id: "c", role: "bot", text: "Numbers here", time: at(1),
      chartOverlay: {
        status: "ready",
        charts: [{
          id: "chart-abc123", name: "inline-chart", data: "{\"kind\":\"bars\"}", at: 12,
          command: null, folder: null, detail: null, card: null, status: null, error: null, ranAt: null, images: null, every: null,
        }],
      },
    };
    const { state } = chatState(bot, { botId: "B", messages: [plain, withCharts], running: null, live: [] });
    expect(state.messages[0]).not.toHaveProperty("chartOverlay");
    expect(state.messages[1]!.chartOverlay).toEqual({
      status: "ready",
      charts: [{ id: "chart-abc123", name: "inline-chart", data: "{\"kind\":\"bars\"}", at: 12 }],
    });
  });

  it("maps approvals, stopped replies, steps and the running reply", () => {
    const messages: MessageView[] = [
      { id: "u1", role: "user", text: "Clean up", time: at(0) },
      { id: "r1", role: "bot", text: "Stopped here", time: at(1), state: "stopped", interrupted: true },
      {
        id: "q1", role: "bot", text: "Wants to use `Bash`:", time: at(2), approval: { tool: "Bash", expires: at(12) }, chosen: null, answer: null,
        choices: [{ label: "Allow once", detail: null, recommended: true, action: "allowOnce" }, { label: "Don't allow", detail: null, recommended: false, action: "deny" }],
      },
      { id: "r2", role: "bot", text: "", time: at(3), state: "streaming", turnId: "t2" },
    ];
    const live = [{ id: "s1", kind: "tool" as const, tool: "Bash", title: "Run rm -rf build", detail: "rm -rf build", output: null, failed: false, done: false }];
    const { state, extras } = chatState(bot, { botId: "B", messages, running: { turnId: "t2", messageId: "r2" }, live }, new Date(Date.UTC(2026, 9, 25, 9)));
    expect(state).toMatchObject({ botID: "B", botName: "blog", working: true, placeholder: "Message blog…", components: {}, pendingFiles: [] });
    expect(state.messages.map((m) => m.id)).toEqual(["u1", "r1", "q1"]); // The running reply has no words yet.
    expect(state.live).toEqual([expect.objectContaining({ title: "Run rm -rf build", status: null, count: null })]);
    expect(state.messages[1]).toMatchObject({ interrupted: true, avatar: expect.stringMatching(/^data:image\/svg\+xml;base64,/) });
    expect(state.messages[2]).toMatchObject({ open: true, choices: [{ action: "allowOnce", recommended: true }, { action: "deny" }] });
    // Your own line has no face (the notes board's sticky question row with the bot's face is gone).
    expect(state.messages[0]).toMatchObject({ avatar: null, choices: null, attachments: null, openable: false });
    expect(extras).toEqual({ botId: "B", running: true, states: { r1: "stopped" } });

    const answered = chatState(bot, { botId: "B", messages: [{ ...messages[2]!, chosen: 0 }, { ...messages[3]!, text: "Done" }], running: { turnId: "t2", messageId: "r2" }, live }).state;
    expect(answered.messages[1]?.streaming).toBe(true);
    expect(answered.messages[0]!.open).toBe(false);
    expect(answered.messages[1]).toMatchObject({ text: "Done", steps: [expect.objectContaining({ id: "s1" })] });
    expect(answered.live).toEqual([]);
  });

  it("stamps a message that comes 30 minutes or more after the one before", () => {
    const now = new Date(2026, 9, 25, 12, 0);
    const messages: MessageView[] = [
      { id: "a", role: "user", text: "", time: new Date(2026, 9, 25, 8, 15).toISOString() },
      { id: "b", role: "user", text: "", time: new Date(2026, 9, 25, 8, 20).toISOString() },
      { id: "c", role: "user", text: "", time: new Date(2026, 9, 25, 9, 0).toISOString() },
      { id: "d", role: "user", text: "", time: new Date(2026, 9, 24, 9, 0).toISOString() },
    ];
    expect(stamp(messages, 0, now)).toBe("Today 8:15 AM");
    expect(stamp(messages, 1, now)).toBeNull();
    expect(stamp(messages, 2, now)).toBe("Today 9:00 AM");
    expect(stamp([messages[3]!], 0, now)).toBe("Yesterday 9:00 AM");
  });

  it("two heads: who said each line, whom a line was for, seen marks, the switch, the rounds line and hand-offs (ChatPayload's)", () => {
    const two: BotView = { ...bot, heads: ["claude", "codex"] };
    const messages: MessageView[] = [
      { id: "u1", role: "user", text: "Just you", time: at(0), to: "codex", seenBy: ["codex"] },
      { id: "r1", role: "bot", text: "On it", time: at(1), engine: "codex", seenBy: ["codex"] },
      { id: "r2", role: "bot", text: "Seen", time: at(2), engine: "claude", seenBy: ["claude", "codex"], decisionId: "D1" },
      { id: "r3", role: "bot", text: "Running", time: at(3), engine: "codex", state: "streaming" },
    ];
    const heads = {
      engines: ["claude", "codex"] as ("claude" | "codex")[], answerWith: "both" as const, handoffsOn: true,
      rounds: { kind: "review" as const, round: 1, limit: 2, text: "Review round 1 of 2" },
      handoffs: [{ id: "H1", from: "claude" as const, to: "codex" as const, kind: "review" as const, task: "Check it", origin: null, round: 1, limit: 2, state: "running" as const, lines: [{ who: "claude" as const, text: "Check it" }] }],
    };
    const runs = [{ turnId: "t3", messageId: "r3", live: [] }, { turnId: "t4", messageId: "r4", live: [] }];
    const { state, extras } = chatState(two, { botId: "B", messages, running: { turnId: "t3", messageId: "r3" }, live: [], runs, heads });
    expect(state.answerWith).toEqual({ options: [{ id: "claude", label: "Claude" }, { id: "codex", label: "Codex" }], chosen: "claude" });
    expect(state.rounds).toEqual({ text: "Review round 1 of 2", stop: "Stop now", kind: "review", round: 1, limit: 2 });
    expect(state.handoffs).toEqual([{ id: "H1", from: "claude", to: "codex", fromName: "Claude", toName: "Codex", kind: "review", task: "Check it", origin: null, round: 1, limit: 2, state: "running", lines: [{ who: "claude", name: "Claude", text: "Check it" }] }]);
    expect(state.messages.map((m) => [m.id, m.speaker, m.sourceEngine])).toEqual([["u1", "to Codex", null], ["r1", "blog · Codex", "codex"], ["r2", "blog · Claude", "claude"], ["r3", "blog · Codex", "codex"]]);
    expect(state.messages[0]!.seen).toEqual([{ mark: "C", name: "Claude", seen: false, recipient: false }, { mark: "X", name: "Codex", seen: true, recipient: true }]);
    expect(state.messages[2]!.seen).toEqual([{ mark: "C", name: "Claude", seen: true }, { mark: "X", name: "Codex", seen: true }]);
    expect(state.messages[2]!.decisionID).toBe("D1");
    expect(state.working).toBe(true);
    expect(extras.running).toBe(true);
    // One head: no rounds line or hand-offs; the composer still gets that one engine (its model and effort menu hangs on it).
    const one = chatState(bot, { botId: "B", messages, running: null, live: [] }).state;
    expect(one.answerWith).toEqual({ options: [{ id: "claude", label: "Claude" }], chosen: "claude" });
    expect(one.rounds).toBeUndefined();
    expect(one.handoffs).toBeUndefined();
    // A bot with no engines listed does not crash and offers nothing.
    expect(chatState({ ...bot, heads: [] }, { botId: "B", messages, running: null, live: [] }).state.answerWith).toBeUndefined();
    expect(one.messages[1]!.speaker).toBeNull();
    expect(one.messages[1]!.seen).toBeNull();
  });
});

describe("attachments in the chat state", () => {
  it("are served by the chat origin under their own file name", () => {
    const messages: MessageView[] = [{ id: "u1", role: "relay", text: "A component report", time: at(0),
      attachments: [{ name: "x-agent-activity.png", kind: "image", url: "file:///synthetic/attachments/x-agent-activity.png" }] }];
    const { state } = chatState(bot, { botId: "B", messages, running: null, live: [] });
    expect(state.messages[0]!.attachments![0]!.url).toMatch(/^botling-chat:\/\/chat\/attachment\/B\/[A-Za-z0-9_-]+\/x-agent-activity\.png$/);
  });
});

describe("the bot's routines in its chat", () => {
  it("show in the background-work row as scheduled work, beside the bot's other schedules", () => {
    const messages: MessageView[] = [
      { id: "u1", role: "user", text: "你現在的 monitor 還有嗎", time: at(0) },
      { id: "r1", role: "bot", text: "我剛剛加了一個每小時 00 分和 30 分的定時任務", time: at(1) },
    ];
    const routines = [
      { id: "cron:0,30 * * * * Baseline progress: report", kind: "legacy" as const, task: "Baseline progress: report", title: "Baseline progress", schedule: "Every 30 minutes", cron: "0,30 * * * *", timezone: "system_local", status: "enabled", next: at(30) },
      { id: "R2", kind: "once" as const, task: "Check: build", title: "Check", schedule: at(45), cron: null, timezone: "Asia/Taipei", status: "pending", next: at(45) },
      { id: "cron:#0 4 * * * Old: gone", kind: "legacy" as const, task: "Old: gone", title: "Old", schedule: "Every day 04:00", cron: "0 4 * * *", timezone: "system_local", status: "paused", next: null },
      { id: "R3", kind: "once" as const, task: "Done: x", title: "Done", schedule: at(0), cron: null, timezone: "Asia/Taipei", status: "fired", next: null },
    ];
    const { state } = chatState(bot, { botId: "B", messages, running: null, live: [], routines }, new Date(Date.UTC(2026, 9, 25, 8, 5)));
    expect(state.messages[1]!.tasks).toEqual([
      expect.objectContaining({ id: "routine:cron:0,30 * * * * Baseline progress: report", kind: "cron", title: "Baseline progress", status: "running", detail: "Baseline progress: report", schedule: "0,30 * * * *", recurring: true, fires: Date.parse(at(30)), message: "r1" }),
      expect.objectContaining({ id: "routine:R2", kind: "cron", title: "Check", status: "running", schedule: null, recurring: false, fires: Date.parse(at(45)), message: "r1" }),
    ]);
    // No routines: no row.
    expect(chatState(bot, { botId: "B", messages, running: null, live: [] }).state.messages[1]!.tasks).toBeNull();
  });

  it("leave the reply they sit under the same from one build to the next (M1 demo bug 1: its video was drawn again every 30 s)", () => {
    const messages: MessageView[] = [
      { id: "u1", role: "user", text: "make the video", time: at(0) },
      { id: "r1", role: "bot", text: "Rendered the video: ![demo](file:///synthetic/demo.mp4)", time: at(1) },
    ];
    const routines = [{ id: "cron:15 8 * * * Daily summary", kind: "legacy" as const, task: "Daily summary", title: "Daily summary", schedule: "Every day 08:15", cron: "15 8 * * *", timezone: "system_local", status: "enabled", next: at(30) }];
    const build = (now: Date) => chatState(bot, { botId: "B", messages, running: null, live: [], routines }, now).state.messages;
    const first = build(new Date(Date.UTC(2026, 9, 25, 8, 5, 0)));
    const later = build(new Date(Date.UTC(2026, 9, 25, 8, 5, 31)));
    expect(first[1]!.tasks).toHaveLength(1);
    expect(JSON.stringify(later)).toBe(JSON.stringify(first));
  });
});

describe("routines.updated", () => {
  it("updates the routines of the chat on screen, and only that chat's", () => {
    const routine = { id: "cron:0,30 * * * * Baseline progress: report", kind: "legacy" as const, task: "Baseline progress: report", title: "Baseline progress", schedule: "Every 30 minutes", cron: "0,30 * * * *", timezone: "system_local", status: "enabled", next: null };
    const view = { ready: true, bots: [bot], imported: null, chat: { botId: "B", messages: [], running: null, live: [] } } as unknown as WorkspaceView;
    expect(apply(view, { type: "routines.updated", botId: "B", routines: [routine], error: null }).chat!.routines).toEqual([routine]);
    expect(apply(view, { type: "routines.updated", botId: "OTHER", routines: [routine], error: null }).chat!.routines).toBeUndefined();
  });
});

describe("the / menu and menus from the plugin registry (M6)", () => {
  const chat = { botId: "B", messages: [], running: null, live: [] };
  const pluginView = (name: string, parts: PluginsView["plugins"][number]["parts"], commands: { id: string; registered: boolean }[], builtIn = false) =>
    ({ name, title: name, version: "1", description: null, enabled: true, failure: null, installedFrom: null, permissions: [], parts, settings: [], panels: [],
      commands: commands.map((command) => ({ ...command, title: command.id })), ...(builtIn ? { builtIn } : {}) });
  const plugins: PluginsView = {
    // botling.design (built in since M11) brings /design, as words.
    plugins: [pluginView("botling.design", [], [], true)], broken: [], host: { running: true, problem: null }, secretsProblem: null,
    slash: [
      { name: "todo", about: "Open the TODO panel", command: "zeta.open", plugin: "zeta" },
      { name: "design", about: "Make a Claude Design and get its claude.ai link", plugin: "botling.design" },
      { name: "design", about: "Not the app's", command: "alpha.design", plugin: "alpha" },
      { name: "todo", about: "Another TODO", command: "alpha.todo", plugin: "alpha" },
    ],
    menus: [{ menu: "message/context", command: "zeta.quote", plugin: "zeta", title: "Quote it" }, { menu: "bot/context", command: "zeta.wake", plugin: "zeta", title: "Wake" }],
  };
  it("offers the app's /chart as a text command and reserves its name", () => {
    const view = { ...plugins, slash: [...plugins.slash!, { name: "chart", about: "Other chart", plugin: "alpha", command: "alpha.chart" }] };
    const rows = chatState(bot, chat, new Date(), null, { plugins: view }).state.slashCommands;
    expect(rows?.find((row) => row.name === "chart")).toEqual({ name: "chart", about: "Choose or draw a chart" });
    expect(rows?.find((row) => row.name === "chart (alpha)")).toMatchObject({ command: "alpha.chart" });
  });
  it("keeps the app's own /design first and as it is today when no plugin adds any", () => {
    // `bot` is a project bot, which also has the app's own /discuss (first); a bot of its own has /chart and /design.
    expect(chatState({ ...bot, role: "bot" }, chat).state.slashCommands).toEqual([{ name: "chart", about: "Choose or draw a chart" }, { name: "design", about: "Make a Claude Design and get its claude.ai link" }]);
    expect(chatState(bot, chat).state.slashCommands?.map((row) => row.name)).toEqual(["discuss", "chart", "design"]);
    expect(chatState(bot, chat).state.messageMenu).toEqual([]);
  });
  it("adds plugins' slash commands after it, by plugin name; a name already taken shows whose it is", () => {
    const { state } = chatState({ ...bot, role: "bot" }, chat, new Date(), null, { plugins });
    expect(state.slashCommands).toEqual([
      { name: "chart", about: "Choose or draw a chart" },
      { name: "design", about: "Make a Claude Design and get its claude.ai link" },
      { name: "design (alpha)", about: "Not the app's", command: "alpha.design" },
      { name: "todo", about: "Another TODO", command: "alpha.todo" },
      { name: "todo (zeta)", about: "Open the TODO panel", command: "zeta.open" },
    ]);
    expect(state.messageMenu).toEqual([{ command: "zeta.quote", title: "Quote it" }]);
  });
  it("lets the chat page ask only for a command a key, the / menu or that menu offers", () => {
    const view = { ...plugins, keybindings: [{ command: "zeta.run", key: "Mod+Alt+Z", plugin: "zeta", title: "Run" }] };
    expect(offered(view, "zeta.open", "slash")).toBe(true);
    expect(offered(view, "zeta.open", "key")).toBe(false);
    expect(offered(view, "zeta.run", "key")).toBe(true);
    expect(offered(view, "zeta.quote", "menu", "message/context")).toBe(true);
    expect(offered(view, "zeta.wake", "menu", "message/context")).toBe(false);
    expect(offered(view, "zeta.other", "slash")).toBe(false);
    expect(offered(null, "zeta.open", "slash")).toBe(false);
    expect(offered(null, "ccb-latex.insert", "key")).toBe(false);
    expect(keybindingsOf(view).map((binding) => binding.command)).toEqual(["zeta.run"]);
  });
  it("runs a command in the plugin host unless the chat page's web part registered it", () => {
    const view = { ...plugins, plugins: [pluginView("host", ["host"], []), pluginView("both", ["web", "host"], [{ id: "both.a", registered: true }, { id: "both.b", registered: false }]),
      pluginView("ccb-latex", ["web"], [{ id: "ccb-latex.insert", registered: false }], true)] };
    expect(runsInHost(view, "host.run")).toBe(true);
    expect(runsInHost(view, "both.a")).toBe(true);
    expect(runsInHost(view, "both.b")).toBe(false);
    expect(runsInHost(view, "ccb-latex.insert")).toBe(false);
  });
});

describe("a routine's chip", () => {
  const routine = (over: Partial<RoutineView> = {}): RoutineView => ({ id: "R1", kind: "recurring", task: "Digest: collect the news", title: "Digest", schedule: "Every day 09:00", cron: "0 9 * * *", timezone: "system_local", status: "pending", next: at(0), ...over });
  const stateOf = (over: Partial<RoutineView>) => routineChips([routine(over)], "m1")[0]!.routine;
  const watch = (state: "never" | "ok" | "failing") => ({ command: "./c.sh", state, lastRun: null, exit: null, timedOut: false });

  it("says how the routine stands: scheduled, watching, due, or failing", () => {
    expect(stateOf({})?.state).toBe("scheduled");
    expect(stateOf({ watch: watch("ok") })?.state).toBe("watching");
    expect(stateOf({ watch: watch("never") })?.state).toBe("watching");
    expect(stateOf({ watch: watch("failing"), status: "enabled" })?.state).toBe("failing");
    expect(stateOf({ status: "due" })?.state).toBe("due");
    expect(stateOf({ status: "due", watch: watch("ok") })?.state).toBe("due");
  });

  it("carries when it last ran and how that went; a missing result reads as sent, no time as not yet", () => {
    expect(stateOf({ lastRun: at(5), lastResult: "failed" })?.last).toEqual({ at: Date.parse(at(5)), result: "failed" });
    expect(stateOf({ lastRun: at(5), lastResult: "ok" })?.last).toEqual({ at: Date.parse(at(5)), result: "ok" });
    expect(stateOf({ lastRun: at(5) })?.last).toEqual({ at: Date.parse(at(5)), result: "sent" });
    expect(stateOf({ lastRun: at(5), lastResult: null })?.last).toEqual({ at: Date.parse(at(5)), result: "sent" });
    expect(stateOf({ lastRun: null, lastResult: null })?.last).toBeNull();
    expect(stateOf({})?.last).toBeNull();
  });
});
