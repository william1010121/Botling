// What a `Bot` and a `Core` do, seen only through their public API (send, appMessage, snapshot, stop, shutdown, mainBot).
// It replaces bot-private-names.test.ts and core-private-names.test.ts, which froze the names of private members that other
// tests reach through casts. Those names are protected by the tests that use them (bot-split-characterization, core-split-characterization,
// monitor-policy, plugin-server-part-grant, ...): if a name goes, the test that reads it fails. Here only behavior is pinned,
// so an internal refactor of either class does not touch this file.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Event } from "../../src/contract";
import type { HeadHandlers } from "../../src/core/agent/head";
import type { StreamItem } from "../../src/core/agent/stream";

const fixture = vi.hoisted(() => {
  interface FakeHead { sent: string[]; item(item: unknown): void; interrupt(): void; running: boolean }
  const heads: FakeHead[] = [];
  class Head implements FakeHead {
    running = false; pid = 0; exited = Promise.resolve(); completionDependencies: unknown[] = []; sent: string[] = [];
    constructor(readonly config: { sessionId: string }, readonly handlers: HeadHandlers) { heads.push(this); }
    start() { this.running = true; queueMicrotask(() => this.handlers.onItem({ kind: "init", sessionId: this.config.sessionId } as StreamItem)); }
    send(text: string) { this.sent.push(text); }
    interrupt() {}
    item(item: unknown) { this.handlers.onItem(item as StreamItem); }
    finish() { this.running = false; this.handlers.onExit({ code: 0, signal: null, stderr: "", expected: true, silent: false }); }
    async terminate() { this.finish(); return { killed: [], forced: false }; }
  }
  return { heads, Head };
});
vi.mock("../../src/core/agent/head", async (original) => ({ ...await original<typeof import("../../src/core/agent/head")>(), ClaudeHead: class extends fixture.Head {} }));
import { Bot } from "../../src/core/bot";
import { Core } from "../../src/core/server";
import { coreProcessOptions } from "../../src/core/core-process";
import { ProcessLedger } from "../../src/core/process/ledger";
import { mainProfile } from "../../src/core/store/workspace";
import { botPrompts } from "../../src/core/prompts";
import { fakeCli, tempDir, until } from "../helpers";

const bots: Bot[] = [];
const cores: Core[] = [];
afterEach(async () => {
  for (const b of bots.splice(0)) await b.shutdown({ tidy: false }).catch(() => {});
  for (const core of cores.splice(0)) await core.shutdown().catch(() => {});
  fixture.heads.length = 0;
});

