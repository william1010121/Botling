// V5CoreClient (src/main-v3/v5-adapter): the v3 window's client to Core v5. A fake Core v5 (its HTTP answers and SSE
// notices) and a hand-driven clock; every envelope that leaves is checked with the renderer's own `EventEnvelope`, and
// the seq must have no gap.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EventEnvelope, ResponseEnvelope, type Command, type Event, type MessageView } from "../../src/contract";
import type { PilotEvent, PilotInput, PilotProject, PilotResult, PilotSnapshot } from "../../src/contract/pilot";
import type { RequestVia } from "../../src/contract/request-via";
import type { Clock } from "../../src/fe-link/link-types";
import { V5CoreClient } from "../../src/main-v3/v5-adapter/client";
import { canonicalPath, frontendCore, frontendDataDir } from "../../src/main-v3/v5-adapter/core-client-like";
import { LocalStore } from "../../src/main-v3/v5-adapter/local-store";

type Snapshot = PilotSnapshot;

class FakeClock implements Clock {
  time = 1_000_000;
  private timers: { at: number; run: () => void; id: number }[] = [];
  private next = 0;
  now(): number { return this.time; }
  setTimeout(run: () => void, ms: number): unknown {
    const id = ++this.next;
    this.timers.push({ at: this.time + ms, run, id });
    return id;
  }
  clearTimeout(handle: unknown): void { this.timers = this.timers.filter((timer) => timer.id !== handle); }
  advance(ms: number): void {
    this.time += ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= this.time).sort((a, b) => a.at - b.at)[0];
      if (!due) return;
      this.timers = this.timers.filter((timer) => timer !== due);
      due.run();
    }
  }
}

/** Lets every queued promise and I/O callback run (no wall-clock wait). */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise<void>((done) => setImmediate(done));
}

function snapshotOf(project: PilotProject, rest: Partial<Snapshot> = {}): Snapshot {
  return {
    project, messages: [], nextBefore: null, workers: [], approvals: [],
    coordinator: { halted: false, recent: [] }, halted: false, permissions: { reply: true, approve: true }, ...rest,
  };
}

const MAIN: PilotProject = { id: "main", name: "Main", role: "main" };
const KEEPER: PilotProject = { id: "maintainer", name: "Maintainer", role: "maintainer" };
const P1: PilotProject = { id: "p1", name: "Alpha", role: "project", cwd: "/work/alpha", permissionMode: "ask" };
const P2: PilotProject = { id: "p2", name: "Beta", role: "project", cwd: "/work/beta", permissionMode: "ask" };

class FakeCore {
  readonly snapshots = new Map<string, Snapshot>();
  readonly posts: PilotInput[] = [];
  emit: (event: PilotEvent) => void = () => undefined;
  answers: Partial<Record<PilotInput["type"], (input: PilotInput) => PilotResult | undefined>> = {};
  /** Posts of this type wait for the promise before they are answered (an HTTP answer that comes late). */
  hold: Partial<Record<PilotInput["type"], Promise<void>>> = {};
  closed = false;

  constructor(projects: PilotProject[]) {
    for (const project of projects) this.snapshots.set(project.id, snapshotOf(project));
  }

  set(id: string, change: Partial<Snapshot>): void {
    this.snapshots.set(id, { ...this.snapshots.get(id)!, ...change });
  }

  answer(input: PilotInput): PilotResult {
    const custom = this.answers[input.type]?.(input);
    if (custom) return custom;
    if (input.type === "bots") return { ok: true, value: [...this.snapshots.values()].map((snapshot) => snapshot.project) };
    if (input.type === "snapshot") {
      const snapshot = this.snapshots.get(input.id);
      if (!snapshot) return { ok: false, status: 404 };
      if (input.before === undefined) return { ok: true, value: snapshot };
      return { ok: true, value: { ...snapshot, messages: snapshot.messages.filter((message) => message.id < input.before!), nextBefore: null } };
    }
    return { ok: true, value: null };
  }
}

interface SetupOptions { newId?: () => string; store?: LocalStore; startLimit?: number }

