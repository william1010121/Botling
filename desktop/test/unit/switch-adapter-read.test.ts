import { describe, expect, it, vi } from "vitest";
import type { BotView, ChatMeta, ChatSnapshot, Command, Event, EventEnvelope, ResultOf } from "../../src/contract";
import { connReduce, initialConn } from "../../src/fe-link/connection-state";
import type { FeLinkEvent } from "../../src/fe-link";
import { RendererAdapter, type LinkPort } from "../../src/main-v3/renderer-adapter";
import type { StreamId } from "../../src/protocol";
import { FakeClock } from "./fe-link-harness";

const A = "bot:a";
const B = "bot:b";
const SRV = "srv:srv1";
const bot: BotView = {
  id: "a", name: "A", role: "main", avatar: "circle", folder: "/p", phase: "awake", working: false, approvals: 0,
  unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [],
};
const idle: ChatMeta = { running: null, live: [], runs: [], heads: null };
const run = { turnId: "t1", messageId: "line" };
const running = { ...idle, running: run, runs: [{ ...run, live: [] }], pluginData: { example: 1 } };
const page = (botId: string, text = "fallback", meta = idle): ChatSnapshot => ({
  ...meta, botId, messages: [{ id: "line", text, role: "bot", time: "2026-01-01T00:00:00Z" }],
});
const workspace = (chat: ChatSnapshot, chatReads: true | undefined = true): ResultOf<"chat.snapshot"> => ({
  epoch: "server", seq: 0, imported: null, components: {}, bots: [bot, { ...bot, id: "b", name: "B" }], chat,
  plugins: { plugins: [], broken: [], host: { running: false, problem: null }, secretsProblem: null },
  ...(chatReads ? { chatReads } : {}),
});

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>(done => { resolve = done; });
  return { promise, resolve };
}

/** Drives transport events at exact points between an adapter request and its response. */
function rig(chatReads = true, followLimit = 8) {
  const clock = new FakeClock();
  let status = connReduce(initialConn(0), { type: "welcome", catching: false }, 0);
  let emit!: (event: FeLinkEvent) => void;
  let handle = (cmd: Command): unknown => {
    const id = "botId" in cmd ? cmd.botId ?? "a" : "a";
    if (cmd.type === "chat.snapshot") {
      const answer = workspace(page(id));
      if (!chatReads) delete answer.chatReads;
      return answer;
    }
    if (cmd.type === "chat.open") return page(id);
    if (cmd.type === "chat.meta") return idle;
    if (cmd.type === "chat.history") return { messages: [], hasMore: false, older: 0, found: false };
    throw new Error(`Unexpected request: ${cmd.type}`);
  };
  const request = vi.fn(async (cmd: Command) => handle(cmd));
  const history = vi.fn<LinkPort["history"]>().mockRejectedValue(new Error("unexpected stream history"));
  const port: LinkPort = {
    get status() { return status; }, server: "srv1",
    on: (listener) => { emit = listener; return () => {}; }, subscribe: vi.fn(), unsubscribe: vi.fn(),
    dropCache: async () => {}, submit: vi.fn(), dismiss: async () => {}, dismissRestored: () => {},
    pending: () => [], cursor: () => null, request, history,
  };
  const events: EventEnvelope[] = [];
  let seq = 0;
  let epoch = 0;
  const adapter = new RendererAdapter({ link: port, clock, followLimit, emit: e => events.push(e), newEpoch: () => `e${++epoch}` });
  adapter.start();
  const snap = (stream: typeof A | typeof B, text = "stream") =>
    emit({ type: "snap", snap: { t: "snap", stream, logId: "a1234567", seq: 0, hash: "0".repeat(64),
      view: { bot: null, messages: page(stream.slice(4), text).messages, history: { hasMore: false, older: 0 }, cards: [] } } });
  return {
    adapter, request, history, events, snap,
    get types() { return request.mock.calls.map(([cmd]) => cmd.type); },
    get metas() { return events.flatMap(({ event }) => event.type === "chat.meta" ? [event] : []); },
    intercept(reply: (cmd: Command, answer: () => unknown) => unknown) {
      const previous = handle;
      handle = cmd => reply(cmd, () => previous(cmd));
    },
    drop(stream: StreamId) { emit({ type: "dropped", stream, why: "test reset" }); },
    reconnect() {
      status = connReduce(status, { type: "lost" }, 1); emit({ type: "state", status });
      status = connReduce(status, { type: "welcome", catching: false }, 2); emit({ type: "state", status });
    },
    entry(stream: StreamId, event: Event) {
      const { type, ...body } = event;
      emit({ type: "entries", stream, entries: [{ stream, logId: "a1234567", seq: ++seq, hash: "0".repeat(64), hlc: { ms: seq, c: 0 }, kind: type, body }] });
    },
  };
}

