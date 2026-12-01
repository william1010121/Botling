import { getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PendingRequests } from "../../src/core/pending-requests";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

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