function setup(projects: PilotProject[] = [MAIN, KEEPER, P1, P2], options: SetupOptions = {}) {
  const core = new FakeCore(projects);
  const clock = new FakeClock();
  const envelopes: EventEnvelope[] = [];
  const audits: string[] = [];
  let ids = 0;
  const client = new V5CoreClient({
    onEvent: (envelope) => envelopes.push(envelope),
    audit: (entry) => audits.push(entry),
    connection: (emit) => {
      core.emit = emit;
      return {
        connect: () => undefined,
        post: async (input) => {
          core.posts.push(input);
          const wait = core.hold[input.type];
          if (wait) await wait;
          return core.answer(input);
        },
        close: async () => { core.closed = true; },
      };
    },
    store: options.store ?? new LocalStore(null, "en"),
    ...(options.startLimit !== undefined ? { startLimit: options.startLimit } : {}),
    clock,
    newEpoch: () => "epoch-1",
    newId: options.newId ?? (() => `id${++ids}`),
  });
  const events = () => envelopes.map((envelope) => envelope.event);
  const ask = async (cmd: Command, via?: RequestVia) => {
    const response = await client.request(cmd, undefined, via);
    expect(ResponseEnvelope.safeParse(response).success).toBe(true);
    return response;
  };
  /** Core v5 says these projects changed; the merge window passes and the snapshots are read. */
  const changed = async (...projectIds: string[]) => {
    core.emit({ type: "changed", projectIds });
    clock.advance(50);
    await settle();
  };
  return { core, clock, client, envelopes, audits, events, ask, changed };
}

async function started(projects?: PilotProject[], options?: SetupOptions) {
  const t = setup(projects, options);
  t.client.start();
  t.core.emit({ type: "ready" });
  await settle();
  return t;
}

function expectWellFormed(envelopes: EventEnvelope[], fromSeq: number): void {
  envelopes.forEach((envelope, index) => {
    expect(EventEnvelope.safeParse(envelope).success).toBe(true);
    expect(envelope.epoch).toBe("epoch-1");
    expect(envelope.seq).toBe(fromSeq + index + 1);
  });
}

function messagesOf(response: Awaited<ReturnType<V5CoreClient["request"]>>): MessageView[] {
  if (!response.ok) throw new Error(response.error.message);
  const result = response.result as { chat: { messages: MessageView[] } | null };
  return result.chat?.messages ?? [];
}

function ofType<T extends Event["type"]>(events: Event[], type: T): Extract<Event, { type: T }>[] {
  return events.filter((event): event is Extract<Event, { type: T }> => event.type === type);
}

