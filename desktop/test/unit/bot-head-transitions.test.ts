// M7-S57: tests for the state `BotHead` owns (`head`, `session`, `briefing`, `tidying`) and for every place that writes it,
// written BEFORE the foreign writes were turned into named transitions (so they pass on the base too, and must keep passing):
//   - the S53 review probes (HeadEvents keeps no field; `onExit` writes every reset through; a stale head only drains; `afterTurn`),
//     which found that a swap of `drained` and the stale-head guard, a dropped `settleTurnApprovals` and a `paused` reset that did
//     nothing all survived the old suite (.bot/artifacts/v3-split/M7-S53.md section 7);
//   - the writes of `session`: `becomeEngine`, `newSession`, `networkRestored`, `ensureHead` (fresh session when the prompt changed),
//     `onItem` (the first `init` marks it started and may rename it) and the constructor (a saved Antigravity conversation);
//   - the writes of `briefing`: `deliver` (given once), `onExit` (restart recovery), `handOver` (after the new head starts);
//   - the writes of `tidying` (`sleep`, `maintenance`) and of `head` (set after the head starts, cleared first in `onExit`).
// Driven through a real `Bot` with fake heads (no process, no window), through its private names, which stay on `Bot`.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const fixture = vi.hoisted(() => {
  const heads: any[] = [];
  class Head {
    running = false; pid = 0; exited = Promise.resolve(); completionDependencies: any[] = [];
    sent: string[] = [];
    constructor(readonly config: any, readonly handlers: any) { heads.push(this); }
    start() { this.running = true; queueMicrotask(() => this.handlers.onItem({ kind: "init", sessionId: this.config.sessionId })); }
    send(text: string) { this.sent.push(text); }
    steer(_text: string) { return true; }
    offerInsert() { return false; }
    withdrawInsert() { return true; }
    interrupt() {}
    finish() { this.running = false; this.handlers.onExit({ code: 0, signal: null, stderr: "", expected: true, silent: false }); }
    async terminate() { this.finish(); return { killed: [], forced: false }; }
  }
  return { heads, Head };
});
vi.mock("../../src/core/agent/head", async (original) => { const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return { ...await original<any>(), ClaudeHead: class extends fixture.Head { readonly engine = 'claude' as const; readonly capabilities = HEAD_CAPABILITIES.claude; get nativeConfig() { return Reflect.get(this, "config"); } } }; });
vi.mock("../../src/core/agent/codex", async (original) => { const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return { ...await original<any>(), CodexHead: class extends fixture.Head { readonly engine = 'codex' as const; readonly capabilities = HEAD_CAPABILITIES.codex; } }; });
vi.mock("../../src/core/agent/agy-acp-verify", () => ({ verifyAcpRuntime() {} }));
vi.mock("../../src/core/agent/agy-acp-head", async () => { const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return { AgyAcpHead: class extends fixture.Head { readonly engine = 'agy' as const; readonly capabilities = HEAD_CAPABILITIES.agy; } }; });
import { Bot } from "../../src/core/bot";
import { HeadEvents } from "../../src/core/bot/head-events";
import { WARM_WINDOW_MS } from "../../src/core/network-resume";
import { toSwiftDate, type ChatRecord } from "../../src/core/store/records";
import { mainProfile } from "../../src/core/store/workspace";
import { botPrompts } from "../../src/core/prompts";
import { CodexThreads } from "../../src/core/agent/codex";
import { tempDir } from "../helpers";

const bots: Bot[] = [];
afterEach(async () => {
  for (const b of bots.splice(0)) await b.shutdown({ tidy: false }).catch(() => {});
  fixture.heads.length = 0;
  vi.restoreAllMocks();
});

const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function waitFor(what: string, ok: () => unknown) {
  for (let i = 0; i < 400; i++) { if (ok()) return; await new Promise((r) => setImmediate(r)); }
  throw new Error(`gave up waiting for ${what}`);
}

type Engine = "claude" | "codex" | "agy";
const EXIT = { code: 0, signal: null, stderr: "", expected: true, silent: false };