async function open(r: ReturnType<typeof rig>, botId = "a") {
  await r.adapter.snapshot(botId);
  r.snap(botId === "a" ? A : B);
  // Only settle the in-process promises dispatched by the fake transport (no wall-clock delay).
  await settleReads();
  r.request.mockClear();
}
const settleReads = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
const pick = (r: ReturnType<typeof rig>, botId = "a") => r.adapter.snapshot(botId, undefined, "click");

describe("switch read routing", () => {
  it("keeps old servers on full reads, including the first hydration and a return to a followed bot", async () => {
    const r = rig(false);
    await r.adapter.snapshot("a");
    const epoch = r.adapter.currentEpoch;
    r.snap(A);
    expect(r.adapter.currentEpoch).not.toBe(epoch);
    await pick(r, "a");
    await pick(r, "b");
    r.snap(B);
    expect(r.types).toEqual(["chat.snapshot", "chat.snapshot", "chat.snapshot"]);
  });

  it("uses a mirror only after its initial snap and only for a known bot", async () => {
    const r = rig();
    await r.adapter.snapshot("a");
    r.request.mockClear();
    await pick(r, "a");
    expect(r.types).toEqual(["chat.open"]);
    r.snap(A);
    await settleReads();
    r.request.mockClear();
    await pick(r, "absent");
    expect(r.types).toEqual(["chat.snapshot"]);
  });

  it("takes a full snapshot after reconnect before it can answer a switch with its mirror", async () => {
    const r = rig();
    await open(r);
    r.reconnect();
    await pick(r);
    expect(r.types).toEqual(["chat.snapshot"]);
    r.request.mockClear();
    await pick(r);
    expect(r.types).toEqual(["chat.meta"]);
  });

  it("rebuilds a workspace when the srv stream or component list is incomplete", async () => {
    const r = rig();
    await open(r);
    r.entry(SRV, { type: "components.updated", components: {}, partial: true });
    await pick(r);
    expect(r.types).toEqual(["chat.snapshot"]);
    r.request.mockClear();
    r.drop(SRV);
    await pick(r);
    expect(r.types).toEqual(["chat.snapshot"]);
  });

  it("does not treat a full snapshot raced by a component update as reusable", async () => {
    const r = rig();
    await open(r);
    const slow = deferred();
    let hold = true;
    r.intercept((cmd, answer) => cmd.type === "chat.snapshot" && hold ? slow.promise : answer());
    const read = r.adapter.snapshot("a");
    r.entry(SRV, { type: "components.updated", components: {} });
    hold = false;
    slow.resolve(workspace(page("a")));
    await read;
    r.request.mockClear();
    await pick(r);
    expect(r.types).toEqual(["chat.snapshot"]);
  });

  it.each(["failed", "wrong bot", "invalidated"])("falls back to a workspace read when chat.open is %s", async (mode) => {
    const r = rig();
    await open(r);
    const slow = deferred();
    r.intercept((cmd, answer) => {
      if (cmd.type !== "chat.open") return answer();
      if (mode === "failed") throw new Error("unavailable");
      if (mode === "wrong bot") return page("a");
      return slow.promise;
    });
    const switched = pick(r, "b");
    if (mode === "invalidated") {
      r.drop(SRV);
      slow.resolve(page("b", "expired"));
    }
    expect((await switched).chat).toEqual(page("b"));
    expect(r.types).toEqual(["chat.open", "chat.snapshot"]);
  });

  it("removes a bot announced on srv even while its chat is unfollowed", async () => {
    const r = rig();
    await open(r);
    r.entry(SRV, { type: "bot.removed", botId: "b" });
    expect(r.events.at(-1)?.event).toEqual({ type: "bot.removed", botId: "b" });
    expect((await pick(r)).bots.map(b => b.id)).toEqual(["a"]);
    expect(r.types).toEqual(["chat.meta"]);
  });

  it("drops a ghost row when the fallback also reports not_found", async () => {
    const r = rig();
    await open(r);
    r.intercept((cmd, answer) => ("botId" in cmd && cmd.botId === "b")
      ? Promise.reject(Object.assign(new Error("gone"), { wire: { code: "not_found", message: "gone" } })) : answer());
    expect(await r.adapter.request({ type: "chat.snapshot", botId: "b", switchTrace: "click" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(r.events.at(-1)?.event).toEqual({ type: "bot.removed", botId: "b" });
    expect((await pick(r)).bots.map(b => b.id)).toEqual(["a"]);
  });
});

describe("switch chat reconciliation", () => {
  it.each(["first attach", "cold switch"])("reads the runtime again at the snap after %s", async (path) => {
    const r = rig();
    const botId = path === "first attach" ? "a" : "b";
    if (botId === "b") await open(r);
    r.intercept((cmd, answer) => {
      if (cmd.type === "chat.open") return page("b", "fallback", running);
      if (cmd.type === "chat.snapshot" && botId === "a") return workspace(page("a", "fallback", running));
      if (cmd.type === "chat.meta") return { ...idle, pendingFiles: [], pluginData: {}, futureField: true };
      return answer();
    });
    const initial = botId === "a" ? await r.adapter.snapshot("a") : await pick(r, "b");
    expect(initial.chat?.running).toEqual(run);
    // The completion was before the stream cursor, so only the daemon's meta read can supply it.
    const epoch = r.adapter.currentEpoch;
    r.snap(botId === "a" ? A : B);
    await settleReads();
    expect(r.adapter.currentEpoch).toBe(epoch);
    expect(r.metas.at(-1)?.meta).toMatchObject({ running: null, runs: [], pluginData: {} });
  });

  it("takes a running turn's draft cards when the chat is opened again, and drops them once its turn is over", async () => {
    const r = rig();
    await open(r);
    const drafts = [{ id: "a".repeat(64), title: "Counts", height: 200, slot: "p1" }];
    let meta: unknown = { ...running, runs: [{ ...run, live: [], drafts }] };
    r.intercept((cmd, answer) => cmd.type === "chat.meta" ? meta : answer());
    await pick(r);
    await settleReads();
    expect(r.metas.at(-1)?.meta.runs).toEqual([{ ...run, live: [], drafts }]);
    meta = idle;
    await pick(r);
    await settleReads();
    expect(r.metas.at(-1)?.meta.runs).toEqual([]);
  });

  it("keeps the streamed turn, files and head changes when an earlier meta reply arrives", async () => {
    const r = rig();
    await open(r);
    const slow = deferred();
    r.intercept((cmd, answer) => cmd.type === "chat.meta" ? slow.promise : answer());
    await pick(r);
    expect(r.types).toEqual(["chat.meta"]);
    const response = r.request.mock.results[0]!.value;
    const files = [{ id: "f1", name: "latest.txt", kind: "file" as const }];
    const heads = { engines: ["claude", "codex"] as ("claude" | "codex")[], answerWith: "both" as const, handoffsOn: false, rounds: null, handoffs: [] };
    r.entry(A, { type: "turn.started", botId: "a", ...run });
    r.entry(A, { type: "files.updated", botId: "a", files });
    r.entry(A, { type: "heads.updated", botId: "a", heads });
    slow.resolve({ ...idle, pluginData: { "from-meta": 1 } });
    await response;
    expect(r.metas.at(-1)?.meta).toMatchObject({ running: run, runs: [run], pendingFiles: files, heads, pluginData: { "from-meta": 1 } });
  });

  it.each(["reconnect", "eviction", "reset"])("ignores an in-flight meta reply after %s", async (transition) => {
    const r = rig(true, 1);
    await open(r);
    const slow = deferred();
    r.intercept((cmd, answer) => cmd.type === "chat.meta" && cmd.botId === "a" ? slow.promise : answer());
    await pick(r);
    expect(r.types).toEqual(["chat.meta"]);
    const response = r.request.mock.results[0]!.value;
    if (transition === "reconnect") r.reconnect();
    if (transition === "eviction") await pick(r, "b");
    if (transition === "reset") r.drop(A);
    const before = r.metas.length;
    slow.resolve(running);
    await response;
    expect(r.metas).toHaveLength(before);
  });

  it("uses the daemon's page and history while a followed stream resets", async () => {
    const r = rig();
    await open(r);
    r.drop(A);
    const snapshot = await pick(r);
    expect(snapshot.chat).toEqual(page("a"));
    expect(r.types).toEqual(["chat.snapshot"]);
    await expect(r.adapter.request({ type: "chat.history", botId: "a", before: "line" })).resolves.toMatchObject({ ok: true });
    expect(r.types).toEqual(["chat.snapshot", "chat.history"]);
    expect(r.history).not.toHaveBeenCalled();
  });

  it.each([false, true])("clears pre-reset metadata and invalidates the epoch (ready=%s)", async (ready) => {
    const r = rig();
    let unavailable = false;
    r.intercept((cmd, answer) => {
      if (cmd.type !== "chat.snapshot") return answer();
      if (unavailable) throw new Error("read unavailable");
      return workspace(page("a", "pre-restore", running));
    });
    if (ready) await open(r);
    else await r.adapter.snapshot("a");
    // There can be a reset before the first pending snap, even though a fallback has already been served.
    r.drop(A);
    const epoch = r.adapter.currentEpoch;
    r.snap(A, "after restore");
    expect(r.adapter.currentEpoch).not.toBe(epoch);
    unavailable = true;
    r.request.mockClear();
    expect((await pick(r)).chat).toMatchObject({ running: null, runs: [], messages: [{ text: "after restore" }] });
    expect((await r.adapter.snapshot("a")).chat?.pluginData).toBeUndefined();
    expect(r.types).toEqual(["chat.snapshot", "chat.snapshot"]);
  });
});
