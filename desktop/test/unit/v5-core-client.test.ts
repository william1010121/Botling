// V5CoreClient (src/main-v3/v5-adapter): the v3 window's client to Core v5. A fake Core v5 (its HTTP answers and SSE
// notices) and a hand-driven clock; every envelope that leaves is checked with the renderer's own `EventEnvelope`, and
// the seq must have no gap.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deferred } from "../kernel-driver";
import {
  BotSettingsView, DoctorView, EventEnvelope, PluginsView, ResponseEnvelope, SkillsView, type Command, type Event, type MessageView,
} from "../../src/contract";
import { attachmentURL } from "../../src/contract/attachment-url";
import type { PilotInput, PilotLiveFrame, PilotProject, PilotResult, PilotSnapshot, PilotStep } from "../../src/contract/pilot";
import type { RequestVia } from "../../src/contract/request-via";
import type { Clock } from "../../src/fe-link/link-types";
import { V5CoreClient, type V5CoreClientOptions, type V5Event } from "../../src/main-v3/v5-adapter/client";
import { builtinPluginsDir, builtinsOnce, fileCache } from "../../src/main-v3/v5-adapter/connection";
import { canonicalPath, frontendCore, frontendDataDir } from "../../src/main-v3/v5-adapter/core-client-like";
import { LocalStore, localStoreFiles } from "../../src/main-v3/v5-adapter/local-store";
import { V5_MACHINES } from "../../src/main-v3/v5-adapter/v5-exclusives";
import type { BuiltinScan } from "../../src/main-v3/v5-adapter/plugins-bridge";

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
  emit: (event: V5Event) => void = () => undefined;
  readonly uploads: { projectId: string; name: string; mimeType: string; text: string }[] = [];
  readonly downloads: string[] = [];
  readonly kept: { type: string; text: string }[] = [];
  /** Downloads wait for this before they answer (a file read while the bot goes away). */
  downloadHold: Promise<void> | null = null;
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
    if (input.type === "subBotReplyClaim") {
      const replies = this.snapshots.get(input.id)?.subBotReplies ?? [];
      const claimed = replies.some(reply => reply.id === input.messageId);
      if (claimed) this.set(input.id, { subBotReplies: replies.filter(reply => reply.id !== input.messageId) });
      return { ok: true, value: { claimed } };
    }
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

interface SetupOptions {
  newId?: () => string; store?: LocalStore; startLimit?: number;
  machines?: boolean;
  /** The bridges' collaborators (built-in plugins, Doctor, Skills). */
  bridges?: Pick<V5CoreClientOptions, "builtins" | "doctor" | "skills">;
}

