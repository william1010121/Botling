import { getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PendingRequests } from "../../src/core/pending-requests";
import { PortSealer } from "../../src/core/plugins/secrets";
import type { SocketHandlers } from "../../src/fe-link";
import { decodeFrame, encodeFrame, type Message } from "../../src/protocol";
import { AdminClient, AdminRefused } from "../../src/server/admin-client";
import { ShellBridge, type ShellWindow } from "../../src/server/shell-bridge";
import { unixDial } from "../../src/fe-link/unix-dial";

vi.mock("../../src/fe-link/unix-dial", () => ({ unixDial: vi.fn() }));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("PendingRequests", () => {
  it("times out, ignores late and unknown replies, and leaves the next request alone", async () => {
    const requests = new PendingRequests<string, string>();
    const timeoutError = new Error("transport timeout");
    const signal = new AbortController().signal;
    const expired = requests.ask("first", { timeoutMs: 10, timeoutError, signal });
    const current = requests.ask("second", { timeoutMs: 20 });
    const timedOut = expect(expired).rejects.toBe(timeoutError);

    vi.advanceTimersByTime(10);
    await timedOut;
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    requests.resolve("first", "late");
    requests.reject("__proto__", new Error("unknown"));
    requests.resolve("constructor", "unknown");
    expect(requests.unmatchedCount).toBe(3);
    expect(vi.getTimerCount()).toBe(1);

    requests.resolve("second", "current");
    await expect(current).resolves.toBe("current");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects each request once on close, drops replies after close, and clears all resources", async () => {
    const requests = new PendingRequests<number, string>();
    const controller = new AbortController();
    const closed = new Error("closed");
    const settled = vi.fn();
    const results = [1, 2].map((id) => requests.ask(id, {
      timeoutMs: 30, signal: controller.signal,
    }).then(
      (value) => settled(id, value),
      (error: unknown) => settled(id, error),
    ));

    requests.closeAll(closed);
    requests.closeAll(new Error("closed again"));
    controller.abort();
    requests.resolve(1, "late");
    requests.reject(2, new Error("late"));
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    vi.runAllTimers();
    await Promise.all(results);
    expect(settled.mock.calls).toEqual([[1, closed], [2, closed]]);
    expect(requests.unmatchedCount).toBe(2);
  });

  it("drops duplicate settlements and refuses to replace an outstanding ID", async () => {
    const requests = new PendingRequests<number, number>();
    const signal = new AbortController().signal;
    const result = requests.ask(1, { timeoutMs: 10, signal });
    await expect(requests.ask(1, { timeoutMs: 50 })).rejects.toThrow("Request ID is already pending.");
    requests.resolve(1, 10);
    requests.resolve(1, 20);
    await expect(result).resolves.toBe(10);
    expect(requests.unmatchedCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);

    const failure = new Error("refused");
    const refused = requests.ask(2, { timeoutMs: 10, signal });
    requests.reject(2, failure);
    await expect(refused).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  it("rejects cancellations before or during the wait and never retains an abort listener", async () => {
    const requests = new PendingRequests<number, string>();
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const pending = requests.ask(1, { timeoutMs: 10, signal: controller.signal });
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await expect(requests.ask(2, { timeoutMs: 10, signal: controller.signal })).rejects.toBe(reason);
    requests.resolve(1, "late");
    expect(requests.unmatchedCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});

describe("PortSealer", () => {
  it("only accepts a numeric ID with explicit success and string text", async () => {
    const post = vi.fn();
    const sealer = new PortSealer(post);
    const sealed = sealer.seal("fixture");
    expect(post).toHaveBeenCalledExactlyOnceWith({ botling: "seal", id: 1, op: "seal", text: "fixture" });

    sealer.answer({ id: "1", ok: true, text: "wrong ID type" });
    sealer.answer({ id: 2, ok: true, text: "unknown ID" });
    expect(vi.getTimerCount()).toBe(1);
    sealer.answer({ id: 1, ok: true, text: "sealed fixture" });
    sealer.answer({ id: 1, ok: false, error: "duplicate" });
    await expect(sealed).resolves.toBe("sealed fixture");

    const missingText = sealer.open("sealed fixture");
    sealer.answer({ id: 2, ok: true });
    await expect(missingText).rejects.toThrow("Safe storage refused.");

    const missingSuccess = sealer.open("sealed fixture");
    sealer.answer({ id: 3, text: "fixture" });
    await expect(missingSuccess).rejects.toThrow("Safe storage refused.");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handles synchronous replies and clears the timer on a failed post", async () => {
    const post = vi.fn<ConstructorParameters<typeof PortSealer>[0]>();
    const sealer = new PortSealer(post);
    post.mockImplementationOnce(({ id }) => sealer.answer({ id, ok: true, text: "fixture" }));
    await expect(sealer.open("sealed fixture")).resolves.toBe("fixture");
    const failure = new Error("port unavailable");
    post.mockImplementationOnce(() => { throw failure; });
    await expect(sealer.seal("fixture")).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the ten-second deadline and drops the expired reply", async () => {
    const sealer = new PortSealer(vi.fn());
    const expired = expect(sealer.open("sealed fixture")).rejects.toThrow("Safe storage did not answer.");
    vi.advanceTimersByTime(9_999);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    sealer.answer({ id: 1, ok: true, text: "late" });
    await expired;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("ShellBridge", () => {
  it("accepts a maximum-length seal request and only its own window may answer", async () => {
    const shell = new ShellBridge();
    const other = { send: vi.fn(() => true) };
    const send = vi.fn((message: Message) => encodeFrame(message, "server", { local: true }).ok);
    const window = { send };
    shell.attach(other);
    shell.attach(window);

    const text = "é".repeat(100_000);
    const sealed = shell.sealer().seal(text);
    expect(send).toHaveBeenCalledExactlyOnceWith({ t: "shell.seal", req: "shell-1", text });
    shell.answer(other, { t: "shell.done", req: "shell-1", ok: true, data: { sealed: "wrong window" } });
    expect(vi.getTimerCount()).toBe(1);
    shell.answer(window, { t: "shell.done", req: "shell-1", ok: true, data: { sealed: "sealed fixture" } });
    await expect(sealed).resolves.toBe("sealed fixture");

    const opened = shell.sealer().open("sealed fixture");
    shell.answer(window, { t: "shell.done", req: "shell-2", ok: true, data: { text: 1 } });
    await expect(opened).rejects.toThrow("The Botling 3 window returned an invalid secret answer.");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up only the detached window, then drains remaining windows on close", async () => {
    const shell = new ShellBridge();
    const first: ShellWindow = { send: () => true };
    const second: ShellWindow = { send: () => true };
    shell.attach(first);
    const one = shell.request("screenshot");
    shell.attach(second);
    const two = shell.request("screenshot");
    const three = shell.request("screenshot");
    shell.attach(first); // A repeated attach still owns its in-flight request.
    shell.detach(second);
    const detached = { ok: false, error: "The Botling 3 window closed before it answered." };
    await expect(two).resolves.toEqual(detached);
    await expect(three).resolves.toEqual(detached);
    expect(vi.getTimerCount()).toBe(1);
    shell.close();
    await expect(one).resolves.toEqual(detached);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves the 30-second regular and 20-minute install deadlines", async () => {
    const shell = new ShellBridge();
    const window = { send: () => true };
    shell.attach(window);
    const regular = shell.request("screenshot");
    const install = shell.request("installRelease");
    vi.advanceTimersByTime(29_999);
    expect(vi.getTimerCount()).toBe(2);
    vi.advanceTimersByTime(1);
    shell.answer(window, { t: "shell.done", req: "shell-1", ok: true });
    const timedOut = { ok: false, error: "The Botling 3 window did not answer." };
    await expect(regular).resolves.toEqual(timedOut);
    vi.advanceTimersByTime(20 * 60_000 - 30_001);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    await expect(install).resolves.toEqual(timedOut);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a refused send distinct from a thrown exception and clears both timers", async () => {
    const shell = new ShellBridge();
    const failure = new Error("send interrupted");
    const send = vi.fn().mockReturnValueOnce(false).mockImplementationOnce(() => { throw failure; });
    shell.attach({ send });
    await expect(shell.request("screenshot")).resolves.toEqual({
      ok: false, error: "The Botling 3 window closed before it answered.",
    });
    await expect(shell.request("screenshot")).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });
});

async function connectAdmin() {
  let handlers!: SocketHandlers;
  const send = vi.fn<(text: string) => void>();
  vi.mocked(unixDial).mockReturnValueOnce((socketHandlers) => {
    handlers = socketHandlers;
    return { send, close: () => handlers.close("closed by the front end") };
  });
  const connecting = AdminClient.connect("/unused.sock", "fixture-token-000");
  const reply = (message: Message) => {
    const frame = encodeFrame(message, "server", { local: true });
    if (!frame.ok) throw new Error(frame.detail);
    handlers.frame(frame.text);
  };
  handlers.open();
  reply({
    t: "welcome", serverId: "local", protocol: { min: 1, max: 1 }, minFeVersion: "3.0.0",
    rosterDigest: null, servers: [], next: {}, views: {},
  });
  return { client: await connecting, send, reply };
}

describe("AdminClient", () => {
  it("preserves refusal details and ignores an expired reply", async () => {
    const { client, reply } = await connectAdmin();
    const expired = expect(client.request({ op: "plugins.list" })).rejects.toThrow("no answer to plugins.list");
    vi.advanceTimersByTime(59_999);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    await expired;

    const active = client.request({ op: "plugins.list" }, 10);
    const denied = expect(active).rejects.toMatchObject({ name: "AdminRefused", code: "denied", detail: "refused" });
    reply({ t: "res", req: "a1", ok: true, result: "late" });
    expect(vi.getTimerCount()).toBe(1);
    reply({ t: "res", req: "a2", ok: false, error: { code: "forbidden", message: "denied: refused" } });
    await denied;
    expect(vi.getTimerCount()).toBe(0);
    client.close();
  });

  it("sends a maximum-size admin input, refuses oversize input, and clears waiters on close", async () => {
    const { client, send } = await connectAdmin();
    const op = { op: "plugins.grant", plugin: "\n".repeat(200), tier: "read" } as const;
    const active = client.request(op);
    const frame = send.mock.lastCall?.[0] ?? "";
    expect(decodeFrame(frame, "fe", { local: true })).toMatchObject({ ok: true, message: { t: "admin", req: "a1", op } });
    await expect(client.request({ ...op, plugin: op.plugin + "x" })).rejects.toBeInstanceOf(AdminRefused);
    expect(send).toHaveBeenCalledTimes(2); // Hello and the valid request.
    expect(vi.getTimerCount()).toBe(1);

    const second = client.request({ op: "plugins.list" });
    const firstClosed = expect(active).rejects.toThrow("botlingd closed the session (closed by the front end)");
    const secondClosed = expect(second).rejects.toThrow("botlingd closed the session (closed by the front end)");
    client.close();
    await Promise.all([firstClosed, secondClosed]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
