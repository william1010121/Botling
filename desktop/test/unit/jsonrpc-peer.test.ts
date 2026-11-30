// The shared JSON-RPC peer: reply matching by id, duplicate/unknown replies dropped, timeout, close, garbage (CS-01/11/12).
import { describe, expect, it, vi } from "vitest";
import { JsonRpcError, JsonRpcPeer, JsonRpcTimeoutError, type JsonRpcPeerOptions } from "../../src/core/agent/jsonrpc-peer";

function setup(options: Partial<JsonRpcPeerOptions> = {}) {
  const written: Record<string, unknown>[] = [];
  let feed: (chunk: Buffer | string) => void = () => {};
  const peer = new JsonRpcPeer({ write: line => written.push(JSON.parse(line)), onData: handler => { feed = handler; } }, { maxLineBytes: 1024, ...options });
  const reply = (message: object) => feed(JSON.stringify(message) + "\n");
  return { peer, written, reply, feed: (chunk: Buffer | string) => feed(chunk) };
}

describe("JsonRpcPeer", () => {
  it("matches replies by id, out of order, and writes jsonrpc 2.0 frames", async () => {
    const { peer, written, reply } = setup();
    const a = peer.request("one", { x: 1 });
    const b = peer.request("two");
    expect(written).toEqual([{ jsonrpc: "2.0", id: 1, method: "one", params: { x: 1 } }, { jsonrpc: "2.0", id: 2, method: "two" }]);
    reply({ id: 2, result: "B" });
    reply({ id: 1, result: "A" });
    expect(await a).toBe("A");
    expect(await b).toBe("B");
    expect(peer.pendingCount).toBe(0);
  });

  it("rejects with JsonRpcError carrying the code, and never matches a string id or a prototype key", async () => {
    const onUnmatched = vi.fn();
    const { peer, reply } = setup({ onUnmatched });
    const p = peer.request("m");
    reply({ id: "1", result: "string id is not ours" });
    reply({ id: "constructor", result: 1 });
    reply({ id: "__proto__", result: 1 });
    expect(onUnmatched).toHaveBeenCalledTimes(3);
    expect(peer.pendingCount).toBe(1);
    reply({ id: 1, error: { code: -32601, message: "nope" } });
    await expect(p).rejects.toMatchObject({ name: "JsonRpcError", code: -32601, message: "nope" });
    await expect(p).rejects.toBeInstanceOf(JsonRpcError);
  });

  it("drops a duplicate reply: the caller settles once and the second reply is reported unmatched", async () => {
    const onUnmatched = vi.fn();
    const { peer, reply } = setup({ onUnmatched });
    const settle = vi.fn();
    peer.requestWith("m", undefined, {}, settle);
    reply({ id: 1, result: "first" });
    reply({ id: 1, result: "second" });
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith(null, "first");
    expect(onUnmatched).toHaveBeenCalledTimes(1);
  });

  it("drops a reply to an unknown id without throwing", () => {
    const onUnmatched = vi.fn();
    const { reply } = setup({ onUnmatched });
    reply({ id: 99, result: 1 });
    expect(onUnmatched).toHaveBeenCalledWith({ id: 99, result: 1 });
  });

  it("times out, rejects, forgets the id, and drops the late reply", async () => {
    vi.useFakeTimers();
    try {
      const onUnmatched = vi.fn();
      const { peer, reply } = setup({ onUnmatched });
      const p = peer.request("slow", {}, { timeoutMs: 50 });
      const caught = p.catch(error => error);
      await vi.advanceTimersByTimeAsync(50);
      expect(await caught).toBeInstanceOf(JsonRpcTimeoutError);
      expect(peer.pendingCount).toBe(0);
      reply({ id: 1, result: "late" });
      expect(onUnmatched).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("does not time out a request that was answered", async () => {
    vi.useFakeTimers();
    try {
      const { peer, reply } = setup();
      const p = peer.request("fast", {}, { timeoutMs: 50 });
      reply({ id: 1, result: "ok" });
      await vi.advanceTimersByTimeAsync(100);
      expect(await p).toBe("ok");
    } finally { vi.useRealTimers(); }
  });

  it("close(reason) rejects every pending request, refuses new ones and ignores later data", async () => {
    const { peer, written, reply } = setup();
    const a = peer.request("a").catch((error: Error) => error) as Promise<Error>;
    const b = peer.request("b").catch((error: Error) => error) as Promise<Error>;
    peer.close("engine exited");
    expect(peer.pendingCount).toBe(0);
    expect((await a).message).toBe("engine exited");
    expect((await b).message).toBe("engine exited");
    await expect(peer.request("c")).rejects.toThrow("engine exited");
    const count = written.length;
    peer.notify("n");
    reply({ id: 1, result: "late" });
    expect(written).toHaveLength(count);
    peer.close("again"); // Safe twice.
  });

  it("ignores a malformed line without throwing and still reads the next line; the hook sees the garbage", async () => {
    const onMalformed = vi.fn();
    const { peer, feed, reply } = setup({ onMalformed });
    const p = peer.request("m");
    feed("not json\n[1,2]\n42\n");
    expect(onMalformed).toHaveBeenCalledTimes(3);
    expect(peer.pendingCount).toBe(1); // Garbage never answers anything.
    reply({ id: 1, result: "real" });
    expect(await p).toBe("real");
  });

  it("reports an over-cap line through onOversize and keeps reading", async () => {
    const onOversize = vi.fn();
    const { peer, feed, reply } = setup({ onOversize, maxLineBytes: 64 });
    const p = peer.request("m");
    feed(JSON.stringify({ id: 1, result: "x".repeat(200) }) + "\n");
    expect(onOversize).toHaveBeenCalledTimes(1);
    expect(peer.pendingCount).toBe(1);
    reply({ id: 1, result: "ok" });
    expect(await p).toBe("ok");
  });

  it("rejects the request, and forgets its id, when the transport write throws", async () => {
    const peer = new JsonRpcPeer({ write: () => { throw new Error("EPIPE"); }, onData: () => {} }, { maxLineBytes: 64 });
    await expect(peer.request("m")).rejects.toThrow("EPIPE");
    expect(peer.pendingCount).toBe(0);
    expect(() => peer.notify("n")).not.toThrow();
  });

  it("routes notifications, and answers incoming requests: handler result, thrown JsonRpcError, default -32601", () => {
    const notes: unknown[] = [];
    const a = setup({ onNotification: (method, params) => notes.push([method, params]), onRequest: method => { if (method === "boom") throw new JsonRpcError(-32000, "denied"); if (method === "crash") throw new Error("SECRET detail"); return { ok: method }; } });
    a.reply({ method: "tick", params: { n: 1 } });
    a.reply({ id: 7, method: "ask" });
    a.reply({ id: "s", method: "boom" });
    a.reply({ id: 9, method: "crash" });
    expect(notes).toEqual([["tick", { n: 1 }]]);
    expect(a.written).toEqual([
      { jsonrpc: "2.0", id: 7, result: { ok: "ask" } },
      { jsonrpc: "2.0", id: "s", error: { code: -32000, message: "denied" } },
      { jsonrpc: "2.0", id: 9, error: { code: -32603, message: "Internal error" } }, // No handler detail leaks.
    ]);
    const b = setup();
    b.reply({ id: 3, method: "anything" });
    expect(b.written).toEqual([{ jsonrpc: "2.0", id: 3, error: { code: -32601, message: "Method not found" } }]);
  });

  it("requestWith settles synchronously inside the read, so the next request is sent in order", () => {
    const { peer, written, reply } = setup();
    peer.requestWith("first", undefined, {}, () => { peer.requestWith("second", undefined, {}, () => {}); });
    reply({ id: 1, result: 1 });
    reply({ id: 2, result: 2 }); // Arrives in the same tick as reply 1.
    expect(written.map(m => m.method)).toEqual(["first", "second"]);
    expect(peer.pendingCount).toBe(0);
  });
});