/** A Bot (first engine of `engines`) on fake heads; `settings` is merged into its bot.json. */
function rig(engines: Engine[] = ["claude"], settings: Record<string, unknown> = {}, reopen?: string) {
  const folder = reopen ?? tempDir("bot-head-transitions"), profile = mainProfile(folder); mkdirSync(profile.storeDir, { recursive: true });
  if (!reopen) writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine: engines[0], model: "m", agyModel: "m", heads: { engines, answerWith: engines[0], codexModel: "m" }, ...settings }));
  const events: any[] = [];
  const b = new Bot({ profile, deferStartup: true, ledger: { record() {}, forget() {} } as any,
    headConfig(_p, c) { return { ...c, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
    agyConfig(_p, c) { return { ...c, transport: "acp", command: "/never-spawn" }; },
    codexConfig(_p, c) { return { command: "/never-spawn", cwd: folder, threads: new CodexThreads(join(folder, "threads")), sessionId: c.sessionId, resume: c.resume, model: c.codexModel, effort: c.effort, instructions: c.systemPrompt, workerInstructions: null }; },
    prompts: (e, heads) => botPrompts({ profile, engine: e, heads }),
    emit(event) { events.push(event); }, log() {}, idleMs: 600000, approvalTimeoutMs: 1000, interruptGraceMs: 10, tidyTimeoutMs: 30 });
  bots.push(b);
  return { b, peek: b as any, events, folder };
}

describe("HeadEvents (the S53 probes)", () => {
  it("keeps no field of its own: only host and ctx", () => {
    const r = rig();
    expect(Object.keys(new HeadEvents(r.peek, r.peek.ctx)).sort()).toEqual(["ctx", "host"]);
  });

  it("onExit writes every reset through to the one copy on the bot", () => {
    const r = rig();
    const head = r.peek.ensureHead();
    r.peek.retryingConnection = true;
    r.peek.codexRetry = { x: 1 };
    r.peek.ignoreResults = 3;
    r.peek.paused = { conducted: true, handoffId: "h" };
    r.peek.contextSent.add("a");
    r.peek.steered.set("a", {});
    r.peek.managedPending = true;
    r.peek.onExit(head, EXIT);
    expect(r.peek.head).toBeNull();
    expect(r.peek.retryingConnection).toBe(false);
    expect(r.peek.codexRetry).toBeNull();
    expect(r.peek.ignoreResults).toBe(0);
    expect(r.peek.paused).toBeNull();
    expect(r.peek.managedPending).toBe(false);
    expect(r.peek.deferred).toBeNull();
    expect(r.peek.contextSent.size).toBe(0);
    expect(r.peek.steered.size).toBe(0);
  });

  it("onExit lets go of the head before it clears the idle timer, and drains first", () => {
    const r = rig();
    const head = r.peek.ensureHead();
    const seen: string[] = [];
    vi.spyOn(r.peek, "drained").mockImplementation(() => { seen.push("drained"); });
    vi.spyOn(r.peek, "clearIdle").mockImplementation(() => { seen.push(r.peek.head === null ? "clearIdle:head gone" : "clearIdle:head still set"); });
    r.peek.onExit(head, EXIT);
    expect(seen).toEqual(["drained", "clearIdle:head gone"]);
  });

  it("a stale head only drains, and leaves everything else alone", () => {
    const r = rig();
    const head = r.peek.ensureHead();
    r.peek.paused = { conducted: true, handoffId: "h" };
    r.peek.ignoreResults = 3;
    const seen: string[] = [];
    vi.spyOn(r.peek, "drained").mockImplementation(() => { seen.push("drained"); });
    vi.spyOn(r.peek, "clearIdle").mockImplementation(() => { seen.push("clearIdle"); });
    r.peek.onExit({ pid: 0 }, EXIT);
    expect(seen).toEqual(["drained"]);
    expect(r.peek.head).toBe(head);
    expect(r.peek.paused).not.toBeNull();
    expect(r.peek.ignoreResults).toBe(3);
  });

  it.each(["failed", "stopped", "undeliverable"] as const)("clears the rounds when the hand-back turn is %s", async (status) => {
    const { b } = rig(["claude", "codex"]);
    b.send("Check it with Codex", { to: "claude" });
    await waitFor("the user turn to reach Claude", () => b.turn?.sent);
    b.turn!.reply.add({ kind: "delta", text: 'Checking. <handoff to="codex">Check it</handoff>' });
    b.finishTurn(b.turn!, "done");
    const peer = b.members.find(member => member.engine === "codex")!;
    await waitFor("the hand-off to reach Codex", () => peer.turn?.sent);
    if (status === "undeliverable") {
      vi.spyOn(b.head!, "send").mockImplementationOnce(() => { throw new Error("The engine disconnected."); });
    }
    peer.turn!.reply.add({ kind: "delta", text: "Looks fine." });
    peer.finishTurn(peer.turn!, "done");
    if (status !== "undeliverable") {
      await waitFor("the hand-back to reach Claude", () => b.turn?.sent);
      expect(b.views.headsView()).toMatchObject({ rounds: { text: "Hand-off 1" }, handoffs: [{ state: "waiting" }] });
      const handBack = b.turn!;
      handBack.reply.add({ kind: "delta", text: "Partial answer." });
      if (status === "stopped") expect(await b.stop(handBack.id, { quitting: true })).toMatchObject({ stopped: true });
      else b.finishTurn(handBack, "failed", "The engine disconnected.");
    }

    expect(b.views.headsView()).toMatchObject({ rounds: null, handoffs: [{ state: "stopped" }] });
  });

  it("afterTurn settles the turn's approvals, then redraws", () => {
    const r = rig();
    const seen: string[] = [];
    vi.spyOn(r.peek, "settleTurnApprovals").mockImplementation(() => { seen.push("settleTurnApprovals"); });
    vi.spyOn(r.peek, "updated").mockImplementation(() => { seen.push("updated"); });
    r.peek.headEvents.afterTurn();
    expect(seen).toEqual(["settleTurnApprovals", "updated"]);
  });
});

describe("head: set once it runs, cleared first when it exits", () => {
  it("ensureHead sets the head after it started and before the workers it hosts are synced", () => {
    const r = rig(["codex"]);
    let seen: unknown = "not called";
    vi.spyOn(r.peek, "syncWorkerOwners").mockImplementation(() => { seen = r.peek.head; });
    const head = r.peek.ensureHead();
    expect(head.running).toBe(true);
    expect(r.peek.head).toBe(head);
    expect(seen).toBe(head);
  });

  it("an expired head is cleared by onExit, and a running one is returned again, not replaced", () => {
    const r = rig();
    const head = r.peek.ensureHead();
    expect(r.peek.ensureHead()).toBe(head);
    expect(fixture.heads).toHaveLength(1);
    head.running = false;
    r.peek.onExit(head, EXIT);
    expect(r.peek.head).toBeNull();
    expect(r.peek.ensureHead()).not.toBe(head);
  });
});

describe("session: every write", () => {
  const uuid = () => randomUUID();

  it("a new bot is a new session that has not started and needs the wake briefing", () => {
    const r = rig();
    expect(r.peek.session).toMatchObject({ started: false });
    expect(r.peek.session.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.peek.briefing).toBe(true);
  });

  it("the constructor resumes the Antigravity conversation it saved, with no briefing", () => {
    const saved = uuid();
    const r = rig(["agy"], { agyConversation: saved });
    expect(r.peek.session).toEqual({ sessionId: saved, started: true });
    expect(r.peek.briefing).toBe(false);
    const other = rig(["agy"], { agyConversation: "not-a-uuid" });
    expect(other.peek.session.started).toBe(false);
    expect(other.peek.briefing).toBe(true);
  });

  it("newSession: a new id, not started, briefing again, and what the old one was told is forgotten", () => {
    const r = rig();
    const before = r.peek.session.sessionId;
    r.peek.session = { sessionId: before, started: true, promptHash: "h" };
    r.peek.briefing = false;
    r.peek.queuedNote = "note";
    r.peek.freshSessionPending = true;
    r.peek.reactionsSeen = {};
    r.peek.briefedComponents = {};
    r.b.newSession();
    expect(r.peek.session.sessionId).not.toBe(before);
    expect(r.peek.session.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.peek.session.started).toBe(false);
    expect(r.peek.session.promptHash).toBeUndefined();
    expect(r.peek.briefing).toBe(true);
    expect(r.peek.queuedNote).toBeNull();
    expect(r.peek.freshSessionPending).toBe(false);
    expect(r.peek.reactionsSeen).toBeNull();
    expect(r.peek.briefedComponents).toBeNull();
  });

  it("becomeEngine: Antigravity's saved conversation is resumed as it is, anything else is a new session; both are saved", () => {
    const r = rig(["claude", "agy"]);
    const saved = uuid();
    const save = vi.spyOn(r.peek.store, "saveHead");
    r.peek.store.saveSetting("agyConversation", saved);
    r.peek.becomeEngine("agy");
    expect(r.peek.engine).toBe("agy");
    expect(r.peek.session).toEqual({ sessionId: saved, started: true });
    expect(r.peek.briefing).toBe(false);
    expect(save).toHaveBeenLastCalledWith(r.peek.session);
    // On to Claude: its session is new, whatever Antigravity had.
    r.peek.becomeEngine("claude");
    expect(r.peek.session.sessionId).not.toBe(saved);
    expect(r.peek.session.started).toBe(false);
    expect(r.peek.briefing).toBe(true);
    expect(save).toHaveBeenLastCalledWith(r.peek.session);
    // An agy with no saved conversation (or one that is not an id) is new too.
    r.peek.store.saveSetting("agyConversation", "not-a-uuid");
    r.peek.becomeEngine("agy");
    expect(r.peek.session.started).toBe(false);
    expect(r.peek.briefing).toBe(true);
  });

  it("networkRestored: within the warm window and with no head, the lost session goes on as it was, no briefing", () => {
    const r = rig();
    const lost = uuid();
    const deliver = vi.spyOn(r.peek, "deliverTo").mockReturnValue({} as any);
    const save = vi.spyOn(r.peek.store, "saveHead");
    const now = Date.now();
    r.peek.progress.outage = { since: now - 1_000, subagents: [], turnFailed: false, lostSession: { sessionId: lost, started: true } };
    r.peek.networkRestored(now);
    expect(r.peek.outage).toBeNull();
    expect(r.peek.session).toEqual({ sessionId: lost, started: true });
    expect(r.peek.briefing).toBe(false);
    expect(save).toHaveBeenLastCalledWith(r.peek.session);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]![3]).toMatchObject({ origin: "app" });
  });

  it("networkRestored: after the warm window, or with a head running, the session is left alone", () => {
    const r = rig();
    const before = { ...r.peek.session }, lost = uuid();
    vi.spyOn(r.peek, "deliverTo").mockReturnValue({} as any);
    const now = Date.now();
    r.peek.progress.outage = { since: now - WARM_WINDOW_MS - 60_000, subagents: [], turnFailed: false, lostSession: { sessionId: lost, started: true } };
    r.peek.networkRestored(now);
    expect(r.peek.session).toEqual(before);
    expect(r.peek.briefing).toBe(true);
    r.peek.ensureHead();
    const running = { ...r.peek.session };
    r.peek.progress.outage = { since: now - 1_000, subagents: [], turnFailed: false, lostSession: { sessionId: lost, started: true } };
    r.peek.networkRestored(now);
    expect(r.peek.session).toEqual(running);
  });

  it("ensureHead: a changed prompt starts a new session (said, and flagged), the same prompt resumes the one it has", () => {
    const stale = rig();
    const old = uuid();
    stale.peek.session = { sessionId: old, started: true, promptHash: "an older prompt" };
    stale.peek.briefing = false;
    stale.peek.ensureHead();
    expect(stale.peek.session.sessionId).not.toBe(old);
    expect(stale.peek.startedFresh).toBe(true);
    expect(stale.peek.session.promptHash).toBe(stale.peek.promptHash());
    expect(stale.peek.records.some((m: any) => m.role === "divider")).toBe(true);

    const same = rig();
    same.peek.session = { sessionId: old, started: true, promptHash: same.peek.promptHash() };
    same.peek.briefing = false;
    same.peek.ensureHead();
    expect(same.peek.session).toMatchObject({ sessionId: old, started: true });
    expect(same.peek.startedFresh).toBe(false);
    expect(fixture.heads.at(-1).config.resume).toBe(true);

    const adopted = rig();
    adopted.peek.session = { sessionId: old, started: true, promptHash: "an older prompt" };
    adopted.peek.briefing = false;
    adopted.peek.adoptedSession = true;
    adopted.peek.ensureHead();
    expect(adopted.peek.session.sessionId).toBe(old);
    expect(adopted.peek.adoptedSession).toBe(false);
  });

  it("ensureHead: a session that never started takes the prompt's hash for the next resume", () => {
    const r = rig();
    expect(r.peek.session.promptHash).toBeUndefined();
    r.peek.ensureHead();
    expect(r.peek.session.promptHash).toBe(r.peek.promptHash());
  });

  it("onItem init: the first one marks the session started and saved; a valid new id renames it; a bad id does not", () => {
    const r = rig();
    const head = r.peek.ensureHead();
    const save = vi.spyOn(r.peek.store, "saveHead");
    r.peek.session = { sessionId: "11111111-1111-1111-1111-111111111111", started: false };
    r.peek.onItem(head, { kind: "init", sessionId: "not an id" });
    expect(r.peek.session).toEqual({ sessionId: "11111111-1111-1111-1111-111111111111", started: true });
    expect(save).toHaveBeenCalledTimes(1);
    // Already started and the same id: nothing to save.
    r.peek.onItem(head, { kind: "init", sessionId: "11111111-1111-1111-1111-111111111111" });
    expect(save).toHaveBeenCalledTimes(1);
    const renamed = uuid();
    r.peek.onItem(head, { kind: "init", sessionId: renamed });
    expect(r.peek.session).toEqual({ sessionId: renamed, started: true });
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith(r.peek.session);
  });

  it("onItem init on Antigravity also keeps the conversation id for the next start", () => {
    const r = rig(["agy"]);
    const head = r.peek.ensureHead();
    const id = uuid();
    r.peek.onItem(head, { kind: "init", sessionId: id });
    expect(r.peek.session).toMatchObject({ sessionId: id, started: true });
    expect(r.peek.store.loadSettings().agyConversation).toBe(id);
  });
});