/** A bot on a fake head over a fixed folder: `make(folder)` twice on the same folder is a restart of the bot. */
function make(folder = tempDir("core-bot-behavior")) {
  const profile = mainProfile(folder);
  mkdirSync(profile.storeDir, { recursive: true });
  writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine: "claude", model: "m", heads: { engines: ["claude"], answerWith: "claude" } }));
  const events: Event[] = [];
  const b = new Bot({
    profile, deferStartup: true, ledger: new ProcessLedger(join(folder, "ledger.json")),
    headConfig(_p, c) { return { ...c, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
    prompts: (engine, heads) => botPrompts({ profile, engine, heads }),
    emit(e) { events.push(e); }, log() {}, idleMs: 600000, approvalTimeoutMs: 1000, interruptGraceMs: 10,
  });
  bots.push(b);
  const chat = () => b.snapshot().messages.map((m) => `${m.role}: ${m.text}`);
  const head = () => until(() => fixture.heads[0], { what: "the head to start" });
  return { b, events, folder, chat, head };
}

describe("Bot, through its public API", () => {
  it("a sent line reaches the head once, shows in the chat and the bot works until the head answers", async () => {
    const { b, events, chat, head } = make();
    expect(b.working).toBe(false);
    expect(chat()).toEqual([]);
    const sent = b.send("hello");
    const h = await head();
    await until(() => h.sent.length === 1, { what: "the line to reach the head" });
    expect(h.sent[0]).toContain("hello");
    expect(b.working).toBe(true);
    expect(b.snapshot().running?.turnId).toBe(sent.turnId);
    expect(events.some((e) => e.type === "message.added")).toBe(true);
    h.item({ kind: "result", ok: true, text: "Hi there", subtype: "success" });
    await until(() => !b.working, { what: "the turn to end" });
    expect(chat()).toEqual(["user: hello", "bot: Hi there"]);
    expect(b.snapshot().running).toBeNull();
    expect(fixture.heads).toHaveLength(1);
  });

  it("an app message wakes the bot like a line, with no line of its own in the chat", async () => {
    const { b, chat, head } = make();
    const turnId = b.appMessage("(App: a note)");
    expect(turnId).toEqual(expect.any(String));
    const h = await head();
    await until(() => h.sent.length === 1, { what: "the app note to reach the head" });
    expect(h.sent[0]).toContain("a note");
    expect(chat()).toEqual([]);
    expect(b.appMessage("   ")).toBeNull();
  });

  it("stop ends the turn under way: the head is told, the bot stops working", async () => {
    const { b, head } = make();
    const sent = b.send("work");
    const h = await head();
    await until(() => h.sent.length === 1, { what: "the line to reach the head" });
    h.interrupt = () => queueMicrotask(() => h.item({ kind: "result", ok: false, text: "", error: "error_during_execution", subtype: "error_during_execution" }));
    expect(await b.stop(sent.turnId!)).toMatchObject({ stopped: true });
    await until(() => !b.working, { what: "the bot to stop working" });
    expect(b.snapshot().running).toBeNull();
  });

  it("the chat survives a shutdown: a bot made again on the same folder shows the same lines", async () => {
    const first = make();
    first.b.send("remember me");
    const h = await first.head();
    await until(() => h.sent.length === 1, { what: "the line to reach the head" });
    h.item({ kind: "result", ok: true, text: "Remembered", subtype: "success" });
    await until(() => !first.b.working, { what: "the turn to end" });
    const before = first.chat();
    expect(before).toEqual(["user: remember me", "bot: Remembered"]);
    await first.b.shutdown({ tidy: false });
    const second = make(first.folder);
    expect(second.chat()).toEqual(before);
    expect(second.b.working).toBe(false);
  });

  it("after shutdown the bot takes no app message", async () => {
    const { b } = make();
    await b.shutdown({ tidy: false });
    expect(b.appMessage("(App: late)")).toBeNull();
  });
});

describe("Core, through its public API", () => {
  function open(): Core {
    const dir = tempDir("core-behavior");
    const env = { BOTLING_AGENT: "fake", BOTLING_FAKE_CLI: fakeCli, BOTLING_COMPONENT_SCAN_MS: "0", BOTLING_WAITING_SCAN_MS: "0", BOTLING_ROUTINE_TICK_MS: "0", BOTLING_WATCH_MS: "0", BOTLING_QUIT_TIDY_MS: "0", BOTLING_UPDATE_PENDING: "1" };
    const base = coreProcessOptions({ env, dataDir: dir, outDir: join(dir, "unused-out"), emit: () => {}, log: () => {}, node: null, sealer: null, app: null });
    const core = new Core({ ...base, plugins: null });
    cores.push(core);
    return core;
  }

  it("makes its main bot, and a snapshot lists it with its chat", () => {
    const core = open();
    const main = core.mainBot();
    expect(main).not.toBeNull();
    expect(main?.id).toBe(core.mainBotId);
    const snapshot = core.snapshot();
    expect(snapshot.bots.map((view) => view.id)).toEqual(expect.arrayContaining([core.mainBotId, core.maintainerId]));
    expect(snapshot.chat?.botId).toBe(core.mainBotId);
    expect(snapshot.chat?.messages).toEqual([]);
    expect(core.snapshot(core.maintainerId).chat?.botId).toBe(core.maintainerId);
  });

  it("a snapshot carries the core's epoch, and the core shuts down without throwing", async () => {
    const core = open();
    expect(core.snapshot().epoch).toBe(core.epoch);
    await core.shutdown();
  });
});