describe("frontend core flag", () => {
  const dir = (env: Record<string, string>, packaged = false) => frontendDataDir({ env, packaged, appData: () => "/Users/u/Library/Application Support", root: "/repo/desktop" });

  it("picks Core v5 only for BOTLING_FRONTEND_CORE=v5", () => {
    expect(frontendCore({})).toBe("v3");
    expect(frontendCore({ BOTLING_FRONTEND_CORE: "V5" })).toBe("v3");
    expect(frontendCore({ BOTLING_FRONTEND_CORE: "v5" })).toBe("v5");
  });

  it("never gives the Core v5 window botlingd's data folder (its Electron profile and lock), even with BOTLING_DATA_DIR", () => {
    const v5 = { BOTLING_FRONTEND_CORE: "v5" };
    expect(dir({})).toBe("/repo/desktop/.data-v3");
    expect(dir({}, true)).toBe("/Users/u/Library/Application Support/Botling 3");
    expect(dir({ BOTLING_DATA_DIR: "/data/b3" })).toBe("/data/b3");
    expect(dir(v5)).toBe("/repo/desktop/.data-v3-core-v5");
    expect(dir(v5, true)).toBe("/Users/u/Library/Application Support/Botling 3 (Core v5)");
    expect(dir({ ...v5, BOTLING_DATA_DIR: "/data/b3" })).toBe("/data/b3-core-v5");
    expect(dir({ ...v5, BOTLING_DATA_DIR: "/data/b3/" })).toBe("/data/b3-core-v5");
    expect(dir({ ...v5, BOTLING_DATA_DIR: "/data/b3", BOTLING_FRONTEND_V5_DATA_DIR: "/data/v5" })).toBe("/data/v5");
  });

  it("refuses a Core v5 folder that is botlingd's after all: the same path, a symlink to it, another letter case", () => {
    const v5 = { BOTLING_FRONTEND_CORE: "v5" };
    expect(() => dir({ ...v5, BOTLING_DATA_DIR: "/data/b3", BOTLING_FRONTEND_V5_DATA_DIR: "/data/b3/" })).toThrow(/botlingd's data folder/);
    expect(() => dir({ ...v5, BOTLING_FRONTEND_V5_DATA_DIR: "/repo/desktop/.data-v3" })).toThrow(/botlingd's data folder/);
    const base = mkdtempSync(join(tmpdir(), "v5-dir-"));
    try {
      mkdirSync(join(base, "b3"));
      symlinkSync(join(base, "b3"), join(base, "alias"));
      expect(() => dir({ ...v5, BOTLING_DATA_DIR: join(base, "b3"), BOTLING_FRONTEND_V5_DATA_DIR: join(base, "alias") })).toThrow(/botlingd's data folder/);
      expect(() => dir({ ...v5, BOTLING_DATA_DIR: join(base, "b3"), BOTLING_FRONTEND_V5_DATA_DIR: join(base, "alias", "..", "b3") })).toThrow();
      expect(dir({ ...v5, BOTLING_DATA_DIR: join(base, "b3"), BOTLING_FRONTEND_V5_DATA_DIR: join(base, "v5") })).toBe(join(base, "v5"));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
    expect(canonicalPath("/No/Such/Dir", "darwin")).toBe(canonicalPath("/no/such/dir", "darwin"));
    expect(canonicalPath("/No/Such/Dir", "linux")).not.toBe(canonicalPath("/no/such/dir", "linux"));
  });
});

describe("V5CoreClient", () => {
  it("answers chat.snapshot with the bot list (main, maintainer, projects) and the main chat", async () => {
    const t = setup();
    t.core.set("main", { messages: [{ id: 1, role: "user", text: "hello" }, { id: 2, role: "coordinator", text: "hi there" }] });
    t.client.start();
    t.core.emit({ type: "ready" });
    await settle();
    const response = await t.ask({ type: "chat.snapshot" });
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    const result = response.result as { epoch: string; seq: number; bots: { id: string; role: string; maintainer?: true; avatar: string; folder: string }[] };
    expect(result.epoch).toBe("epoch-1");
    expect(result.seq).toBe(0);
    expect(result.bots.map((bot) => [bot.id, bot.role, bot.maintainer ?? false, bot.avatar])).toEqual([
      ["main", "main", false, "circle"], ["maintainer", "manager", true, "diamond"], ["p1", "manager", false, "square"], ["p2", "manager", false, "square"],
    ]);
    expect(result.bots.find((bot) => bot.id === "p1")?.folder).toBe("/work/alpha");
    expect(messagesOf(response).map((message) => [message.id, message.role, message.text])).toEqual([["1", "user", "hello"], ["2", "bot", "hi there"]]);
    expect(t.envelopes).toEqual([]);
    await t.client.stop();
    expect(t.core.closed).toBe(true);
  });

  it("streams a turn: started, delta, steps, finished, and the landed reply keeps the r.<mid> id", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    await t.ask({ type: "chat.shown", botId: "p1", view: "chat", tab: null });
    const from = t.client.seq;
    t.core.set("p1", {
      messages: [{ id: 5, role: "user", text: "do it" }],
      coordinator: { halted: false, live: { messageId: 5, text: "Hel", cancelling: false }, recent: [{ messageId: 5, status: "running" }] },
    });
    await t.changed("p1");
    t.core.set("p1", { coordinator: { halted: false, live: { messageId: 5, text: "Hello", tool: "Bash", cancelling: false }, recent: [{ messageId: 5, status: "running" }] } });
    await t.changed("p1");
    t.core.set("p1", {
      messages: [{ id: 5, role: "user", text: "do it" }, { id: 6, role: "coordinator", text: "Hello world" }],
      coordinator: { halted: false, recent: [{ messageId: 5, status: "completed" }] },
    });
    await t.changed("p1");

    const events = t.events();
    expect(events.map((event) => event.type)).toEqual([
      "message.added", "message.added", "turn.started", "bot.updated",
      "turn.delta", "turn.steps",
      "turn.finished", "message.updated", "bot.updated",
    ]);
    expectWellFormed(t.envelopes, from);
    expect(ofType(events, "message.added").map((event) => event.message.id)).toEqual(["5", "r.5"]);
    expect(ofType(events, "turn.started")[0]).toMatchObject({ turnId: "t.5", messageId: "r.5" });
    expect(ofType(events, "turn.delta")[0]).toMatchObject({ messageId: "r.5", text: "lo" });
    expect(ofType(events, "turn.steps")[0]?.steps.map((step) => [step.tool, step.done])).toEqual([["Bash", false]]);
    expect(ofType(events, "turn.finished")[0]).toMatchObject({ turnId: "t.5", messageId: "r.5", status: "done", text: "Hello world" });
    const landed = ofType(events, "message.updated")[0]!.message;
    expect(landed).toMatchObject({ id: "r.5", role: "bot", text: "Hello world", state: "done" });
    expect(landed.steps?.map((step) => step.done)).toEqual([true]);
    // The row id 6 never shows: the reload sees the same id the stream used.
    const again = messagesOf(await t.ask({ type: "chat.snapshot", botId: "p1" }));
    expect(again.map((message) => message.id)).toEqual(["5", "r.5"]);
    await t.client.stop();
  });

  it("sends: the pending line shows at once and Core v5's echo keeps its id", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    const from = t.client.seq;
    const response = await t.ask({ type: "chat.send", botId: "p1", text: "ship it" });
    expect(response).toMatchObject({ ok: true, result: { messageId: "fe-p-id1", turnId: null } });
    const sent = t.core.posts.find((post) => post.type === "send");
    expect(sent).toMatchObject({ type: "send", id: "p1", text: "ship it", requestId: "v5a-id2" });
    t.core.set("p1", { messages: [{ id: 9, role: "user", text: "ship it" }] });
    await t.changed("p1");
    const events = t.events();
    expect(events[0]).toMatchObject({ type: "message.added", message: { id: "fe-p-id1", role: "user", text: "ship it" } });
    expect(ofType(events, "message.updated").map((event) => event.message.id)).toEqual(["fe-p-id1"]);
    expect(ofType(events, "message.added")).toHaveLength(1);
    expectWellFormed(t.envelopes, from);
    await t.client.stop();
  });

  it("a refused send takes its line back and fails (the words stay in the box)", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    t.core.answers.send = () => ({ ok: false, status: 503 });
    const response = await t.ask({ type: "chat.send", botId: "p1", text: "lost" });
    expect(response).toMatchObject({ ok: false, error: { code: "core_unavailable" } });
    expect(t.events().map((event) => event.type)).toEqual(["message.added", "message.removed"]);
    expect(messagesOf(await t.ask({ type: "chat.snapshot", botId: "p1" }))).toEqual([]);
    await t.client.stop();
  });

  it("refuses what Core v5 cannot take before sending anything", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    const long = await t.ask({ type: "chat.send", botId: "p1", text: "x".repeat(8_193) });
    expect(long).toMatchObject({ ok: false, error: { code: "bad_request" } });
    const nul = await t.ask({ type: "chat.send", botId: "p1", text: "a\u0000b" });
    expect(nul).toMatchObject({ ok: false, error: { code: "bad_request" } });
    const both = await t.ask({ type: "chat.send", botId: "p1", text: "hi", to: "both" });
    expect(both).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(t.core.posts.some((post) => post.type === "send")).toBe(false);
    expect(t.envelopes).toEqual([]);
    await t.client.stop();
  });

  it("stops a turn through cancel; a turn Core v5 no longer has is not stopped", async () => {
    const t = await started();
    const stopped = await t.ask({ type: "turn.stop", botId: "p1", turnId: "t.5" });
    expect(stopped).toMatchObject({ ok: true, result: { stopped: true } });
    expect(t.core.posts.find((post) => post.type === "cancel")).toEqual({ type: "cancel", id: "p1", messageId: 5 });
    t.core.answers.cancel = () => ({ ok: false, status: 404 });
    expect(await t.ask({ type: "turn.stop", botId: "p1", turnId: "t.6" })).toMatchObject({ ok: true, result: { stopped: false } });
    expect(await t.ask({ type: "turn.stop", botId: "p1", turnId: "r.6" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    await t.client.stop();
  });

  it("approval cards: one decision for a double tap, and the card keeps its answer after it closes", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    const from = t.client.seq;
    t.core.set("p1", { approvals: [{ id: "a1", kind: "approve", version: 2, prompt: "Run rm -rf build?\nIn /work/alpha" }] });
    await t.changed("p1");
    const card = ofType(t.events(), "message.added")[0]!.message;
    expect(card).toMatchObject({ id: "ap.a1", role: "bot", approval: { tool: "Run rm -rf build?" } });
    expect(card.choices?.map((choice) => choice.label)).toEqual(["Allow", "Deny"]);
    t.core.answers.decide = () => { t.core.set("p1", { approvals: [] }); return undefined; };
    const [first, second] = await Promise.all([
      t.ask({ type: "chat.choose", botId: "p1", messageId: "ap.a1", index: 0 }),
      t.ask({ type: "chat.choose", botId: "p1", messageId: "ap.a1", index: 0 }),
    ]);
    expect([first, second].map((response) => response.ok && (response.result as { accepted: boolean }).accepted).sort()).toEqual([false, true]);
    expect(t.core.posts.filter((post) => post.type === "decide")).toEqual([
      { type: "decide", id: "a1", decision: { kind: "approve", version: 2, decision: "allow" } },
    ]);
    await settle();
    const closed = ofType(t.events(), "message.updated").map((event) => event.message);
    expect(closed.at(-1)).toMatchObject({ id: "ap.a1", chosen: 0 });
    expectWellFormed(t.envelopes, from);
    // The closed card is still in the chat (CS-14).
    expect(messagesOf(await t.ask({ type: "chat.snapshot", botId: "p1" })).map((message) => message.id)).toEqual(["ap.a1"]);
    await t.client.stop();
  });

  it("a stale decision (409) is not accepted; a reply card takes words through chat.answer", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    t.core.set("p1", { approvals: [
      { id: "a1", kind: "approve", version: 3, prompt: "Deploy?" },
      { id: "q1", kind: "reply", version: 1, prompt: "Which branch?" },
    ] });
    await t.changed("p1");
    t.core.answers.decide = (input) => (input.type === "decide" && input.id === "a1" ? { ok: false, status: 409 } : undefined);
    expect(await t.ask({ type: "chat.choose", botId: "p1", messageId: "ap.a1", index: 1 })).toMatchObject({ ok: true, result: { accepted: false } });
    expect(await t.ask({ type: "chat.choose", botId: "p1", messageId: "ap.q1", index: 0 })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(await t.ask({ type: "chat.answer", botId: "p1", messageId: "ap.q1", text: "main" })).toMatchObject({ ok: true, result: { accepted: true } });
    expect(t.core.posts.filter((post) => post.type === "decide").at(-1)).toEqual({ type: "decide", id: "q1", decision: { kind: "reply", version: 1, text: "main" } });
    const reply = ofType(t.events(), "message.added").find((event) => event.message.id === "ap.q1")!.message;
    expect(reply.choices).toEqual([]);
    await t.client.stop();
  });

  it("reads older lines with chat.history", async () => {
    const t = setup([MAIN, P1]);
    t.core.set("p1", { messages: [{ id: 1, role: "user", text: "old" }, { id: 2, role: "coordinator", text: "older reply" }, { id: 3, role: "user", text: "new" }] });
    // Core v5's newest page has only row 3; older pages are read with `before`.
    t.core.answers.snapshot = (input) => (input.type === "snapshot" && input.before === undefined && input.id === "p1"
      ? { ok: true, value: { ...t.core.snapshots.get("p1")!, messages: [{ id: 3, role: "user", text: "new" }], nextBefore: 3 } } : undefined);
    t.client.start();
    t.core.emit({ type: "ready" });
    await settle();
    const first = await t.ask({ type: "chat.snapshot", botId: "p1" });
    expect(messagesOf(first).map((message) => message.id)).toEqual(["3"]);
    if (first.ok) expect((first.result as { chat: { history?: unknown } }).chat.history).toEqual({ hasMore: true, older: 0 });
    const older = await t.ask({ type: "chat.history", botId: "p1", before: "3" });
    expect(older).toMatchObject({ ok: true, result: { hasMore: false, found: true } });
    if (older.ok) expect((older.result as { messages: MessageView[] }).messages.map((message) => message.text)).toEqual(["old", "older reply"]);
    expect(t.core.posts.at(-1)).toEqual({ type: "snapshot", id: "p1", before: 3 });
    await t.client.stop();
  });

  it("lists an engine's models from Core v5", async () => {
    const t = await started();
    t.core.answers.engineModels = () => ({ ok: true, value: [{ id: "claude-opus-5-5", name: "Opus 5.5", efforts: ["low", "high", "max"] }] });
    const response = await t.ask({ type: "engine.models", botId: "p1", engine: "claude" });
    expect(response).toMatchObject({ ok: true, result: { status: "ready", source: "core-v5", models: [{ id: "claude-opus-5-5", name: "Opus 5.5", efforts: ["low", "high", "max"] }] } });
    expect(t.core.posts.at(-1)).toEqual({ type: "engineModels", engine: "claude" });
    t.core.answers.engineModels = () => ({ ok: false, status: 503 });
    expect(await t.ask({ type: "engine.models", botId: "p1", engine: "codex" })).toMatchObject({ ok: true, result: { status: "unavailable", models: [] } });
    await t.client.stop();
  });

  it("a permission switch sets every project bot's mode on Core v5 (main and maintainer are left alone)", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot" });
    const response = await t.ask({ type: "settings.set", change: { key: "claudeBypassPermissions", value: true } });
    expect(response).toMatchObject({ ok: true, result: { claudeBypassPermissions: true } });
    expect(t.core.posts.filter((post) => post.type === "projectSettings")).toEqual([
      { type: "projectSettings", id: "p1", permissionMode: "full" },
      { type: "projectSettings", id: "p2", permissionMode: "full" },
    ]);
    expect(ofType(t.events(), "settings.updated")).toHaveLength(1);
    await t.client.stop();
  });

  it("a permission change Core v5 refuses for one project is put back on the others and not kept", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot" });
    t.core.answers.projectSettings = (input) => (input.type === "projectSettings" && input.id === "p2" ? { ok: false, status: 503 } : undefined);
    const response = await t.ask({ type: "settings.set", change: { key: "codexBypassPermissions", value: true } });
    expect(response).toMatchObject({ ok: false, error: { code: "core_unavailable" } });
    expect(t.core.posts.filter((post) => post.type === "projectSettings")).toEqual([
      { type: "projectSettings", id: "p1", permissionMode: "full" },
      { type: "projectSettings", id: "p2", permissionMode: "full" },
      { type: "projectSettings", id: "p1", permissionMode: "ask" },
      { type: "projectSettings", id: "p2", permissionMode: "ask" },
    ]);
    expect(ofType(t.events(), "settings.updated")).toHaveLength(0);
    expect(await t.ask({ type: "settings.get" })).toMatchObject({ ok: true, result: { codexBypassPermissions: false } });
    await t.client.stop();
  });

  it("refuses what is not wired yet, plugin commands (via), and requests after stop", async () => {
    const t = await started();
    expect(await t.ask({ type: "routines.list", botId: "p1" })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    const via = await t.ask({ type: "chat.read", botId: "p1" }, { plugin: "example.plugin" });
    expect(via).toMatchObject({ ok: false, error: { code: "forbidden" } });
    await t.client.stop();
    expect(await t.ask({ type: "settings.get" })).toMatchObject({ ok: false, error: { code: "core_unavailable" } });
  });

  it("shows the offline notice in the open chat and takes it away when Core v5 is back", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    await t.ask({ type: "chat.shown", botId: "p1", view: "chat", tab: null });
    const from = t.client.seq;
    t.core.emit({ type: "offline" });
    t.clock.advance(400);
    await settle();
    t.core.emit({ type: "ready" });
    t.clock.advance(50);
    await settle();
    const events = t.events();
    expect(events.slice(0, 2).map((event) => event.type)).toEqual(["message.added", "message.removed"]);
    expect(ofType(events, "message.added")[0]?.message).toMatchObject({ role: "notice" });
    expect(ofType(events, "message.added")[0]?.message.text).toMatch(/^Offline/);
    expectWellFormed(t.envelopes, from);
    await t.client.stop();
  });

  it("new and removed projects become bot.updated / bot.removed once the list was served", async () => {
    const t = await started([MAIN, P1]);
    await t.ask({ type: "chat.snapshot" });
    t.core.snapshots.set("p2", snapshotOf(P2));
    t.core.snapshots.delete("p1");
    await t.changed("p2");
    t.core.emit({ type: "refresh" });
    t.clock.advance(50);
    await settle();
    const events = t.events();
    expect(ofType(events, "bot.updated").map((event) => event.bot.id)).toContain("p2");
    expect(ofType(events, "bot.removed").map((event) => event.botId)).toEqual(["p1"]);
    const response = await t.ask({ type: "chat.snapshot" });
    if (response.ok) expect((response.result as { bots: { id: string }[] }).bots.map((bot) => bot.id).sort()).toEqual(["main", "p2"]);
    expectWellFormed(t.envelopes, 0);
    await t.client.stop();
  });

  it("reads a listed project's chat on demand when it was not read at start", async () => {
    const t = await started([MAIN, P1], { startLimit: 1 });
    t.core.set("p1", { messages: [{ id: 4, role: "user", text: "later" }] });
    expect(t.core.posts.filter((post) => post.type === "snapshot").map((post) => post.type === "snapshot" && post.id)).toEqual(["main"]);
    const response = await t.ask({ type: "chat.snapshot", botId: "p1" });
    expect(messagesOf(response).map((message) => message.text)).toEqual(["later"]);
    await t.client.stop();
  });

  it("keeps this window's choice on a card that closes before Core v5 answers the decision", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    t.core.set("p1", { approvals: [{ id: "a1", kind: "approve", version: 1, prompt: "Deploy?" }] });
    await t.changed("p1");
    let release = () => undefined as void;
    t.core.hold.decide = new Promise<void>((done) => { release = done; });
    const choosing = t.ask({ type: "chat.choose", botId: "p1", messageId: "ap.a1", index: 1 });
    await settle();
    // The change notice (the card closed) comes before the answer to the POST.
    t.core.set("p1", { approvals: [] });
    await t.changed("p1");
    expect(ofType(t.events(), "message.updated").at(-1)?.message).toMatchObject({ id: "ap.a1", chosen: 1 });
    expect(ofType(t.events(), "message.updated").some((event) => event.message.answer === "Answered elsewhere")).toBe(false);
    release();
    expect(await choosing).toMatchObject({ ok: true, result: { accepted: true } });
    await t.client.stop();
  });

  it("a refused decision leaves no choice behind (the card stays open)", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    t.core.set("p1", { approvals: [{ id: "a1", kind: "approve", version: 1, prompt: "Deploy?" }] });
    await t.changed("p1");
    t.core.answers.decide = () => ({ ok: false, status: 409 });
    expect(await t.ask({ type: "chat.choose", botId: "p1", messageId: "ap.a1", index: 0 })).toMatchObject({ ok: true, result: { accepted: false } });
    // Someone else answered: the card closes as answered elsewhere, not with this window's refused choice.
    t.core.set("p1", { approvals: [] });
    await t.changed("p1");
    expect(ofType(t.events(), "message.updated").at(-1)?.message).toMatchObject({ id: "ap.a1", answer: "Answered elsewhere" });
    await t.client.stop();
  });

  it("reads the permission mode of a project not loaded yet before changing any", async () => {
    const t = await started([MAIN, P1, P2], { startLimit: 1 });
    await t.ask({ type: "chat.snapshot" });
    t.core.set("p2", { project: { ...P2, permissionMode: "full" } });
    expect(await t.ask({ type: "settings.set", change: { key: "claudeBypassPermissions", value: true } })).toMatchObject({ ok: true });
    // p2 is already "full" (read from its snapshot): only p1 is changed.
    expect(t.core.posts.filter((post) => post.type === "projectSettings")).toEqual([{ type: "projectSettings", id: "p1", permissionMode: "full" }]);
    await t.client.stop();
  });

  it("changes no project when one project's mode cannot be read", async () => {
    const t = await started([MAIN, P1, P2], { startLimit: 1 });
    await t.ask({ type: "chat.snapshot" });
    t.core.answers.snapshot = (input) => (input.type === "snapshot" && input.id === "p2" ? { ok: false, status: 503 } : undefined);
    const response = await t.ask({ type: "settings.set", change: { key: "claudeBypassPermissions", value: true } });
    expect(response).toMatchObject({ ok: false, error: { code: "core_unavailable" } });
    expect(t.core.posts.some((post) => post.type === "projectSettings")).toBe(false);
    expect(await t.ask({ type: "settings.get" })).toMatchObject({ ok: true, result: { claudeBypassPermissions: false } });
    await t.client.stop();
  });

  it("puts the projects back when the setting cannot be saved", async () => {
    const failing = new LocalStore({
      settings: { read: () => ({}), write: () => { throw new Error("disk full"); } },
      choices: { read: () => ({}), write: () => undefined },
    }, "en");
    const t = await started([MAIN, P1], { store: failing });
    await t.ask({ type: "chat.snapshot" });
    const response = await t.ask({ type: "settings.set", change: { key: "agyBypassPermissions", value: true } });
    expect(response).toMatchObject({ ok: false, error: { code: "internal" } });
    expect(t.core.posts.filter((post) => post.type === "projectSettings")).toEqual([
      { type: "projectSettings", id: "p1", permissionMode: "full" },
      { type: "projectSettings", id: "p1", permissionMode: "ask" },
    ]);
    expect(ofType(t.events(), "settings.updated")).toHaveLength(0);
    await t.client.stop();
  });

  it("runs quick permission changes one after another, never interleaved", async () => {
    const t = await started([MAIN, P1, P2]);
    await t.ask({ type: "chat.snapshot" });
    let release = () => undefined as void;
    t.core.hold.projectSettings = new Promise<void>((done) => { release = done; });
    t.core.answers.projectSettings = (input) => {
      if (input.type === "projectSettings" && input.permissionMode) t.core.set(input.id, { project: { ...t.core.snapshots.get(input.id)!.project, permissionMode: input.permissionMode } });
      return undefined;
    };
    const on = t.ask({ type: "settings.set", change: { key: "claudeBypassPermissions", value: true } });
    const off = t.ask({ type: "settings.set", change: { key: "claudeBypassPermissions", value: false } });
    await settle();
    release();
    await Promise.all([on, off]);
    await settle();
    const modes = t.core.posts.filter((post) => post.type === "projectSettings").map((post) => post.type === "projectSettings" && `${post.id}:${post.permissionMode}`);
    expect(modes).toEqual(["p1:full", "p2:full", "p1:ask", "p2:ask"]);
    expect(await t.ask({ type: "settings.get" })).toMatchObject({ ok: true, result: { claudeBypassPermissions: false } });
    await t.client.stop();
  });

  it("authorizes a link only as v3 does: a Markdown link in a bot line, never a bare mention, a pin or a card picture", async () => {
    const fresh = setup();
    fresh.core.set("p1", { messages: [
      { id: 1, role: "user", text: "see https://user.example/x" },
      { id: 2, role: "coordinator", text: "Here: [report](https://ok.example/r) and https://bare.example/b" },
    ] });
    fresh.client.start();
    fresh.core.emit({ type: "ready" });
    await settle();
    type LinkExtra = Partial<Pick<Extract<Command, { type: "link.authorize" }>, "source" | "messageId" | "pinId" | "cardImage">>;
    const check = async (extra: LinkExtra) => {
      const response = await fresh.ask({ type: "link.authorize", botId: "p1", url: "https://ok.example/r", ...extra });
      return response.ok ? response.result : response.error;
    };
    expect(await check({})).toEqual({ result: true, linked: true });
    expect(await check({ source: "user", messageId: "2" })).toEqual({ result: true, linked: true });
    expect(await check({ messageId: "1" })).toEqual({ result: false, linked: false });
    expect(await check({ messageId: "99" })).toEqual({ result: false, linked: false });
    expect(await check({ pinId: "pin1" })).toEqual({ result: false, linked: false });
    expect(await check({ cardImage: "a".repeat(40) })).toEqual({ result: false, linked: false });
    expect(await fresh.ask({ type: "link.authorize", botId: "p1", url: "https://bare.example/b" })).toMatchObject({ ok: true, result: { result: false, linked: false } });
    expect(await fresh.ask({ type: "link.authorize", botId: "p1", url: "https://user.example/x", source: "user" })).toMatchObject({ ok: true, result: { result: false, linked: false } });
    await fresh.client.stop();
  });

  it("puts back a project whose change failed uncertainly (502) along with the ones before it", async () => {
    const t = await started([MAIN, P1, P2]);
    await t.ask({ type: "chat.snapshot" });
    let p2Calls = 0;
    t.core.answers.projectSettings = (input) => (input.type === "projectSettings" && input.id === "p2" && ++p2Calls === 1 ? { ok: false, status: 502 } : undefined);
    const response = await t.ask({ type: "settings.set", change: { key: "claudeBypassPermissions", value: true } });
    expect(response).toMatchObject({ ok: false, error: { code: "core_unavailable" } });
    if (!response.ok) expect(response.error.message).not.toMatch(/kept the new mode/);
    const modes = t.core.posts.filter((post) => post.type === "projectSettings").map((post) => post.type === "projectSettings" && `${post.id}:${post.permissionMode}`);
    expect(modes).toEqual(["p1:full", "p2:full", "p1:ask", "p2:ask"]);
    await t.client.stop();
  });

  it("corrects a card closed with this window's choice when Core v5 then refuses the decision (409)", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    t.core.set("p1", { approvals: [{ id: "a1", kind: "approve", version: 1, prompt: "Deploy?" }] });
    await t.changed("p1");
    let release = () => undefined as void;
    t.core.hold.decide = new Promise<void>((done) => { release = done; });
    t.core.answers.decide = () => ({ ok: false, status: 409 });
    const choosing = t.ask({ type: "chat.choose", botId: "p1", messageId: "ap.a1", index: 0 });
    await settle();
    t.core.set("p1", { approvals: [] });
    await t.changed("p1");
    expect(ofType(t.events(), "message.updated").at(-1)?.message).toMatchObject({ id: "ap.a1", chosen: 0 });
    const from = t.client.seq;
    release();
    expect(await choosing).toMatchObject({ ok: true, result: { accepted: false } });
    const after = t.envelopes.filter((envelope) => envelope.seq > from);
    expect(after.map((envelope) => envelope.event.type)).toEqual(["message.updated"]);
    const fixed = ofType(after.map((envelope) => envelope.event), "message.updated")[0]!.message;
    expect(fixed).toMatchObject({ id: "ap.a1", answer: "Answered elsewhere" });
    expect(fixed.chosen).toBeUndefined();
    expectWellFormed(t.envelopes, 0);
    const card = messagesOf(await t.ask({ type: "chat.snapshot", botId: "p1" })).find((message) => message.id === "ap.a1");
    expect(card).toMatchObject({ answer: "Answered elsewhere" });
    expect(card?.chosen).toBeUndefined();
    await t.client.stop();
  });
});