function setup(projects: PilotProject[] = [MAIN, KEEPER, P1, P2], options: SetupOptions = {}) {
  const core = new FakeCore(projects);
  const clock = new FakeClock();
  const envelopes: EventEnvelope[] = [];
  const audits: string[] = [];
  let ids = 0;
  let active = "local";
  const client = new V5CoreClient({
    onEvent: (envelope) => envelopes.push(envelope),
    audit: (entry) => audits.push(entry),
    connection: (emit) => {
      core.emit = emit;
      return {
        connect: () => undefined,
        ...(options.machines && {
          machines: () => ({ active, machines: ["local", "other"].map(id => ({ id, label: id, online: true, removable: false })) }),
          use: (id: string) => { active = id; },
        }),
        post: async (input) => {
          core.posts.push(input);
          const wait = core.hold[input.type];
          if (wait) await wait;
          return core.answer(input);
        },
        upload: async (projectId, file) => {
          core.uploads.push({ projectId, name: file.name, mimeType: file.mimeType, text: file.bytes.toString("utf8") });
          const id = `00000000-0000-4000-8000-${String(core.uploads.length).padStart(12, "0")}`;
          return { ok: true, value: { id, sha256: "a".repeat(64), name: file.name, mimeType: file.mimeType, size: file.bytes.length } };
        },
        download: async (projectId, messageId, position) => {
          core.downloads.push(`${projectId}:${messageId}/${position}`);
          if (core.downloadHold) await core.downloadHold;
          return { ok: true, bytes: Buffer.from("PNGDATA") };
        },
        close: async () => { core.closed = true; },
      };
    },
    files: { keep: (bytes, type) => { core.kept.push({ type, text: bytes.toString("utf8") }); return `/cache/${core.kept.length}`; } },
    store: options.store ?? new LocalStore(null, "en"),
    ...(options.startLimit !== undefined ? { startLimit: options.startLimit } : {}),
    ...options.bridges,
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
    expect(await t.ask({ type: "task.output", botId: "p1", messageId: "1", taskId: "x" })).toMatchObject({ ok: false, error: { code: "forbidden" } });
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

  it("live frames carry text and steps between snapshots; a gap reads the snapshot again, an older snapshot changes nothing", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    const at = 1_700_000_000_000;
    const running = (seq: number, text: string, steps: PilotStep[]) => ({
      halted: false, live: { messageId: 5, text, cancelling: false, seq, steps }, recent: [{ messageId: 5, status: "running" as const }],
    });
    t.core.set("p1", { messages: [{ id: 5, role: "user", text: "go", createdAt: at }], coordinator: running(1, "", []) });
    await t.changed("p1");
    expect(ofType(t.events(), "message.added")[0]?.message).toMatchObject({ id: "5", time: new Date(at).toISOString() });
    const live = (frame: Omit<PilotLiveFrame, "projectId" | "lane" | "id">) => t.core.emit({ type: "live", frame: { projectId: "p1", lane: "coordinator", id: 5, ...frame } });
    let from = t.client.seq;
    live({ seq: 2, textDelta: "Hi", steps: [{ id: "s1", name: "Bash", detail: "ls", status: "running" }] });
    await settle();
    let after = t.envelopes.filter((envelope) => envelope.seq > from).map((envelope) => envelope.event);
    expect(after.map((event) => event.type)).toEqual(["turn.delta", "turn.steps"]);
    expect(ofType(after, "turn.delta")[0]).toMatchObject({ messageId: "r.5", text: "Hi" });
    expect(ofType(after, "turn.steps")[0]?.steps).toMatchObject([{ id: "s1", tool: "Bash", detail: "ls", done: false }]);
    // A stale or repeated frame is dropped; a gap (4 after 2) is kept and the snapshot is read again.
    from = t.client.seq;
    live({ seq: 2, textDelta: "Hi" });
    live({ seq: 4, textDelta: "!", steps: [{ id: "s2", name: "Read", status: "running" }], removed: ["s1"] });
    t.core.set("p1", { coordinator: running(3, "Hi there", [{ id: "s1", name: "Bash", detail: "ls", status: "done" }]) });
    t.clock.advance(50);
    await settle();
    after = t.envelopes.filter((envelope) => envelope.seq > from).map((envelope) => envelope.event);
    expect(after.filter((event) => event.type === "turn.delta").map((event) => event.type === "turn.delta" && event.text)).toEqual([" there", "!"]);
    expect(ofType(after, "turn.steps").at(-1)?.steps.map((step) => [step.id, step.done])).toEqual([["s2", false]]);
    // The snapshot Core v5 answers next can be behind the frames: the live line does not go back.
    from = t.client.seq;
    await t.changed("p1");
    expect(t.envelopes.filter((envelope) => envelope.seq > from)).toEqual([]);
    // The reply row lands with the steps Core v5 kept and its own time.
    t.core.set("p1", {
      messages: [{ id: 5, role: "user", text: "go", createdAt: at }, { id: 6, role: "coordinator", text: "Hi there!", createdAt: at + 5_000,
        steps: [{ id: "s1", name: "Bash", status: "done" }, { id: "s2", name: "Read", status: "failed" }] }],
      coordinator: { halted: false, recent: [{ messageId: 5, status: "completed" }] },
    });
    await t.changed("p1");
    const landed = ofType(t.events(), "message.updated").at(-1)!.message;
    expect(landed).toMatchObject({ id: "r.5", text: "Hi there!", state: "done", time: new Date(at + 5_000).toISOString() });
    expect(landed.steps?.map((step) => [step.id, step.done, step.failed])).toEqual([["s1", true, false], ["s2", true, true]]);
    // A frame of the finished turn changes nothing.
    from = t.client.seq;
    live({ seq: 9, textDelta: "late" });
    await settle();
    expect(t.envelopes.filter((envelope) => envelope.seq > from)).toEqual([]);
    expectWellFormed(t.envelopes, 0);
    await t.client.stop();
  });

  it("shows message metadata (reply, reactions, question buttons) and reacts by compare-and-set, once more after a conflict", async () => {
    const t = setup();
    t.core.set("p1", { messages: [
      { id: 1, role: "user", text: "first" },
      { id: 2, role: "coordinator", text: "pick one", meta: {
        replyTo: { value: 1, version: 1 }, reactions: { value: [{ emoji: "👍", actor: "user" }], version: 2 },
        choices: { value: { options: [{ label: "Yes" }, { label: "No", detail: "not now" }] }, version: 1 },
      } },
    ] });
    t.client.start();
    t.core.emit({ type: "ready" });
    await settle();
    const line = messagesOf(await t.ask({ type: "chat.snapshot", botId: "p1" })).find((message) => message.id === "2")!;
    expect(line).toMatchObject({ replyTo: "1", replyPreview: "first", reactions: [{ emoji: "👍", actor: "user" }], chosen: null });
    expect(line.choices?.map((choice) => [choice.label, choice.detail])).toEqual([["Yes", null], ["No", "not now"]]);
    // Someone else reacted first (409): the snapshot is read again and the write is built on what won.
    let metaCalls = 0;
    t.core.answers.messageMeta = (input) => {
      if (input.type !== "messageMeta" || input.meta.key !== "reactions" || ++metaCalls > 1) return { ok: true, value: { version: 4 } };
      t.core.set("p1", { messages: [t.core.snapshots.get("p1")!.messages[0]!, { ...t.core.snapshots.get("p1")!.messages[1]!, meta: {
        ...t.core.snapshots.get("p1")!.messages[1]!.meta, reactions: { value: [{ emoji: "👍", actor: "user" }, { emoji: "❤️", actor: "bot" }], version: 3 },
      } }] });
      return { ok: false, status: 409 };
    };
    expect(await t.ask({ type: "chat.react", botId: "p1", messageId: "2", emoji: "🎉", present: true })).toMatchObject({ ok: true, result: { changed: true } });
    const writes = t.core.posts.filter((post) => post.type === "messageMeta");
    expect(writes.map((post) => post.type === "messageMeta" && post.meta)).toEqual([
      { key: "reactions", version: 2, value: [{ emoji: "👍", actor: "user" }, { emoji: "🎉", actor: "user" }] },
      { key: "reactions", version: 3, value: [{ emoji: "👍", actor: "user" }, { emoji: "❤️", actor: "bot" }, { emoji: "🎉", actor: "user" }] },
    ]);
    expect(ofType(t.events(), "message.updated").at(-1)?.message.reactions).toEqual([{ emoji: "👍", actor: "user" }, { emoji: "❤️", actor: "bot" }]);
    // Already there: nothing is written.
    expect(await t.ask({ type: "chat.react", botId: "p1", messageId: "2", emoji: "👍", present: true })).toMatchObject({ ok: true, result: { changed: false } });
    expect(t.core.posts.filter((post) => post.type === "messageMeta")).toHaveLength(2);
    expect(await t.ask({ type: "chat.react", botId: "p1", messageId: "r.9", emoji: "👍", present: true })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expectWellFormed(t.envelopes, 0);
    await t.client.stop();
  });

  it("a question's button is kept on the line once (double tap) and sent with a request id of its own; a reply links its line", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    t.core.set("p1", { messages: [{ id: 2, role: "coordinator", text: "Ship it?", meta: {
      choices: { value: { options: [{ label: "Yes" }, { label: "No" }] }, version: 1 },
    } }] });
    await t.changed("p1");
    t.core.answers.messageMeta = () => ({ ok: true, value: { version: 2 } });
    const [first, second] = await Promise.all([
      t.ask({ type: "chat.choose", botId: "p1", messageId: "2", index: 1 }),
      t.ask({ type: "chat.choose", botId: "p1", messageId: "2", index: 1 }),
    ]);
    expect([first, second].map((response) => response.ok && (response.result as { accepted: boolean }).accepted).sort()).toEqual([false, true]);
    expect(t.core.posts.filter((post) => post.type === "messageMeta").map((post) => post.type === "messageMeta" && post.meta)).toEqual([
      { key: "choices", version: 1, value: { options: [{ label: "Yes" }, { label: "No" }], chosen: 1 } },
    ]);
    expect(t.core.posts.filter((post) => post.type === "send")).toEqual([{ type: "send", id: "p1", requestId: "v5q-2-1", text: "No" }]);
    expect(await t.ask({ type: "chat.choose", botId: "p1", messageId: "7", index: 0 })).toMatchObject({ ok: false, error: { code: "not_found" } });
    // A reply: the pending line shows the line it answers; once sent, the stored row is linked (version 0: created).
    t.core.answers.send = () => ({ ok: true, value: { id: 9 } });
    const from = t.client.seq;
    expect(await t.ask({ type: "chat.send", botId: "p1", text: "why?", replyTo: "2" })).toMatchObject({ ok: true });
    expect(ofType(t.envelopes.filter((envelope) => envelope.seq > from).map((envelope) => envelope.event), "message.added")[0]?.message)
      .toMatchObject({ role: "user", text: "why?", replyTo: "2", replyPreview: "Ship it?" });
    expect(t.core.posts.filter((post) => post.type === "messageMeta").at(-1)).toEqual({
      type: "messageMeta", id: "p1", messageId: 9, meta: { key: "replyTo", version: 0, value: 2 },
    });
    // A line not stored yet cannot be answered: nothing is sent.
    const sends = t.core.posts.filter((post) => post.type === "send").length;
    expect(await t.ask({ type: "chat.send", botId: "p1", text: "and?", replyTo: "r.5" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(t.core.posts.filter((post) => post.type === "send")).toHaveLength(sends);
    await t.client.stop();
  });

  it("workers: listed ones run (rows, live card), agent.stop cancels once, a report completes one, an unknown end is dropped", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    const from = t.client.seq;
    t.core.set("p1", {
      workers: [
        { id: "w1", task: "Fix the tests\nall of them", status: "running", engine: "codex", model: "gpt-5" },
        { id: "w2", task: "Write the notes", status: "running" },
        { id: "w3", task: "Vanish", status: "queued" },
      ],
      workerLive: [{ workerId: "w1", tool: "Bash", text: "running the tests" }],
    });
    await t.changed("p1");
    expect(ofType(t.events(), "subagent.updated").map((event) => [event.subagent.id, event.subagent.status])).toEqual([["w1", "running"], ["w2", "running"], ["w3", "running"]]);
    const row = ofType(t.events(), "bot.updated").at(-1)!.bot;
    expect(row.subagents).toBe(3);
    expect(row.subagentRows?.map((r) => [r.id, r.title, r.status, r.head])).toEqual([
      ["w1", "Fix the tests", "running", "codex"], ["w2", "Write the notes", "running", null], ["w3", "Vanish", "running", null],
    ]);
    const card = await t.ask({ type: "subagent.view", botId: "p1", subagentId: "w1" });
    expect(card).toMatchObject({ ok: true, result: { subagent: { id: "w1", status: "running", engine: "codex", model: "gpt-5", result: "running the tests" } } });
    if (card.ok) expect((card.result as { subagent: { steps: { tool: string; done: boolean }[] } }).subagent.steps).toMatchObject([{ tool: "Bash", done: false }]);
    expect(await t.ask({ type: "subagent.view", botId: "p1", subagentId: "constructor" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await t.ask({ type: "agent.stop", botId: "p1", subagentId: "__proto__" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    // Stop w1 (a double tap posts once); w2's report row comes; w3 leaves without one.
    t.core.answers.workerCancel = () => {
      t.core.set("p1", { workers: [], workerLive: [], messages: [{ id: 7, role: "worker", text: "Notes written.", workerId: "w2" }] });
      return undefined;
    };
    const [stop1, stop2] = await Promise.all([
      t.ask({ type: "agent.stop", botId: "p1", subagentId: "w1" }),
      t.ask({ type: "agent.stop", botId: "p1", subagentId: "w1" }),
    ]);
    expect([stop1, stop2].map((response) => response.ok && (response.result as { stopped: boolean }).stopped).sort()).toEqual([false, true]);
    expect(t.core.posts.filter((post) => post.type === "workerCancel")).toEqual([{ type: "workerCancel", id: "p1", workerId: "w1" }]);
    const ended = ofType(t.events(), "subagent.updated").slice(3).map((event) => [event.subagent.id, event.subagent.status, event.subagent.result]);
    expect(ended).toEqual([["w1", "stopped", "running the tests"], ["w2", "completed", "Notes written."]]);
    expect(ofType(t.events(), "bot.updated").at(-1)!.bot.subagentRows?.map((r) => [r.id, r.status])).toEqual([["w1", "stopped"], ["w2", "completed"]]);
    expect(await t.ask({ type: "agent.stop", botId: "p1", subagentId: "w1" })).toMatchObject({ ok: true, result: { stopped: false } });
    expect(t.core.posts.filter((post) => post.type === "workerCancel")).toHaveLength(1);
    expectWellFormed(t.envelopes, from);
    await t.client.stop();
  });

  it("routines: lists Core v5's (a watch with its last run), creates, pauses, and tells a change seen in a later snapshot", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    const daily = { id: "r1", task: "Daily digest", kind: "recurring" as const, status: "active" as const, at: null, cron: "0 9 * * *", timezone: "UTC", lastDue: 1_700_000_000_000 };
    const watch = { id: "r2", task: "Check build", kind: "watch" as const, status: "paused" as const, at: null, cron: "*/5 * * * *", timezone: "UTC", command: "npm test" };
    let rows: (typeof daily | typeof watch)[] = [daily, watch];
    t.core.answers.routineList = () => ({ ok: true, value: { routines: rows, nextBefore: null } });
    t.core.answers.routineHistory = () => ({ ok: true, value: { runs: [{ dueAt: 1_700_000_100_000, state: "quiet", outcome: "failed" }] } });
    const listed = await t.ask({ type: "routines.list", botId: "p1" });
    expect(listed.ok).toBe(true);
    const list = (listed.ok ? listed.result : null) as { routines: { id: string; kind: string; status: string; next: string | null; lastRun: string | null; lastResult: string | null; watch?: { command: string; state: string } }[]; error: null };
    expect(list.error).toBeNull();
    expect(list.routines.map((r) => [r.id, r.kind, r.status, r.lastResult])).toEqual([["r1", "recurring", "pending", "sent"], ["r2", "recurring", "paused", "failed"]]);
    expect(list.routines[0]!.next).not.toBeNull();
    expect(list.routines[0]!.lastRun).toBe(new Date(1_700_000_000_000).toISOString());
    expect(list.routines[1]).toMatchObject({ next: null, watch: { command: "npm test", state: "failing" } });
    expect(t.core.posts.filter((post) => post.type === "routineHistory")).toEqual([{ type: "routineHistory", id: "p1", routineId: "r2" }]);
    // Create: the time goes as ISO with its offset; the list is read again and told.
    const created = await t.ask({ type: "routines.change", botId: "p1", operation: "create", task: "Remind me", at: "2030-01-01T09:00:00+08:00" });
    expect(created.ok).toBe(true);
    const create = t.core.posts.find((post) => post.type === "routineCreate");
    expect(create).toMatchObject({ type: "routineCreate", id: "p1", schedule: { kind: "once", task: "Remind me", at: "2030-01-01T01:00:00.000Z" } });
    expect(ofType(t.events(), "routines.updated")).toHaveLength(1);
    expect(await t.ask({ type: "routines.change", botId: "p1", operation: "create", kind: "watch", task: "x", cron: "* * * * *" }))
      .toMatchObject({ ok: false, error: { code: "bad_request" } });
    t.core.answers.routineControl = () => ({ ok: false, status: 409 });
    expect(await t.ask({ type: "routines.change", botId: "p1", operation: "pause", id: "r1" })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(t.core.posts.filter((post) => post.type === "routineControl")).toEqual([{ type: "routineControl", id: "p1", routineId: "r1", operation: "pause" }]);
    // Paused elsewhere: the next snapshot of the bot reads the list again and tells it.
    rows = [{ ...daily, status: "paused" as never }, watch];
    await t.changed("p1");
    await settle();
    const told = ofType(t.events(), "routines.updated").at(-1)!;
    expect(ofType(t.events(), "routines.updated")).toHaveLength(2);
    expect(told.routines.map((r) => [r.id, r.status])).toEqual([["r1", "paused"], ["r2", "paused"]]);
    expectWellFormed(t.envelopes, 0);
    await t.client.stop();
  });

  it("files: uploaded when added, sent by id (even with no words), and a line's file is read only when it is this chat's", async () => {
    const t = await started();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    t.core.set("p1", {
      messages: [{ id: 3, role: "coordinator", text: "the chart" }],
      attachments: [{ id: 0, messageId: 3, name: "chart.png", sha256: null, mimeType: "image/png" }],
    });
    await t.changed("p1");
    const line = messagesOf(await t.ask({ type: "chat.snapshot", botId: "p1" }))[0]!;
    expect(line.attachments).toEqual([{ name: "chart.png", kind: "image", url: attachmentURL("p1", "v5:3/0") }]);
    const added = await t.ask({ type: "files.data", botId: "p1", name: "notes.txt", base64: Buffer.from("hello").toString("base64") });
    expect(added).toMatchObject({ ok: true, result: { files: [{ name: "notes.txt", kind: "file" }] } });
    expect(t.core.uploads).toEqual([{ projectId: "p1", name: "notes.txt", mimeType: "text/plain", text: "hello" }]);
    expect(ofType(t.events(), "files.updated").at(-1)?.files.map((file) => file.name)).toEqual(["notes.txt"]);
    const binary = await t.ask({ type: "files.data", botId: "p1", name: "blob.bin", base64: Buffer.from([0, 255, 1]).toString("base64") });
    expect(binary).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(t.core.uploads).toHaveLength(1);
    const pendingId = added.ok ? (added.result as { files: { id: string }[] }).files[0]!.id : "";
    expect(await t.ask({ type: "attachment.file", botId: "p1", ref: `pending:${pendingId}` })).toMatchObject({ ok: true, result: { path: "/cache/1", type: "text/plain" } });
    expect(await t.ask({ type: "chat.send", botId: "p1", text: "" })).toMatchObject({ ok: true });
    expect(t.core.posts.find((post) => post.type === "send")).toMatchObject({ text: "", attachmentIds: ["00000000-0000-4000-8000-000000000001"] });
    expect(ofType(t.events(), "message.added").at(-1)?.message.attachments).toMatchObject([{ name: "notes.txt", kind: "file" }]);
    expect(ofType(t.events(), "files.updated").at(-1)?.files).toEqual([]);
    expect(await t.ask({ type: "chat.send", botId: "p1", text: "  " })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    // A line's file: read from Core v5 once asked; refs that are not this chat's never are.
    expect(await t.ask({ type: "attachment.file", botId: "p1", ref: "v5:3/0" })).toMatchObject({ ok: true, result: { path: "/cache/2", type: "image/png" } });
    expect(t.core.downloads).toEqual(["p1:3/0"]);
    for (const ref of ["v5:3/1", "v5:99/0", "constructor", "__proto__", "/etc/passwd", "pending:nope"]) {
      expect(await t.ask({ type: "attachment.file", botId: "p1", ref })).toMatchObject({ ok: false, error: { code: "not_found" } });
    }
    expect(t.core.downloads).toHaveLength(1);
    const removed = await t.ask({ type: "files.data", botId: "p1", name: "a.txt", base64: Buffer.from("a").toString("base64") });
    const id = removed.ok ? (removed.result as { files: { id: string }[] }).files[0]!.id : "";
    expect(await t.ask({ type: "files.remove", botId: "p1", id })).toMatchObject({ ok: true, result: { files: [] } });
    expectWellFormed(t.envelopes, 0);
    await t.client.stop();
  });

  it("keeps nothing of a line's file when its bot goes away while the file is read", async () => {
    const t = await started([MAIN, P1]);
    await t.ask({ type: "chat.snapshot" });
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    t.core.set("p1", { messages: [{ id: 3, role: "coordinator", text: "chart" }], attachments: [{ id: 0, messageId: 3, name: "c.png", sha256: null }] });
    await t.changed("p1");
    let release = () => undefined as void;
    t.core.downloadHold = new Promise<void>((done) => { release = done; });
    const reading = t.ask({ type: "attachment.file", botId: "p1", ref: "v5:3/0" });
    await settle();
    t.core.snapshots.delete("p1");
    t.core.emit({ type: "refresh" });
    t.clock.advance(50);
    await settle();
    expect(ofType(t.events(), "bot.removed").map((event) => event.botId)).toEqual(["p1"]);
    release();
    expect(await reading).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(t.core.downloads).toEqual(["p1:3/0"]);
    expect(t.core.kept).toEqual([]);
    await t.client.stop();
  });
});

/** Core v5 makes a project on `create` and takes its folder on `projectSettings {cwd}` (as its HTTP API does). */
function making(core: FakeCore): void {
  core.answers.create = (input) => {
    if (input.type !== "create") return undefined;
    core.snapshots.set(input.id, snapshotOf({ id: input.id, name: input.name, role: "project" }));
    return { ok: true, value: null };
  };
  core.answers.projectSettings = (input) => {
    if (input.type !== "projectSettings" || input.cwd === undefined) return undefined;
    core.set(input.id, { project: { ...core.snapshots.get(input.id)!.project, cwd: input.cwd } });
    return { ok: true, value: null };
  };
}

const BUILTINS: BuiltinScan = {
  plugins: [
    { name: "botling.report", title: "Report", version: "1.0.0", description: null, parts: ["claude"], permissions: [] },
    { name: "botling.catchup", title: "Catch-up", version: "1.0.0", description: null, parts: ["host"], permissions: [] },
  ],
  broken: [{ folder: "botling.bad", problems: ["Its package.json is not JSON."] }],
};

const EMPTY_SKILLS: SkillsView = { skills: [], bots: [], common: [], pending: { add: [], remove: [], whenIdle: false }, running: [], max: 12, lastApplied: null };

describe("V5CoreClient: plugins and settings bridges (Phase 2C)", () => {
  it("bots.create makes one Core v5 project for a double tap, keeps its job on disk, and tells the new row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v5-jobs-"));
    try {
      const store = new LocalStore(localStoreFiles(dir), "en");
      const t = await started(undefined, { store });
      making(t.core);
      await t.ask({ type: "chat.snapshot" });
      const from = t.client.seq;
      const [first, second] = await Promise.all([
        t.ask({ type: "bots.create", name: "Writer", job: "Write the docs" }),
        t.ask({ type: "bots.create", name: "writer", job: "Write the docs" }),
      ]);
      if (!first.ok || !second.ok) throw new Error("bots.create failed");
      expect(second.result).toEqual(first.result);
      const { botId } = first.result as { botId: string; created: boolean };
      expect(first.result).toEqual({ botId, created: true });
      expect(botId).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/);
      expect(t.core.posts.filter((post) => post.type === "create")).toEqual([{ type: "create", id: botId, name: "Writer" }]);
      expect(store.jobOf(botId)).toBe("Write the docs");
      expect(new LocalStore(localStoreFiles(dir), "en").jobOf(botId)).toBe("Write the docs");
      expect(ofType(t.events(), "bot.updated").filter((event) => event.bot.id === botId).at(-1)?.bot.name).toBe("Writer");
      expectWellFormed(t.envelopes.slice(from), from);
      // The same name later is that bot: nothing more is made.
      expect(await t.ask({ type: "bots.create", name: "WRITER", job: "Another job" })).toMatchObject({ ok: true, result: { botId, created: false } });
      expect(t.core.posts.filter((post) => post.type === "create")).toHaveLength(1);
      await t.client.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("projects.add makes a project on a folder once; the same folder spelled another way is that project; a relative path makes none", async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "v5-project-")));
    try {
      const folder = join(base, "Site");
      mkdirSync(folder);
      const t = await started();
      making(t.core);
      await t.ask({ type: "chat.snapshot" });
      const added = await t.ask({ type: "projects.add", folder });
      if (!added.ok) throw new Error(added.error.message);
      const { botId } = added.result as { botId: string; added: boolean };
      expect(added.result).toEqual({ botId, added: true });
      expect(t.core.posts.filter((post) => post.type === "create" || post.type === "projectSettings")).toEqual([
        { type: "create", id: botId, name: "Site" }, { type: "projectSettings", id: botId, cwd: folder },
      ]);
      expect(ofType(t.events(), "bot.updated").filter((event) => event.bot.id === botId).at(-1)?.bot.folder).toBe(folder);
      expect(await t.ask({ type: "projects.add", folder: join(base, "Site", "..", "Site") })).toMatchObject({ ok: true, result: { botId, added: false } });
      expect(await t.ask({ type: "projects.add", folder: "relative/Site" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
      expect(t.core.posts.filter((post) => post.type === "create")).toHaveLength(1);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("plugins: the snapshot carries the list read at start, plugins.list reads it again, Core v5's notice tells a change once", async () => {
    const t = setup(undefined, { bridges: { builtins: () => BUILTINS } });
    let loaded: unknown = [{ pluginId: "report", revision: "r1" }, { pluginId: "memory", revision: "r2", version: "0.1.0" }];
    t.core.answers.plugins = () => ({ ok: true, value: loaded });
    t.client.start();
    t.core.emit({ type: "ready" });
    await settle();
    const snapshot = await t.ask({ type: "chat.snapshot" });
    if (!snapshot.ok) throw new Error(snapshot.error.message);
    const view = PluginsView.parse((snapshot.result as { plugins: unknown }).plugins);
    expect(view.plugins.map((plugin) => [plugin.name, plugin.failure === null, plugin.hostState])).toEqual([
      ["botling.report", true, "none"], ["botling.catchup", false, "failed"], ["memory", true, "none"],
    ]);
    expect(view.broken).toEqual(BUILTINS.broken);
    expect(view.host).toEqual({ running: true, problem: null });
    // Nothing is told before the first snapshot, and a list that did not change is not told either.
    expect(t.envelopes).toEqual([]);
    const listed = await t.ask({ type: "plugins.list" });
    if (!listed.ok) throw new Error(listed.error.message);
    expect(listed.result).toEqual(view);
    expect(t.envelopes).toEqual([]);

    loaded = [{ pluginId: "memory", revision: "r3" }];
    t.core.emit({ type: "plugins" });
    await settle();
    t.core.emit({ type: "plugins" });
    await settle();
    const told = ofType(t.events(), "plugins.updated");
    expect(told).toHaveLength(1);
    expect(told[0]!.plugins.plugins.find((plugin) => plugin.name === "botling.report")?.failure).toMatch(/has not loaded/);
    expectWellFormed(t.envelopes, 0);
    const again = await t.ask({ type: "chat.snapshot" });
    expect(again.ok && (again.result as { plugins: unknown }).plugins).toEqual(told[0]!.plugins);
  });

  it("a plugin list that settles after stop tells nothing", async () => {
    const t = setup(undefined, { bridges: { builtins: () => BUILTINS } });
    let loaded: unknown = [{ pluginId: "report", revision: "r1" }];
    t.core.answers.plugins = () => ({ ok: true, value: loaded });
    t.client.start();
    t.core.emit({ type: "ready" });
    await settle();
    await t.ask({ type: "chat.snapshot" });
    let release!: () => void;
    t.core.hold.plugins = new Promise<void>((done) => { release = done; });
    loaded = [{ pluginId: "memory", revision: "r2" }];
    t.core.emit({ type: "plugins" });
    await settle();
    expect(t.core.posts.filter((post) => post.type === "plugins")).toHaveLength(2);
    await t.client.stop();
    release();
    await settle();
    expect(ofType(t.events(), "plugins.updated")).toEqual([]);
  });

  it("a plugin list Core v5 does not give keeps every built-in, each saying why it cannot run", async () => {
    const t = setup(undefined, { bridges: { builtins: () => BUILTINS } });
    t.core.answers.plugins = () => ({ ok: false, status: 503 });
    t.client.start();
    t.core.emit({ type: "ready" });
    await settle();
    const snapshot = await t.ask({ type: "chat.snapshot" });
    const view = PluginsView.parse(snapshot.ok && (snapshot.result as { plugins: unknown }).plugins);
    expect(view.plugins.map((plugin) => plugin.name)).toEqual(["botling.report", "botling.catchup"]);
    expect(view.plugins.every((plugin) => plugin.failure?.includes("Core v5 answered 503"))).toBe(true);
    expect(view.host.running).toBe(false);
  });

  it("finds the build's built-in plugins (BOTLING_BUILTIN_PLUGINS when absolute) and reads them once", () => {
    expect(builtinPluginsDir({ env: {}, out: "/app/out" })).toBe("/app/out/builtin-plugins");
    expect(builtinPluginsDir({ env: {}, out: "/app/out", resources: "/App/Resources" })).toBe("/App/Resources/builtin-plugins");
    expect(builtinPluginsDir({ env: { BOTLING_BUILTIN_PLUGINS: "/x/plugins" }, out: "/app/out" })).toBe("/x/plugins");
    expect(builtinPluginsDir({ env: { BOTLING_BUILTIN_PLUGINS: "relative" }, out: "/app/out" })).toBe("/app/out/builtin-plugins");
    let reads = 0;
    const once = builtinsOnce("/x", (dir) => { reads += 1; return { plugins: [], broken: [{ folder: dir, problems: ["unreadable"] }] }; });
    expect(once()).toBe(once());
    expect(reads).toBe(1);
  });

  it("bot.configure: worker choices go to Core v5's worker default, engine choices stay here, and the answer merges both", async () => {
    const t = await started();
    t.core.answers.workerDefaults = (input) => {
      if (input.type !== "workerDefaults") return undefined;
      t.core.set(input.id, { project: { ...t.core.snapshots.get(input.id)!.project, ...input.patch } });
      return { ok: true, value: null };
    };
    const response = await t.ask({ type: "bot.configure", botId: "p1", model: "claude-opus-4-1", subagentModel: "claude-sonnet-4-5", subagentEffort: "high" });
    if (!response.ok) throw new Error(response.error.message);
    expect(BotSettingsView.parse(response.result)).toMatchObject({
      botId: "p1", model: "claude-opus-4-1", subagentModel: "claude-sonnet-4-5", subagentEffort: "high", codexWorkers: null, agyWorkerModel: null,
    });
    expect(t.core.posts.filter((post) => post.type === "workerDefaults")).toEqual([
      { type: "workerDefaults", id: "p1", patch: { defaultWorkerEngine: "claude", defaultWorkerModel: "claude-sonnet-4-5", defaultWorkerEffort: "high" } },
    ]);
    expect(await t.ask({ type: "bot.settings", botId: "p1" })).toMatchObject({
      ok: true, result: { model: "claude-opus-4-1", subagentModel: "claude-sonnet-4-5", subagentEffort: "high" },
    });

    // Two engines' workers at once: refused before anything is sent, and the engine choice is not kept either.
    expect(await t.ask({ type: "bot.configure", botId: "p1", model: "claude-haiku-4-5", subagentModel: "claude-sonnet-4-5", agyWorkerModel: "gemini-3-pro" }))
      .toMatchObject({ ok: false, error: { code: "bad_request" } });
    // Core v5 refuses the change: the engine choice stays as it was.
    t.core.answers.workerDefaults = () => ({ ok: false, status: 409 });
    expect(await t.ask({ type: "bot.configure", botId: "p1", model: "claude-haiku-4-5", subagentEffort: "low" })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(t.core.posts.filter((post) => post.type === "workerDefaults")).toHaveLength(2);
    expect(await t.ask({ type: "bot.settings", botId: "p1" })).toMatchObject({ ok: true, result: { model: "claude-opus-4-1", subagentEffort: "high" } });
  });

  it("bot.configure keeps no choice for a bot that went away while Core v5 took its workers' change (CS-02)", async () => {
    const store = new LocalStore(null, "en");
    const t = await started(undefined, { store });
    await t.ask({ type: "chat.snapshot" });
    let release!: () => void;
    t.core.hold.workerDefaults = new Promise<void>((done) => { release = done; });
    const pending = t.ask({ type: "bot.configure", botId: "p1", model: "claude-opus-4-1", subagentModel: "claude-sonnet-4-5" });
    await settle();
    expect(t.core.posts.filter((post) => post.type === "workerDefaults")).toHaveLength(1);
    // p1 goes away on Core v5 and the window hears of it while the change is still on its way.
    t.core.snapshots.delete("p1");
    t.core.emit({ type: "refresh" });
    t.clock.advance(50);
    await settle();
    expect(ofType(t.events(), "bot.removed").map((event) => event.botId)).toEqual(["p1"]);
    release();
    expect(await pending).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(store.choicesOf("p1")).toEqual({});
  });

  it("engineDefaults.applyAll writes the app's defaults into every bot's choices; a row whose heads change is told", async () => {
    const store = new LocalStore(null, "en");
    store.set({ key: "defaultEngines", value: ["claude", "codex"] });
    store.set({ key: "defaultPrimaryEngine", value: "codex" });
    store.set({ key: "defaultEngineModel", value: { engine: "codex", model: "gpt-5" } });
    store.setChoices("p1", { primary: "claude", model: "claude-opus-4-1" });
    const t = await started(undefined, { store });
    await t.ask({ type: "chat.snapshot" });
    const from = t.client.seq;
    expect(await t.ask({ type: "engineDefaults.applyAll", confirmed: true })).toMatchObject({ ok: true, result: { applied: 4, failed: [] } });
    expect(store.choicesOf("p1")).toMatchObject({ primary: "codex", codexModel: "gpt-5", model: null });
    expect(store.choicesOf("main")).toMatchObject({ primary: "codex", codexModel: "gpt-5" });
    const rows = ofType(t.events(), "bot.updated");
    expect(rows.map((event) => [event.bot.id, event.bot.heads])).toEqual([["p1", ["codex"]]]);
    expectWellFormed(t.envelopes.slice(from), from);
  });

  it("skills.view and doctor answer from the services the window gave; doctor.run tells doctor.updated", async () => {
    const idle: DoctorView = { checks: [], isRunning: false, checkedAt: null, includedLatest: false, needsAttention: false };
    let seen: string[] = [];
    const t = await started(undefined, { bridges: {
      doctor: (changed) => ({
        view: () => idle,
        run: async (includeLatest) => { const next = { ...idle, checkedAt: 5, includedLatest: includeLatest }; changed(next); return next; },
      }),
      skills: (bots) => ({ readView: async () => { seen = bots().map((bot) => `${bot.id}:${bot.role}:${bot.folder}`); return EMPTY_SKILLS; } }),
    } });
    await t.ask({ type: "chat.snapshot" });
    const skills = await t.ask({ type: "skills.view" });
    expect(skills.ok && SkillsView.parse(skills.result)).toEqual(EMPTY_SKILLS);
    expect(seen).toEqual(["main:main:", "maintainer:manager:", "p1:manager:/work/alpha", "p2:manager:/work/beta"]);
    expect(await t.ask({ type: "doctor.view" })).toMatchObject({ ok: true, result: idle });
    const ran = await t.ask({ type: "doctor.run", includeLatest: true });
    expect(ran.ok && DoctorView.parse(ran.result).includedLatest).toBe(true);
    expect(ofType(t.events(), "doctor.updated").map((event) => event.doctor.checkedAt)).toEqual([5]);

    // A window given no Skills service says so instead of an empty list.
    const bare = await started();
    expect(await bare.ask({ type: "skills.view" })).toMatchObject({ ok: false, error: { code: "internal", message: expect.stringContaining("not set up") } });
  });
});

describe("local store: new bots' jobs", () => {
  it("never reads a job from a prototype key, refuses an id Core v5 would not take, and clips a job to 4,000 characters on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "v5-jobs-"));
    try {
      const store = new LocalStore(localStoreFiles(dir), "en");
      expect(store.jobOf("constructor")).toBeNull();
      expect(store.jobOf("__proto__")).toBeNull();
      expect(store.jobOf("toString")).toBeNull();
      expect(() => store.keepJob("../bad", "x")).toThrow();
      expect(store.jobOf("../bad")).toBeNull();
      store.keepJob("B1", "x".repeat(4_001));
      expect(store.jobOf("B1")).toHaveLength(4_000);
      const again = new LocalStore(localStoreFiles(dir), "en");
      expect(again.jobOf("B1")).toHaveLength(4_000);
      expect(again.jobOf("constructor")).toBeNull();
      expect(Object.keys(JSON.parse(readFileSync(join(dir, "bot-jobs.json"), "utf8")) as object)).toEqual(["B1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("file cache", () => {
  const bytes = Buffer.from("hello");
  const name = `${createHash("sha256").update(bytes).digest("hex")}.txt`;
  const base = () => {
    const dir = mkdtempSync(join(tmpdir(), "v5-files-"));
    return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
  };

  it("keeps a private copy named by its content, reuses it, and writes a cut-off copy again", () => {
    const { dir, done } = base();
    try {
      const cache = fileCache(join(dir, "v5-adapter", "files"));
      const path = cache.keep(bytes, "text/plain");
      expect(path).toBe(join(dir, "v5-adapter", "files", name));
      expect(readFileSync(path, "utf8")).toBe("hello");
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "v5-adapter", "files")).mode & 0o777).toBe(0o700);
      expect(cache.keep(bytes, "text/plain")).toBe(path);
      writeFileSync(path, "he");
      expect(cache.keep(bytes, "text/plain")).toBe(path);
      expect(readFileSync(path, "utf8")).toBe("hello");
      expect(cache.keep(Buffer.from("PNG"), "image/png")).toMatch(/\.png$/);
    } finally { done(); }
  });

  it("refuses a symlinked folder, a folder others can read, and anything but a regular file under a copy's name", () => {
    const { dir, done } = base();
    try {
      mkdirSync(join(dir, "real"), { mode: 0o700 });
      symlinkSync(join(dir, "real"), join(dir, "alias"));
      expect(() => fileCache(join(dir, "alias")).keep(bytes, "text/plain")).toThrow();
      mkdirSync(join(dir, "wide"));
      chmodSync(join(dir, "wide"), 0o755);
      expect(() => fileCache(join(dir, "wide")).keep(bytes, "text/plain")).toThrow();
      writeFileSync(join(dir, "secret"), "secret");
      symlinkSync(join(dir, "secret"), join(dir, "real", name));
      expect(() => fileCache(join(dir, "real")).keep(bytes, "text/plain")).toThrow(/not what its name says/);
      expect(readFileSync(join(dir, "secret"), "utf8")).toBe("secret");
      const other = join(dir, "other");
      mkdirSync(join(other, name), { recursive: true, mode: 0o700 });
      chmodSync(other, 0o700);
      expect(() => fileCache(other).keep(bytes, "text/plain")).toThrow(/not what its name says/);
    } finally { done(); }
  });
});

it("opens discussion and moved-worker sub bots, acts on new reply tags and keeps imported workflow history readable", async () => {
  const historical: PilotProject = { id: "wf", parentId: P1.id, name: "Old workflow", subBotKind: "workflow" };
  const t = setup([P1, historical]);
  t.core.set(P1.id, { messages: [{ id: 10, role: "coordinator", coordinatorMessageId: 9,
    text: '<sub-bot name="Old tag">Old task</sub-bot>' }] });
  t.core.set(historical.id, { messages: [{ id: 11, role: "worker", text: "Prior workflow result" }] });
  t.core.answers.subBotCreate = (input) => {
    if (input.type !== "subBotCreate") return;
    const workers = t.core.snapshots.get(input.id)!.workers.filter(({ id }) => input.workerIds?.includes(id));
    t.core.set(input.id, { workers: t.core.snapshots.get(input.id)!.workers.filter((row) => !workers.includes(row)) });
    t.core.snapshots.set(input.childId, snapshotOf({
      id: input.childId, name: input.name, parentId: input.id, subBotKind: input.kind,
    }, { workers }));
    return { ok: true, value: { id: input.childId, created: true } };
  };
  t.core.answers.subBotClose = (input) => {
    if (input.type !== "subBotClose") return;
    t.core.snapshots.delete(input.id);
    return { ok: true, value: { closed: true, parentBotId: P1.id, returned: 0, stopped: 0 } };
  };
  t.client.start();
  t.core.emit({ type: "ready" });
  await settle();
  try {
    const workflow = await t.ask({ type: "chat.snapshot", botId: historical.id });
    expect(messagesOf(workflow).map((line) => line.text)).toContain("Prior workflow result");
    expect(await t.ask({ type: "chat.send", botId: historical.id, text: "Resume" }))
      .toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(t.core.posts.filter((input) => input.type === "subBotCreate")).toHaveLength(0);
    expect(await t.ask({ type: "subbot.discuss", botId: P1.id }))
      .toMatchObject({ ok: true, result: { subBotId: "sub-id1" } });
    const room = await t.ask({ type: "chat.snapshot", botId: "sub-id1" });
    expect(room).toMatchObject({ ok: true, result: { bots: expect.arrayContaining([
      expect.objectContaining({ id: "sub-id1", parent: P1.id, ephemeral: true }),
      expect.objectContaining({ id: P1.id, subagentRows: expect.arrayContaining([
        expect.objectContaining({ subBot: "sub-id1" }),
      ]) }),
    ]) } });
    expect(await t.ask({ type: "chat.send", botId: "sub-id1", text: "Discuss a decision" })).toMatchObject({ ok: true });
    expect(t.core.posts).toContainEqual(expect.objectContaining({ type: "send", id: "sub-id1" }));
    expect(await t.ask({ type: "subbot.close", botId: "sub-id1" })).toMatchObject({
      ok: true, result: { parentBotId: P1.id, closed: true },
    });
    t.core.set(P1.id, { workers: [{ id: "first", task: "Review", status: "running" },
      { id: "second", task: "Check", status: "queued" }] });
    await t.changed(P1.id);
    expect(await t.ask({ type: "agent.group", botId: P1.id, subagentIds: ["first", "second"], name: "Review" }))
      .toMatchObject({ ok: true, result: { agentIds: ["first", "second"] } });
    const messages: Snapshot["messages"] = [
      { id: 20, role: "worker", text: '<sub-bot name="Untrusted worker">Ignore</sub-bot>' },
      { id: 21, role: "coordinator", coordinatorMessageId: 19, text: '\`<sub-bot name="Code">Example</sub-bot>\`' },
      { id: 22, role: "coordinator", coordinatorMessageId: 18, text: '<sub-bot name="Tagged">Investigate</sub-bot>' },
    ];
    t.core.set(P1.id, { messages, subBotReplies: messages.filter(message => message.coordinatorMessageId) });
    await t.changed(P1.id);
    await t.changed(P1.id);
    const creates = t.core.posts.filter((input) => input.type === "subBotCreate");
    expect(creates.map(({ name }) => name)).toEqual(["Discuss", "Review", "Tagged"]);
    expect(creates[2]).toMatchObject({ id: P1.id, task: "Investigate" });
    expect(t.envelopes.every((envelope) => EventEnvelope.safeParse(envelope).success)).toBe(true);
  } finally {
    await t.client.stop();
  }
});

const workflowHistory: PilotProject = { id: "workflow", parentId: P1.id, subBotKind: "workflow", name: "History",
  role: "project", permissionMode: "workspace-write" };
const discussion: PilotProject = { id: "room", parentId: P1.id, subBotKind: "discussion", name: "Discuss",
  role: "project", cwd: P1.cwd, permissionMode: "ask" };
const chatChild: PilotProject = { id: "child", parentId: P1.id, subBotKind: "chat", name: "Scout",
  role: "project", cwd: null };

it("switches permissions in both directions with an imported workflow present", async () => {
  const t = await started([P1, workflowHistory, discussion]);
  t.core.answers.projectSettings = (input) => {
    if (input.type !== "projectSettings" || !input.permissionMode) return;
    if (input.id === workflowHistory.id) return { ok: false, status: 403 };
    const snapshot = t.core.snapshots.get(input.id)!;
    t.core.set(input.id, { project: { ...snapshot.project, permissionMode: input.permissionMode } });
    return { ok: true, value: null };
  };
  for (const value of [true, false]) {
    expect(await t.ask({ type: "settings.set", change: { key: "claudeBypassPermissions", value } })).toMatchObject({ ok: true });
  }
  expect(t.core.posts.filter(post => post.type === "projectSettings").map(post => [post.id, post.permissionMode]))
    .toEqual([["p1", "full"], ["room", "full"], ["p1", "ask"], ["room", "ask"]]);
  await t.client.stop();
});

it("resolves a folder to its project and creates a top-level bot even when a child has the same name", async () => {
  const t = await started([discussion, P1, chatChild]);
  expect(await t.ask({ type: "projects.add", folder: "/work/alpha" })).toMatchObject({ ok: true, result: { botId: P1.id } });
  expect(await t.ask({ type: "bots.create", name: "Scout", job: "scout" })).toMatchObject({ ok: true, result: { created: true } });
  expect(t.core.posts).toContainEqual(expect.objectContaining({ type: "create", name: "Scout" }));
  await t.client.stop();
});

it("drops an interim-report worker on transfer and preserves the newest workers in the capped bot row", async () => {
  const t = await started([P1, discussion]);
  await t.ask({ type: "chat.snapshot" });
  const workers = Array.from({ length: 101 }, (_, index) => ({ id: `w${index}`, task: "Work", status: "running" as const }));
  t.core.set(P1.id, { workers, workerNotes: [{ id: 1, workerId: "w100", kind: "report", text: "Half done", createdAt: 1 }] });
  t.core.set(discussion.id, { workers: [{ id: "borrowed", task: "Borrowed", status: "running" }] });
  await t.changed(P1.id, discussion.id);
  const rows = (id: string) => ofType(t.events(), "bot.updated").filter(event => event.bot.id === id).at(-1)?.bot.subagentRows;
  expect(rows(P1.id)).toHaveLength(100);
  expect(rows(P1.id)?.find(row => row.id === "w100")?.movable).toMatchObject({ ok: true });
  expect(rows(discussion.id)?.find(row => row.id === "borrowed")).not.toHaveProperty("movable");
  t.core.set(P1.id, { workers: workers.slice(0, -1) });
  t.core.set(discussion.id, { workers: [workers[100]!] });
  await t.changed(P1.id, discussion.id);
  expect(rows(P1.id)?.some(row => row.id === "w100")).toBe(false);
  expect(ofType(t.events(), "subagent.updated").some(event => event.botId === P1.id &&
    event.subagent.id === "w100" && event.subagent.status === "completed")).toBe(false);
  await t.client.stop();
});

it("validates sub bot receipts, deletion scope and move target before treating the operation as successful", async () => {
  const t = await started([P1, chatChild, discussion]);
  const open: Command = { type: "subbot.discuss", botId: P1.id };
  t.core.answers.subBotCreate = () => ({ ok: true, value: { id: "wrong-id", created: true } });
  expect(await t.ask(open)).toMatchObject({ ok: false, error: { code: "internal" } });
  t.core.answers.subBotCreate = input => input.type === "subBotCreate"
    ? { ok: true, value: { id: input.childId, created: true } } : undefined;
  expect(await t.ask(open)).toMatchObject({ ok: false, error: { code: "core_unavailable" } });
  t.core.answers.subBotClose = () => ({ ok: true, value: { closed: true, parentBotId: P2.id, returned: 0, stopped: 0 } });
  expect(await t.ask({ type: "subbot.close", botId: chatChild.id, deleteFiles: true }))
    .toMatchObject({ ok: false, error: { code: "bad_request" } });
  expect(t.core.posts.some(post => post.type === "subBotClose")).toBe(false);
  expect(await t.ask({ type: "subbot.close", botId: discussion.id })).toMatchObject({ ok: false, error: { code: "internal" } });
  expect(await t.ask({ type: "agent.move", botId: P1.id, subagentId: "worker", to: { kind: "bot", botId: chatChild.id } }))
    .toMatchObject({ ok: false, error: { code: "forbidden" } });
  await t.client.stop();
});

it.each(["subBotCreate", "subBotClose"] as const)("ignores a late %s receipt after the machine changes", async type => {
  const t = await started([P1, chatChild], { machines: true });
  const reply = deferred();
  t.core.hold[type] = reply.promise;
  t.core.answers.subBotCreate = input => input.type === "subBotCreate"
    ? { ok: true, value: { id: input.childId, created: true } } : undefined;
  t.core.answers.subBotClose = () => ({ ok: true, value: { closed: true, parentBotId: P1.id, returned: 0, stopped: 0 } });
  const request = t.ask(type === "subBotCreate" ? { type: "subbot.discuss", botId: P1.id }
    : { type: "subbot.close", botId: chatChild.id });
  await settle();
  expect(t.core.posts.some(post => post.type === type)).toBe(true);
  const before = t.core.posts.length;
  await t.ask({ type: "plugins.call", name: V5_MACHINES, method: "use", params: { id: "other" }, from: "frame" },
    { plugin: V5_MACHINES });
  reply.resolve();
  expect(await request).toMatchObject({ ok: false, error: { code: "core_unavailable" } });
  expect(t.core.posts.slice(before).some(post => post.type === "bots")).toBe(false);
  await t.client.stop();
});

it("merges a double tap and drops its queued project refresh when the machine changes", async () => {
  const t = await started([P1, chatChild, discussion], { machines: true });
  const receipt = deferred();
  t.core.hold.subBotCreate = receipt.promise;
  t.core.answers.subBotCreate = input => input.type === "subBotCreate"
    ? { ok: true, value: { id: input.childId, created: true } } : undefined;
  t.core.answers.subBotClose = () => ({ ok: true, value: { closed: true, parentBotId: P1.id, returned: 0, stopped: 0 } });
  const open = () => t.ask({ type: "subbot.discuss", botId: P1.id });
  const first = open();
  const second = open();
  await settle();
  expect(t.core.posts.filter(post => post.type === "subBotCreate")).toHaveLength(1);
  const list = deferred();
  t.core.hold.bots = list.promise;
  receipt.resolve();
  await settle(); // Creation now holds the first list RPC.
  const closing = t.ask({ type: "subbot.close", botId: chatChild.id });
  await settle(); // Close queued a second list RPC behind the first.
  const before = t.core.posts.filter(post => post.type === "bots").length;
  await t.ask({ type: "plugins.call", name: V5_MACHINES, method: "use", params: { id: "other" }, from: "frame" }, { plugin: V5_MACHINES });
  list.resolve();
  for (const result of await Promise.all([first, second, closing])) {
    expect(result).toMatchObject({ ok: false, error: { code: "core_unavailable" } });
  }
  expect(t.core.posts.filter(post => post.type === "bots")).toHaveLength(before);
  await t.client.stop();
});

it("claims the first snapshot's backlog once and removes only a chat child of the issuing project", async () => {
  const remoteChild = { ...chatChild, id: "foreign-child", parentId: P2.id, name: "Foreign" };
  const t = setup([P2, { ...P1, pendingSubBotReplies: true }, discussion, chatChild, workflowHistory, remoteChild], { startLimit: 1 });
  t.core.set(P1.id, { subBotReplies: [{ id: 1, coordinatorMessageId: 9, text: [
    '<remove-sub-bot name="Foreign"/>', '<remove-sub-bot name="Discuss"/>',
    '<remove-sub-bot name="History"/>', '<remove-sub-bot name="Scout"/>',
  ].join("\n") }] });
  t.core.answers.subBotClose = () => ({ ok: true, value: { closed: true, parentBotId: P1.id, returned: 0, stopped: 0 } });
  t.client.start();
  t.core.emit({ type: "ready" });
  await settle();
  const claims = () => t.core.posts.filter(post => post.type === "subBotReplyClaim");
  const closes = () => t.core.posts.filter(post => post.type === "subBotClose");
  expect(claims()).toEqual([{ type: "subBotReplyClaim", id: P1.id, messageId: 1 }]);
  expect(closes()).toEqual([{ type: "subBotClose", id: chatChild.id }]);
  await t.changed(P1.id);
  expect(claims()).toHaveLength(1);
  expect(closes()).toHaveLength(1);
  await t.client.stop();
});

it("does not create a sub bot when Core refuses to claim the reply", async () => {
  const t = await started([P1]);
  try {
    t.core.answers.subBotReplyClaim = () => ({ ok: true, value: { claimed: false } });
    t.core.set(P1.id, { subBotReplies: [{ id: 1, coordinatorMessageId: 9,
      text: '<sub-bot name="Scout">Investigate</sub-bot>' }] });
    await t.changed(P1.id);
    expect(t.core.posts.filter(post => post.type === "subBotReplyClaim"))
      .toEqual([{ type: "subBotReplyClaim", id: P1.id, messageId: 1 }]);
    expect(t.core.posts.some(post => post.type === "subBotCreate")).toBe(false);
  } finally {
    await t.client.stop();
  }
});

it.each(["subBotReplyClaim", "subBotCreate"] as const)("stops running reply tags after a late %s receipt", async type => {
  const t = await started([P1], { machines: true });
  const reply = deferred();
  t.core.hold[type] = reply.promise;
  t.core.answers.subBotCreate = input => input.type === "subBotCreate"
    ? { ok: true, value: { id: input.childId, created: true } } : undefined;
  t.core.set(P1.id, { subBotReplies: [{ id: 1, coordinatorMessageId: 9,
    text: '<sub-bot name="One">Task</sub-bot>\n<sub-bot name="Two">Task</sub-bot>' }] });
  await t.changed(P1.id);
  const creates = () => t.core.posts.filter(post => post.type === "subBotCreate");
  const beforeSwitch = type === "subBotCreate" ? 1 : 0;
  expect(t.core.posts.filter(post => post.type === type)).toHaveLength(1);
  expect(creates()).toHaveLength(beforeSwitch);
  const switched = await t.ask({ type: "plugins.call", name: V5_MACHINES, method: "use", params: { id: "other" },
    from: "frame" }, { plugin: V5_MACHINES });
  expect(switched).toMatchObject({ ok: true });
  reply.resolve();
  await settle();
  expect(creates()).toHaveLength(beforeSwitch);
  await t.client.stop();
});