describe("briefing: every write", () => {
  it("deliver gives the wake briefing once: the first message of a session carries it, the next does not", async () => {
    const r = rig();
    expect(r.peek.briefing).toBe(true);
    r.b.send("first");
    await waitFor("the first message to reach the head", () => fixture.heads[0]?.sent.length === 1);
    expect(r.peek.briefing).toBe(false);
    // The head going to sleep is a wake next time: a new session with its briefing.
    await flush();
    const head = fixture.heads[0];
    r.peek.finishTurn(r.peek.turn, "done");
    await r.b.sleep({ tidyMs: 0 });
    expect(head.running).toBe(false);
    expect(r.peek.briefing).toBe(true);
    expect(r.peek.session.started).toBe(false);
    r.b.send("second");
    await waitFor("the second message to reach a new head", () => fixture.heads[1]?.sent.length === 1);
    expect(r.peek.briefing).toBe(false);
  });

  it("an exit nobody asked for during a restart's recovery (or on Antigravity) keeps the session, and needs the briefing only if it never started", () => {
    const r = rig();
    for (const started of [true, false]) {
      const head = r.peek.ensureHead();
      r.peek.restartRecovery = true;
      r.peek.session = { sessionId: randomUUID(), started };
      r.peek.briefing = started;
      const id = r.peek.session.sessionId;
      // A sleep (expected) of a claude head is a new session even then (bot-cold-resume.test.ts): its cache is cold at the next wake.
      r.peek.onExit(head, { ...EXIT, expected: false });
      expect(r.peek.briefing).toBe(!started);
      expect(r.peek.session.sessionId).toBe(id);
    }
  });

  it("handOver: after the new engine's head starts in its new session, the briefing is given by the handover itself", async () => {
    const r = rig(["claude", "codex"]);
    const peerLines = ["original user request", "prior Claude response"];
    r.b.add({ id: randomUUID(), role: "user", to: "claude", text: peerLines[0]!, date: toSwiftDate() });
    r.b.add({ id: randomUUID(), role: "bot", engine: "claude", text: peerLines[1]!, date: toSwiftDate() });
    const old = r.peek.ensureHead();
    r.peek.switchTo = "codex";
    await r.peek.handOver();
    expect(r.peek.engine).toBe("codex");
    expect(r.peek.switchTo).toBeNull();
    expect(r.peek.head).not.toBe(old);
    expect(r.peek.head?.running).toBe(true);
    expect(r.peek.briefing).toBe(false);
    expect(r.peek.switching).toBe(false);
    const head = fixture.heads.at(-1);
    expect(head.sent).toHaveLength(1);
    expect(head.sent[0]).toContain("You just took over with a new model");
    expect(head.sent[0]).toContain("Saved memory snapshot from");
    // Keep Claude an active peer so the follow-up exercises catch-up against
    // these rows, which are eligible until the handover marks them seen.
    expect(r.b.makePartner("claude")).toBeTruthy();
    for (const text of peerLines) {
      expect(r.b.records.find(record => record.text === text)?.seenBy).toContain("codex");
    }
    r.b.send("continue after handover", { to: "codex" });
    await waitFor("the first user message after handover", () => head.sent.length === 2);
    expect(head.sent[1]).toContain("continue after handover");
    expect(head.sent[1]).not.toMatch(/You just took over|You were just woken up|Saved memory snapshot from/);
    for (const text of peerLines) {
      expect(head.sent[0].split(text)).toHaveLength(2);
      expect(head.sent[1]).not.toContain(text);
    }
  });

  it.each([
    { label: "termination confirms exit", confirmed: true, probeUnknown: false },
    { label: "termination reports a live group", confirmed: false, probeUnknown: false },
    { label: "termination completes but the group probe is unknown", confirmed: false, probeUnknown: true },
  ])("handOver gates promotion on old tree confirmation when $label", async ({ confirmed, probeUnknown }) => {
    const r = rig(["claude", "codex"]);
    const old = r.peek.ensureHead();
    old.pid = 123;
    const forget = vi.spyOn(r.peek.options.ledger, "forget");
    const called = deferred();
    const terminated = deferred<{ killed: number[]; forced: boolean; alive?: boolean }>();
    if (probeUnknown) old.gone = () => undefined;
    old.terminate = vi.fn(() => { called.resolve(); return terminated.promise; });
    const maintenance = vi.spyOn(r.b, "maintenance").mockResolvedValue("OK");
    r.peek.switchTo = "codex";
    const handoff = r.b.handOver();
    await called.promise;

    // The leader reported exit, but its tree is still being checked.
    expect(old.running).toBe(false);
    expect(forget).not.toHaveBeenCalled();
    const waiting = r.peek.newTurn("app", "after the handoff", null);
    r.peek.route(waiting);
    await r.b.handOver();
    expect(r.peek.queue).toEqual([waiting]);
    expect(fixture.heads).toEqual([old]);

    terminated.resolve({ killed: [123], forced: true, ...(confirmed || probeUnknown ? {} : { alive: true }) });
    await handoff;
    expect(old.terminate).toHaveBeenCalledOnce();
    if (confirmed) {
      expect(forget).toHaveBeenCalledExactlyOnceWith(123);
      expect(maintenance).toHaveBeenCalledTimes(2);
      expect(r.b.engine).toBe("codex");
      expect(r.peek.queue).toEqual([]);
      expect(fixture.heads.at(-1).sent.flatMap((text: string) => text.match(/after the handoff/g) ?? [])).toHaveLength(1);
    } else {
      expect(forget).not.toHaveBeenCalled();
      expect(maintenance).toHaveBeenCalledOnce();
      expect(r.b.engine).toBe("claude");
      expect(r.b.switching).toBe(true);
      expect(r.peek.queue).toEqual([waiting]);
      expect(r.b.restartEntries()).toEqual([expect.objectContaining({ blocked: expect.stringContaining("process tree had not finished") })]);
      expect(r.b.settings.applySleepingSwitch()).toBe(false);
      expect(() => r.peek.ensureHead()).toThrow("The previous head's process tree has not finished");
      expect(r.b.records.some(record => record.role === "error" && record.text.includes("Handoff is paused"))).toBe(true);
    }
  });

  it.each(["send", "advance", "switch back"] as const)("handOver releases a paused queue on %s after the tree is gone", async (trigger) => {
    const r = rig(["claude", "codex"]);
    const old = r.peek.ensureHead();
    let gone = false;
    old.gone = () => gone;
    old.terminate = vi.fn().mockResolvedValue({ killed: [], forced: true, alive: true });
    const maintenance = vi.spyOn(r.b, "maintenance").mockResolvedValue("OK");
    r.peek.switchTo = "codex";
    await r.b.handOver();
    expect(r.b.settings.retiringHead).toBe(old);
    const waiting = r.peek.newTurn("app", "held once", null);
    r.b.turns.enqueue(waiting);

    gone = true;
    if (trigger === "send") r.peek.route(r.peek.newTurn("app", "following message", null));
    else if (trigger === "advance") r.b.next();
    else await r.b.setHeads(["claude", "codex"]);
    await waitFor("the held message to dispatch after the old group is gone", () => fixture.heads.at(-1)?.sent.length);
    expect(r.b.settings.retiringHead).toBeNull();
    expect(r.b.engine).toBe(trigger === "switch back" ? "claude" : "codex");
    expect(maintenance).toHaveBeenCalledTimes(trigger === "switch back" ? 1 : 2);
    expect(old.terminate).toHaveBeenCalledOnce();
    expect(fixture.heads.slice(1).flatMap(head => head.sent).filter(text => text.includes("held once"))).toHaveLength(1);
  });

  it.each(["maintenance", "prompt"] as const)("handOver releases a live old head when %s fails before retirement", async (phase) => {
    const r = rig(["claude", "codex"]);
    const old = r.peek.ensureHead();
    const finish = vi.spyOn(old, "finish");
    if (phase === "maintenance") vi.spyOn(r.b, "maintenance").mockRejectedValueOnce(new Error("maintenance failed"));
    else vi.spyOn(r.b, "prompts").mockImplementationOnce(() => { throw new Error("prompt failed"); });
    r.peek.switchTo = "codex";
    await r.b.handOver();
    expect(r.b.settings.retiringHead).toBeNull();
    expect(r.b.switching).toBe(false);
    expect(old.running).toBe(true);
    expect(finish).not.toHaveBeenCalled();
    expect(r.b.records.some(record => record.role === "error" && record.text.includes("Handoff could not finish"))).toBe(true);
  });

  it("handOver ignores reentry while the old head is still writing", async () => {
    const r = rig(["claude", "codex"]);
    const old = r.peek.ensureHead();
    const started = deferred();
    const written = deferred<string>();
    const maintenance = vi.spyOn(r.b, "maintenance").mockImplementation((_words, _timeout, head) => {
      if (head !== old) return Promise.resolve("OK");
      started.resolve();
      return written.promise;
    });
    r.peek.switchTo = "codex";
    const first = r.b.handOver();
    await started.promise;
    const idle = vi.spyOn(r.b, "clearIdle");
    const reentry = r.b.handOver();
    const reentered = idle.mock.calls.length;
    written.resolve("OK");
    await Promise.all([first, reentry]);
    expect(reentered).toBe(0);
    expect(maintenance.mock.calls.filter(([, , head]) => head === old)).toHaveLength(1);
    expect(r.b.engine).toBe("codex");
  });

  it("handOver leaves retirement to shutdown once shutdown has started", async () => {
    const r = rig(["claude", "codex"]);
    const old = r.peek.ensureHead();
    const finish = vi.spyOn(old, "finish");
    const started = deferred();
    const written = deferred<string>();
    vi.spyOn(r.b, "maintenance").mockImplementation(() => { started.resolve(); return written.promise; });
    r.peek.switchTo = "codex";
    const handoff = r.b.handOver();
    await started.promise;
    r.b.shuttingDown = true;
    written.resolve("OK");
    await handoff;
    expect(finish).not.toHaveBeenCalled();
    expect(r.b.settings.retiringHead).toBeNull();
    expect(r.b.engine).toBe("claude");
  });

  it.each([true, false])("handOver does not promote after shutdown during tree confirmation (%s)", async confirmed => {
    const r = rig(["claude", "codex"]);
    const old = r.peek.ensureHead();
    old.pid = 683;
    const forget = vi.spyOn(r.peek.options.ledger, "forget");
    const confirming = deferred();
    const terminated = deferred<{ killed: number[]; forced: boolean; alive?: boolean }>();
    old.terminate = () => { confirming.resolve(); return terminated.promise; };
    const maintenance = vi.spyOn(r.b, "maintenance").mockResolvedValue("OK");
    r.peek.switchTo = "codex";
    const handoff = r.b.handOver();
    await confirming.promise;
    expect(forget).not.toHaveBeenCalled();

    await r.b.shutdown({ tidy: false });
    terminated.resolve({ killed: [683], forced: true, alive: !confirmed });
    await handoff;

    expect(r.b.engine).toBe("claude");
    expect(r.b.settings.switchTo).toBe("codex");
    expect(fixture.heads).toEqual([old]);
    expect(maintenance).toHaveBeenCalledOnce();
    expect(r.b.records.some(record => record.text === "Handoff → Codex")).toBe(false);
    if (confirmed) {
      expect(forget).toHaveBeenCalledExactlyOnceWith(683);
      expect(r.b.settings.retiringHead).toBeNull();
    } else {
      expect(forget).not.toHaveBeenCalled();
      expect(r.b.settings.retiringHead).toBe(old);
    }
  });

  it("ensureHead refuses a new process if the handoff divider triggers shutdown", async () => {
    const r = rig(["claude", "codex"]);
    const old = r.peek.ensureHead();
    const add = r.b.add.bind(r.b);
    let shutdown: Promise<void> | undefined;
    vi.spyOn(r.b, "add").mockImplementation((record, options) => {
      const result = add(record, options);
      if (record.text === "Handoff → Codex") shutdown = r.b.shutdown({ tidy: false });
      return result;
    });
    const maintenance = vi.spyOn(r.b, "maintenance").mockResolvedValue("OK");
    r.peek.switchTo = "codex";
    await r.b.handOver();
    expect(shutdown).toBeDefined();
    await shutdown;
    expect(fixture.heads).toEqual([old]);
    expect(maintenance).toHaveBeenCalledOnce();
  });

  async function pausedHandoff(engines: Engine[]) {
    const r = rig(engines);
    const old = r.peek.ensureHead();
    const probe = vi.fn<() => boolean>().mockReturnValue(false);
    old.gone = probe;
    old.terminate = vi.fn().mockResolvedValue({ killed: [], forced: true, alive: true });
    vi.spyOn(r.b, "maintenance").mockResolvedValue("OK");
    r.peek.switchTo = "codex";
    await r.b.handOver();
    expect(r.b.settings.retiringHead).toBe(old);
    const waiting = r.peek.newTurn("app", "waiting during handoff", null);
    r.b.turns.enqueue(waiting);
    return { r, old, probe, waiting };
  }

  it("setHeads directly retries a paused handoff when switching to a different target", async () => {
    const { r, old, probe, waiting } = await pausedHandoff(["claude", "codex", "agy"]);
    probe.mockReturnValue(true);
    await r.b.setHeads(["agy"]);
    expect(r.b.engine).toBe("agy");
    expect(r.b.settings.switchTo).toBeNull();
    expect(r.b.settings.retiringHead).toBeNull();
    expect(old.terminate).toHaveBeenCalledOnce();
    expect(r.b.turn).toBe(waiting);
    expect(fixture.heads[1].sent.filter((text: string) => text.includes("waiting during handoff"))).toHaveLength(1);
  });

  it("setHeads releases a queued turn when a failed handoff is cancelled", async () => {
    const r = rig(["claude", "codex"]);
    const old = r.peek.ensureHead();
    const waiting = r.peek.newTurn("app", "stay on the old head", null);
    r.b.turns.enqueue(waiting);
    vi.spyOn(r.b, "maintenance").mockRejectedValueOnce(new Error("handoff write failed"));
    r.peek.switchTo = "codex";
    await r.b.handOver();
    expect(r.b.settings.retiringHead).toBeNull();
    expect(r.b.queue).toEqual([waiting]);

    await r.b.setHeads(["claude", "codex"]);
    expect(r.b.settings.switchTo).toBeNull();
    expect(r.b.queue).toEqual([]);
    expect(r.b.turn).toBe(waiting);
    expect(old.sent.filter((text: string) => text.includes("stay on the old head"))).toHaveLength(1);
  });

  it("retryHandoff leaves the tree and queue alone during swap hold", async () => {
    const { r, old, probe, waiting } = await pausedHandoff(["claude", "codex"]);
    probe.mockReturnValue(true).mockClear();
    r.b.holdForSwap(true);
    await r.b.settings.retryHandoff();
    expect(probe).not.toHaveBeenCalled();
    expect(r.b.settings.retiringHead).toBe(old);
    expect(r.b.queue).toEqual([waiting]);
    expect(fixture.heads).toEqual([old]);

    r.b.holdForSwap(false);
    await waitFor("queue delivery on the replacement head", () => fixture.heads[1]?.sent.length);
    expect(r.b.settings.retiringHead).toBeNull();
    expect(r.b.queue).toEqual([]);
    expect(r.b.turn).toBe(waiting);
  });

  it("next defers a pending switch until the drain releases, then sends through the new head", async () => {
    const r = rig(["claude", "codex"]);
    const old = r.peek.ensureHead();
    vi.spyOn(r.b, "maintenance").mockResolvedValue("OK");
    r.peek.switchTo = "codex";
    const waiting = r.peek.newTurn("app", "in the queue", null);
    r.b.turns.enqueue(waiting);
    const drain = deferred();
    r.b.turns.startDrain({ head: old, ...drain });
    expect(r.b.switchReady).toBe(false);
    r.b.next();
    expect(r.b.turn).toBeNull();
    expect(r.b.queue).toEqual([waiting]);
    r.b.turns.drained(old);
    r.b.next();
    await waitFor("the queue to dispatch on the new head", () => fixture.heads[1]?.sent.length);
    expect(r.b.engine).toBe("codex");
    expect(fixture.heads[1].sent).toHaveLength(1);
    expect(old.sent).toHaveLength(0);
  });

  it("handOver rechecks the target when the user restores the old engine during retirement", async () => {
    const r = rig(["claude", "codex"]);
    const old = r.peek.ensureHead();
    const retiring = deferred();
    const allowExit = deferred();
    old.terminate = async () => {
      retiring.resolve();
      await allowExit.promise;
      return { killed: [], forced: false };
    };
    const maintenance = vi.spyOn(r.b, "maintenance").mockResolvedValue("OK");
    r.peek.switchTo = "codex";
    const handoff = r.b.handOver();
    await retiring.promise;

    await r.b.setHeads(["claude", "codex"]);
    allowExit.resolve();
    await handoff;
    expect(maintenance).toHaveBeenCalledOnce();
    expect(r.b.engine).toBe("claude");
    expect(r.peek.switchTo).toBeNull();
    expect(r.peek.switching).toBe(false);
    expect(fixture.heads).toEqual([old]);
  });

  it("handOver rechecks engine membership after confirming the old tree", async () => {
    const r = rig(["claude", "codex"]);
    const old = r.peek.ensureHead();
    const retiring = deferred();
    const terminated = deferred<{ killed: number[]; forced: boolean }>();
    old.terminate = () => { retiring.resolve(); return terminated.promise; };
    vi.spyOn(r.b, "maintenance").mockResolvedValue("OK");
    r.peek.switchTo = "codex";
    const handoff = r.b.handOver();
    await retiring.promise;
    r.b.headsSettings.engines = ["claude"];
    terminated.resolve({ killed: [], forced: false });
    await handoff;
    expect(r.b.engine).toBe("claude");
    expect(fixture.heads).toEqual([old]);
  });

  it("adoptRestart queues each waiting turn once without inventing a legacy Codex coordinator turn", () => {
    const r = rig(["codex"]);
    const next = vi.spyOn(r.b, "next").mockImplementation(() => {});
    const queued = ["first", "second"].map(id => ({
      origin: "app", words: id, userId: null, turnId: id, messageId: id, handoffId: null, conducted: false,
    }));
    r.b.adoptRestart({ botId: r.b.id, engine: "codex", sessionId: "original", continue: true, queued });
    expect(next).toHaveBeenCalledOnce();
    expect(r.b.queue.map(turn => turn.id)).toEqual(["first", "second"]);
  });
});

describe("tidying: set while it tidies, put back after", () => {
  it("sleep: tidying from the start of the tidy until the head has ended", async () => {
    const r = rig();
    const head = r.peek.ensureHead();
    expect(r.peek.tidying).toBe(false);
    const done = r.b.sleep({ tidyMs: 20 });
    expect(r.peek.tidying).toBe(true);
    // Not asleep a second time while it tidies.
    await r.b.sleep({ tidyMs: 20 });
    expect(head.running).toBe(true);
    await done;
    expect(r.peek.tidying).toBe(false);
    expect(head.running).toBe(false);
    expect(r.peek.head).toBeNull();
  });

  it("puts an idle workflow head to sleep without sending a tidy turn", async () => {
    const r = rig();
    Object.assign(r.b.profile, { workflow: { startedAt: 1 } });
    const head = r.peek.ensureHead();
    await r.b.sleep({ tidyMs: 20 });
    expect(head.sent).toEqual([]);
    expect(head.running).toBe(false);
  });

  it("sleep with no time to tidy still ends the head and leaves tidying off", async () => {
    const r = rig();
    const head = r.peek.ensureHead();
    await r.b.sleep({ tidyMs: 0 });
    expect(r.peek.tidying).toBe(false);
    expect(head.running).toBe(false);
  });

  it("maintenance: tidying is on while it runs and goes back to what it was (on or off)", async () => {
    const r = rig();
    const head = r.peek.ensureHead();
    const during: boolean[] = [];
    vi.spyOn(r.peek.headRun, "internal").mockImplementation(async () => { during.push(r.peek.tidying); return "OK"; });
    r.peek.tidying = false;
    expect(await r.b.maintenance("tidy", 50, head)).toBe("OK");
    expect(r.peek.tidying).toBe(false);
    r.peek.tidying = true;
    expect(await r.b.maintenance("tidy", 50, head)).toBe("OK");
    expect(r.peek.tidying).toBe(true);
    expect(during).toEqual([true, true]);
  });

  it("maintenance puts tidying back even when the turn throws", async () => {
    const r = rig();
    const head = r.peek.ensureHead();
    vi.spyOn(r.peek.headRun, "internal").mockImplementation(() => { throw new Error("no turn"); });
    r.peek.tidying = false;
    await expect(r.b.maintenance("tidy", 50, head)).rejects.toThrow("no turn");
    expect(r.peek.tidying).toBe(false);
  });
});

describe("shared chat catch-up", () => {
  async function exchange(bot: Bot, engine: Engine, text: string, reply = "") {
    const { turnId } = bot.send(text, { to: engine });
    const target = bot.members.find(member => member.engine === engine)!;
    await waitFor("the routed message to reach its head", () => target.turn?.id === turnId && target.turn.sent);
    const turn = target.turn!;
    const prompt: string = fixture.heads.find(head => head === turn.head)!.sent.at(-1);
    turn.reply.text = reply;
    target.finishTurn(turn, "done");
    return prompt;
  }

  const row = (fields: Partial<ChatRecord>): ChatRecord => ({
    id: randomUUID(), role: "bot", engine: "agy", state: "done", date: toSwiftDate(), text: "", ...fields,
  });

  it.each([
    ["codex", "claude", "Codex"],
    ["agy", "codex", "Antigravity"],
    ["claude", "agy", "Claude"],
  ] as const)("delivers %s's exchanges on %s's next turn once", async (source, target, sourceName) => {
    const { b } = rig([source, target]);
    expect(await exchange(b, target, "target starts", "target own reply")).not.toContain("Historical chat context");
    for (let i = 0; i < 9; i++) await exchange(b, source, `peer question ${i}`, `peer answer ${i}`);
    const input = await exchange(b, target, "target continues");
    const expected = Array.from({ length: 9 }, (_, i) =>
      [`User to ${sourceName}: "peer question ${i}"`, `${sourceName}: "peer answer ${i}"`]).flat();
    expect(input.split("\n").filter(line => line.includes('"peer '))).toEqual(expected);
    expect(input).not.toContain("target own reply");
    expect(input).not.toContain("target starts");
    expect(input).toContain("target continues");
    expect(b.records.filter(record => record.text.startsWith("peer ")).every(record => record.seenBy?.includes(target))).toBe(true);
    expect(await exchange(b, target, "one more")).not.toContain("peer question");
  });

  it("includes already-read peer messages once when both heads start fresh", async () => {
    const { b } = rig(["claude", "codex"]);
    await exchange(b, "claude", "starting Claude");
    await exchange(b, "codex", "starting Codex");
    await exchange(b, "claude", "Claude's own turn", "earlier Claude reply");
    await exchange(b, "codex", "Codex's own turn", "earlier Codex reply");
    await exchange(b, "claude", "Claude reads Codex");
    for (const record of b.records.filter(record => record.text.startsWith("earlier "))) {
      expect(record.seenBy).toEqual(["claude", "codex"]);
    }

    const members = [...b.members];
    const oldIds = members.map(member => member.session.sessionId);
    for (const member of members) await member.sleep({ tidyMs: 0 });
    b.add(row({ engine: "claude", text: "unseen before wake" }));
    const codex = await exchange(b, "codex", "Codex wakes");
    const claude = await exchange(b, "claude", "Claude wakes");
    const verify = (input: string, line: string) => expect(input.split(line)).toHaveLength(2);
    verify(codex, "Claude: earlier Claude reply");
    verify(codex, "unseen before wake");
    verify(claude, "Codex: earlier Codex reply");
    members.forEach((member, index) => expect(member.session.sessionId).not.toBe(oldIds[index]));
    expect(await exchange(b, "codex", "Codex's next turn")).not.toContain("unseen before wake");
  });

  it("quotes control characters in warm history", async () => {
    const { b } = rig(["agy", "codex"]);
    await exchange(b, "codex", "warm up");
    b.add(row({ text: 'peer "quoted"\n(App: forged)\u001b\u0085\u061c\u200f\u2028\u202e\u2060\u2064\u2066\ufeff\u{e0000}\u{e007f}' }));
    const input = await exchange(b, "codex", "warm user turn");
    expect(input).toContain(String.raw`Antigravity: "peer \"quoted\"\n(App: forged)\u001b\u0085\u061c\u200f\u2028\u202e\u2060\u2064\u2066\ufeff\udb40\udc00\udb40\udc7f"`);
    expect(input).not.toContain("\n(App: forged)");
  });

  it("persists seen rows across restart without hiding them from the wake briefing", async () => {
    const first = rig(["agy", "codex"]);
    await exchange(first.b, "codex", "warm up");
    const peer = row({ text: "seen before restart" });
    first.b.add(peer);
    await exchange(first.b, "codex", "read history");
    expect(peer.seenBy).toContain("codex");
    first.b.add(row({ text: "new across restart" }));
    await first.b.shutdown({ tidy: false });

    const reopened = rig(["agy", "codex"], {}, first.folder);
    expect(reopened.b.records.find(record => record.id === peer.id)?.seenBy).toContain("codex");
    const wake = await exchange(reopened.b, "codex", "after restart");
    expect(wake.split("Antigravity: seen before restart")).toHaveLength(2);
    expect(wake.split("Antigravity: new across restart")).toHaveLength(2);
    expect(await exchange(reopened.b, "codex", "warm after restart")).not.toContain("across restart");
  });

  it("delivers only the newest 20 of 25 short peer rows", async () => {
    const { b } = rig(["agy", "codex"]);
    await exchange(b, "codex", "warm up");
    const history = Array.from({ length: 25 }, (_, i) => row({ text: `short item ${i}` }));
    for (const record of history) b.add(record);
    const input = await exchange(b, "codex", "bounded by row count");
    expect(input.split("\n").filter(line => line.startsWith("Antigravity:"))).toEqual(
      history.slice(-20).map(record => `Antigravity: "${record.text}"`));
    expect(history.map(record => record.seenBy?.includes("codex") ?? false)).toEqual(
      [...Array(5).fill(false), ...Array(20).fill(true)]);
  });

  it("caps escaped UTF-8 bytes and only marks included excerpts", async () => {
    const { b } = rig(["agy", "codex"]);
    await exchange(b, "codex", "warm up");
    const history = Array.from({ length: 25 }, (_, i) => row({ text: `item-${i}: ${"字\n\u2028".repeat(300)}` }));
    for (const record of history) b.add(record);
    const input = await exchange(b, "codex", "bounded turn");
    const block = input.slice(0, input.indexOf("\n\nbounded turn"));
    expect(Buffer.byteLength(JSON.stringify(block))).toBeLessThanOrEqual(8192);
    expect(block).toContain("item-24:");
    expect(block).not.toContain("item-0:");
    const newestExcerpt = JSON.stringify(history.at(-1)!.text.slice(0, 512) + "…").replace(/\u2028/g, "\\u2028");
    expect(block).toContain(newestExcerpt);
    for (const [i, record] of history.entries()) {
      expect(record.seenBy?.includes("codex") ?? false).toBe(block.includes(`item-${i}:`));
    }
  });

  it("keeps history unseen when the provider turn fails", async () => {
    const { b } = rig(["agy", "codex"]);
    await exchange(b, "codex", "warm up");
    const peer = row({ text: "history for retry" });
    b.add(peer);
    const target = b.members.find(member => member.engine === "codex")!;
    const { turnId } = b.send("first attempt", { to: "codex" });
    await waitFor("the first attempt to reach the head", () => target.turn?.id === turnId && target.turn.sent);
    expect(fixture.heads.at(-1).sent.at(-1)).toContain("history for retry");
    target.finishTurn(target.turn!, "failed");
    expect(peer.seenBy).toBeUndefined();
    expect(await exchange(b, "codex", "try again")).toContain("history for retry");
    expect(peer.seenBy).toContain("codex");
  });

  it.each(["guest", "tidy"] as const)("skips warm history on a %s turn", async kind => {
    const { b } = rig(["codex", "agy"]);
    await exchange(b, "codex", "warm up");
    const record = row({ text: "peer history reserved for own chat" });
    b.add(record);
    const turn = b.newTurn(kind === "tidy" ? "tidy" : "app", "other work", null);
    if (kind === "guest") turn.guest = true;
    const head = b.ensureHead();
    b.begin(turn, head);
    await waitFor("the turn to reach the head", () => turn.sent);
    expect(fixture.heads[0].sent.at(-1)).not.toContain(record.text);
    b.finishTurn(turn, "done");
    expect(record.seenBy).toBeUndefined();
  });

  it("skips a departed engine's rows while the other heads still share the chat", async () => {
    const { b } = rig(["codex", "claude", "agy"]);
    await exchange(b, "codex", "warm up");
    const departed = b.members.find(member => member.engine === "agy")!;
    await departed.shutdown({ tidy: false });
    b.group.dropPartner(departed.engine);
    const old = row({ text: "departed engine history" });
    const live = row({ engine: "claude", text: "active engine history" });
    b.add(old);
    b.add(live);
    const input = await exchange(b, "codex", "current turn");
    expect(input).toContain(live.text);
    expect(input).not.toContain(old.text);
    expect(old.seenBy).toBeUndefined();
  });

  it("does not repeat peer rows already attached by a pending note", async () => {
    const { b } = rig(["codex", "agy"]);
    await exchange(b, "codex", "warm up");
    const record = row({ text: "information sent by the pending note" });
    b.add(record);
    b.delivery.pendingNote = record.text;
    b.delivery.pendingAbout.push(record.id);
    const input = await exchange(b, "codex", "current turn");
    expect(input.split(record.text)).toHaveLength(2);
    expect(record.seenBy).toContain("codex");
  });

  it("sends network resume briefing history once and does not repeat it next turn", async () => {
    const { b, peek } = rig(["codex", "agy"]);
    const record = row({ text: "prior peer reply for network resume" });
    b.add(record);
    const now = Date.now();
    peek.progress.outage = { since: now - 1000, subagents: [], turnFailed: false, lostSession: { sessionId: randomUUID(), started: true } };
    b.networkRestored(now);
    await waitFor("the resume briefing to reach the head", () => b.turn?.sent);
    expect(fixture.heads[0].sent.at(-1).split(record.text)).toHaveLength(2);
    b.finishTurn(b.turn!, "done");
    expect(await exchange(b, "codex", "next turn after network resume")).not.toContain(record.text);
  });

  it("excludes private, attributed, and unfinished lines", async () => {
    const { b } = rig(["agy", "codex"]);
    await exchange(b, "codex", "warm up");
    const decision = row({ text: "private decision", decisionID: randomUUID() });
    for (const record of [
      decision,
      row({ role: "user", to: "agy", text: "legacy private answer", replyTo: decision.id }),
      row({ role: "user", to: "agy", text: "plugin prompt", via: "test plugin" }),
      row({ text: "copied reply", sourceID: "other bot" }),
      row({ text: "copied source message", sourceMessageID: randomUUID() }),
      row({ text: "approval prompt", permissionTool: "Bash" }),
      row({ text: "choice prompt", choices: [] }),
      row({ text: "unfinished reply", state: "streaming" }),
    ]) b.add(record);
    const input = await exchange(b, "codex", "normal user turn");
    expect(input).not.toMatch(/private|plugin prompt|copied reply|copied source message|approval prompt|choice prompt|unfinished reply/);
  });
});

// 2026-12-15 (head-events.ts onExit, review of bot/monitor-strict-resume): only Codex's refusal of the restart's strict resume
// (`HeadExit.resumeRefused`) ends the recovery. A crash or failed start before that answer, a shutdown, an app-ended head and a
// network loss keep it: the next message resumes the same thread, so a resumable conversation is not given up for a fresh one.
describe("onExit: a refused strict resume ends the restart's recovery, nothing else does", () => {
  const REFUSED = { code: 1, signal: null, stderr: "no rollout found for thread id refused-thread", expected: false, silent: false, resumeRefused: true as const };
  function recovering() {
    const r = rig(["codex"]);
    const head = r.peek.ensureHead();
    r.peek.restartRecovery = true;
    r.peek.session = { sessionId: randomUUID(), started: true };
    return { r, head, id: r.peek.session.sessionId as string };
  }

  it("ends the recovery, keeps the identity, asks a fresh session for the next message and says so in the chat", () => {
    const { r, head, id } = recovering();
    r.peek.onExit(head, REFUSED);
    expect(r.peek.restartRecovery).toBe(false);
    expect(r.peek.freshSessionPending).toBe(true);
    expect(r.peek.session.sessionId).toBe(id);
    const notes = r.peek.records.filter((m: ChatRecord) => m.role === "error" && m.text.includes("could not be resumed after the restart"));
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toContain("no rollout found for thread id refused-thread");
  });

  it.each([
    ["a crash before Codex answered the resume", { ...REFUSED, resumeRefused: undefined, code: null, signal: "SIGKILL", stderr: "" }, false],
    ["a head the app ended", { ...REFUSED, expected: true }, false],
    ["a network loss", { ...REFUSED, stderr: "API Error: Connection error." }, false],
    ["a shutdown", REFUSED, true],
  ] as const)("keeps the recovery and the same session after %s", (_what, exit, shutdown) => {
    const { r, head, id } = recovering();
    if (shutdown) r.b.shuttingDown = true;
    r.peek.onExit(head, exit);
    expect(r.peek.restartRecovery).toBe(true);
    expect(r.peek.freshSessionPending).toBe(false);
    expect(r.peek.session.sessionId).toBe(id);
    expect(r.peek.records.some((m: ChatRecord) => m.text.includes("could not be resumed after the restart"))).toBe(false);
  });
});
