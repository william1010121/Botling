import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { PluginHostClient, type HostHandlers } from "../../src/core/plugins/host-client";
import { UtilityHostLauncher, type PortLike } from "../../src/core/plugins/utility-host";
import * as tree from "../../src/core/process/tree";
import { tempDir } from "../helpers";
import { deferred, flush } from "../kernel-driver";

const spec = { name: "example", version: "1", main: "", fingerprint: "1", settings: {}, storageDir: "" };
const timing = { hook: 50, load: 100, call: 100, ready: 100, restartDelay: 25 };

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

function fixture() {
  function makeHost(handlers: HostHandlers) {
    const stopped = gate();
    return {
      handlers,
      stopped,
      write: vi.fn<(line: string) => void>(),
      receive: (message: unknown) => handlers.data(JSON.stringify(message) + "\n"),
      terminate: vi.fn(() => stopped.wait),
    };
  }
  const hosts: ReturnType<typeof makeHost>[] = [];
  const log = vi.fn<(line: string) => void>();
  const client = new PluginHostClient("unused", {
    command: "",
    launch: (_script, _cwd, _env, handlers) => {
      const host = makeHost(handlers);
      hosts.push(host);
      return { pid: hosts.length, write: host.write, terminate: host.terminate };
    },
  }, tempDir("host-connection"), log, timing);
  client.update([spec]);
  return { client, hosts, first: hosts[0]!, log };
}

/** Stop with the last foreground load in flight, or with only its background timer left. */
async function failLoads(host: ReturnType<typeof fixture>["first"], exhaust = true) {
  host.receive({ method: "ready" });
  for (const id of [1, 2]) {
    host.receive({ id, error: { message: "private load error" } });
    await vi.advanceTimersByTimeAsync(timing.restartDelay * id);
  }
  if (exhaust) {
    host.receive({ id: 3, error: { message: "private load error" } });
    await vi.advanceTimersByTimeAsync(0);
  }
}

function nodeFixture(pid: number) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  const terminate = vi.fn<tree.ManagedProcess["terminate"]>();
  const spawn = vi.fn(() => ({ pid, child: child as unknown as tree.ManagedProcess["child"], terminate }));
  vi.spyOn(tree, "processTreeAdapter").mockReturnValue({ platform: process.platform, verified: true, spawn });
  const onPid = vi.fn<(pid: number, alive: boolean) => void>();
  const client = new PluginHostClient("unused", { command: "node" }, tempDir("host-node"), undefined, timing, onPid);
  client.update([spec]);
  return { client, child, onPid, terminate, spawn };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the plugin host connection scope", () => {
  it("settles concurrent replies by id and clears timed out and failed sends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { client, first } = fixture();
    const a = expect(client.request("first", {})).rejects.toThrow("refused");
    const b = client.request("second", {});
    expect(first.write.mock.calls.map(([line]) => line)).toEqual([
      '{"id":1,"method":"first","params":{}}\n',
      '{"id":2,"method":"second","params":{}}\n',
    ]);
    first.receive({ id: 2, result: "second" });
    first.receive({ id: 2, result: "duplicate" });
    first.receive({ id: 1, error: { message: "refused" } });
    await expect(b).resolves.toBe("second");
    await a;

    const failure = vi.fn();
    client.onPluginFailure = failure;
    const expired = expect(client.request("slow", {}, "expired")).rejects.toThrow("did not answer within 0.05 s");
    await vi.advanceTimersByTimeAsync(timing.hook);
    await expired;
    first.receive({ id: 3, result: "late" });

    first.write.mockImplementationOnce(() => { throw new Error("private transport details"); });
    await expect(client.request("broken", {}, "failed-send")).rejects.toThrow("The plugin host request could not be sent.");
    expect(vi.getTimerCount()).toBe(0);

    const pending = expect(client.request("work", {}, "running")).rejects.toThrow("The plugin host exited.");
    first.handlers.stderr("private plugin output");
    first.handlers.exit(1, null);
    await pending;
    expect(failure.mock.calls).toEqual([["running", "The plugin host crashed while running it (1)", false]]);
    expect(vi.getTimerCount()).toBe(1); // Only the utility exit deadline remains.
    first.stopped.release();
    await client.shutdown();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("revokes a retiring connection immediately and waits for termination before replacement", async () => {
    const { client, first, hosts } = fixture();
    const restart = gate();
    client.beforeRestart = restart.release;
    const requested = vi.fn(async () => "secret");
    client.onRequest = requested;
    const pending = expect(client.request("work", {})).rejects.toThrow("The plugin host exited.");
    first.receive({ id: 31, method: "secrets.get", params: {} });
    client.replace([{ ...spec, fingerprint: "2" }]);
    first.handlers.exit(0, null);
    await pending;
    expect(requested).not.toHaveBeenCalled();
    expect(hosts).toHaveLength(1);
    expect(first.terminate).toHaveBeenCalledTimes(1);
    await expect(client.request("work", {})).rejects.toThrow("The plugin host is not running.");

    first.stopped.release();
    await restart.wait;
    const second = hosts[1]!;
    const live = client.request("work", {});
    first.receive({ id: 2, result: "old connection" });
    first.handlers.exit(1, null);
    second.receive({ id: 2, result: "new connection" });
    await expect(live).resolves.toBe("new connection");

    const shutdown = client.shutdown();
    expect(client.shutdown()).toBe(shutdown);
    expect(second.write.mock.calls.map(([line]) => JSON.parse(line).method)).toEqual(["work", "shutdown"]);
    second.receive({ id: 3, result: null });
    second.stopped.release();
    await shutdown;
    expect(second.terminate).toHaveBeenCalledTimes(1);
    expect(client.pid).toBeNull();
  });

  it("drops a completed load from a dead generation and keeps crash diagnostics redacted", async () => {
    const { client, first, log } = fixture();
    const registered = vi.fn();
    client.onRegistered = registered;
    first.receive({ method: "ready" });
    first.receive({ id: 1, result: { timings: { example: 1 } } });
    first.handlers.stderr("private plugin output");
    first.handlers.exit(1, null);
    first.stopped.release();
    await client.shutdown();
    expect(client.running).toBe(false);
    expect(client.runs(spec.name)).toBe(false);
    expect(registered).not.toHaveBeenCalled();
    expect(log.mock.calls.map(([line]) => line)).toContain("plugin host exited (1)");
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  });

  it("drops stale registration, ready, exit and failed loads across replacement", async () => {
    const { client, first, hosts } = fixture();
    const restart = gate();
    const registered = vi.fn();
    const failure = vi.fn();
    client.beforeRestart = restart.release;
    client.onRegistered = registered;
    client.onPluginFailure = failure;
    client.onNotification = () => client.replace([spec]);
    first.receive({ method: "ready" });
    // The RPC settled, but its load continuation has not run. Keep the fingerprint unchanged
    // so the obsolete generation check is the one that drops its reported failure.
    first.handlers.data([
      JSON.stringify({ id: 1, result: { failed: [{ name: spec.name, message: "obsolete failure" }] } }),
      JSON.stringify({ method: "replace" }),
      JSON.stringify({ method: "registered", params: { beforeSend: 99 } }),
      "",
    ].join("\n"));
    expect(client.beforeSendHooks).toBe(0);
    expect(registered).not.toHaveBeenCalled();
    first.stopped.release();
    await restart.wait;

    const second = hosts[1]!;
    second.receive({ method: "registered", params: { beforeSend: 2, commands: ["example.current"] } });
    first.receive({ method: "ready" });
    first.receive({ method: "registered", params: { beforeSend: 99, commands: ["example.obsolete"] } });
    first.receive({ id: 1, result: { failed: [{ name: spec.name, message: "late failure" }] } });
    first.handlers.exit(1, null);
    await flush();
    expect(second.write).not.toHaveBeenCalled();
    expect(client.beforeSendHooks).toBe(2);
    expect(client.commands).toEqual(["example.current"]);
    expect(registered).toHaveBeenCalledTimes(1);
    expect(failure).not.toHaveBeenCalled();
    expect(client.restarts).toBe(0);

    const shutdown = client.shutdown();
    second.receive({ id: 2, result: null });
    second.stopped.release();
    await shutdown;
  });

  it("logs only known numeric timings and cancels the scheduled restart on disable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { client, first, hosts, log } = fixture();
    const registered = gate();
    client.onRegistered = registered.release;
    first.receive({ method: "ready" });
    first.receive({ id: 1, result: { timings: { example: 1, "private timing key": "private timing value" } } });
    await registered.wait;
    expect(log.mock.calls.map(([line]) => line)).toContainEqual(expect.stringMatching(/per plugin \{"example":1\}$/));
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");

    first.handlers.exit(1, null);
    first.stopped.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    client.update([]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(timing.restartDelay);
    expect(hosts).toHaveLength(1);
  });

  it("retains an unconfirmed process and retries termination on a later shutdown", async () => {
    const { client, first, hosts, log } = fixture();
    first.terminate.mockRejectedValueOnce(new Error("private cleanup details"));
    client.replace([{ ...spec, fingerprint: "2" }]);
    await expect(client.shutdown()).rejects.toThrow("The plugin host did not stop.");
    expect(hosts).toHaveLength(1);
    expect(client.pid).toBe(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
    await expect(client.request("work", {})).rejects.toThrow("The plugin host is not running.");

    const shutdown = client.shutdown();
    expect(first.terminate).toHaveBeenCalledTimes(2);
    first.stopped.release();
    await shutdown;
    expect(client.pid).toBeNull();
    expect(hosts).toHaveLength(1);
  });

  it("keeps the Node PID registered until termination confirms the group is gone", async () => {
    const { client, onPid, child, terminate } = nodeFixture(4242);
    const stopping = deferred<tree.TerminateResult>();
    terminate.mockReturnValueOnce(stopping.promise);
    terminate.mockResolvedValueOnce({ killed: [4242], forced: true });
    client.update([]);
    child.emit("exit", 0, null);
    const shutdown = expect(client.shutdown()).rejects.toThrow("The plugin host did not stop.");
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(onPid.mock.calls).toEqual([[4242, true]]);

    stopping.resolve({ killed: [4242], forced: true, alive: true });
    await shutdown;
    expect(client.pid).toBe(4242);
    expect(onPid.mock.calls).toEqual([[4242, true]]);
    await client.shutdown();
    expect(terminate).toHaveBeenCalledTimes(2);
    expect(onPid.mock.calls).toEqual([[4242, true], [4242, false]]);
    expect(client.pid).toBeNull();
  });

  it("never registers a failed Node spawn as a running host", async () => {
    const { client, onPid, child, spawn, terminate } = nodeFixture(-1);
    expect(spawn).toHaveBeenCalledTimes(1);
    child.emit("error", new Error("spawn failed"));
    expect(client.pid).toBeNull();
    expect(client.problem).toMatch(/failed to start/);
    expect(onPid).not.toHaveBeenCalled();
    await expect(client.request("work", {})).rejects.toThrow("The plugin host is not running.");
    await client.shutdown();
    expect(terminate).not.toHaveBeenCalled();
  });

  it("bounds a missing utility exit and retries on the next unchanged registry update", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { client, first, hosts } = fixture();
    const restart = gate();
    client.beforeRestart = restart.release;
    first.handlers.exit(1, null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.problem).toBe("The plugin host did not stop.");
    expect(client.pid).toBe(1);
    expect(hosts).toHaveLength(1);

    client.update([spec]);
    expect(first.terminate).toHaveBeenCalledTimes(2);
    first.stopped.release();
    await flush();
    await vi.advanceTimersByTimeAsync(timing.restartDelay);
    await restart.wait;
    const second = hosts[1]!;
    client.update([]);
    const shutdown = expect(client.shutdown()).rejects.toThrow("The plugin host did not stop.");
    await vi.advanceTimersByTimeAsync(5_000);
    await shutdown;
    expect(client.pid).toBe(2);
    second.stopped.release();
    await client.shutdown();
  });

  it("retries a timed-out load with current settings and flushes startup events once", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { client, first, log } = fixture();
    first.receive({ method: "ready" });
    client.event("opened", { bot: "b" });
    await vi.advanceTimersByTimeAsync(timing.load);
    client.update([spec]);
    expect(first.write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(timing.restartDelay);
    expect(first.write).toHaveBeenCalledTimes(2);
    expect(log.mock.calls.map(([line]) => line)).toContainEqual(expect.stringMatching(/loading failed.*100 ms.*example.*did not answer within 0.1 s/));
    first.receive({ id: 1, result: {} });
    first.receive({ method: "registered", params: { events: ["opened"], exposed: { example: ["ping"] } } });
    first.receive({ id: 2, result: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.runs(spec.name)).toBe(true);
    const call = client.webCall(spec.name, "ping", {}, "chat");
    await vi.advanceTimersByTimeAsync(0);
    expect(first.write.mock.calls.map(([line]) => JSON.parse(line).method)).toEqual(["load", "load", "event", "web"]);
    first.receive({ id: 3, result: "pong" });
    await expect(call).resolves.toBe("pong");
    client.update([]);
    first.stopped.release();
    await client.shutdown();
  });

  it("bounds failed loads, refuses repeated web calls immediately and recovers on changed specs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { client, first } = fixture();
    client.event("opened", "expired");
    await failLoads(first);
    first.receive({ method: "ready" }); // Duplicate notifications cannot reset the budget.
    client.update([spec]);
    for (const from of ["chat", "frame"] as const) {
      const refused = vi.fn();
      void client.webCall(spec.name, "ping", {}, from).catch(refused);
      await vi.advanceTimersByTimeAsync(0);
      expect(refused).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/load/i) }));
    }
    expect(first.write.mock.calls.map(([line]) => JSON.parse(line).method)).toEqual(["load", "load", "load"]);
    client.update([{ ...spec, fingerprint: "2" }]);
    expect(JSON.parse(first.write.mock.calls[3]![0]).params.plugins[0].fingerprint).toBe("2");
    first.receive({ method: "registered", params: { events: ["opened"] } });
    first.receive({ id: 4, result: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.runs(spec.name)).toBe(true);
    expect(first.write).toHaveBeenCalledTimes(4); // No startup event from the exhausted load.
    expect(vi.getTimerCount()).toBe(0);
    client.update([]);
    first.stopped.release();
    await client.shutdown();
  });

  it("stops loading if grant refresh throws", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { client, first } = fixture();
    first.stopped.release();
    client.beforeRestart = vi.fn(() => { throw new Error("recheck failed"); });
    first.receive({ method: "ready" });
    first.receive({ id: 1, error: { message: "load failed" } });
    await vi.advanceTimersByTimeAsync(timing.restartDelay);
    expect(client.beforeRestart).toHaveBeenCalledOnce();
    expect(first.write).toHaveBeenCalledTimes(1);
    expect(first.terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    await client.shutdown();
  });

  it("immediately loads changed specs if the last foreground attempt fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { client, first } = fixture();
    await failLoads(first, false);
    client.update([{ ...spec, fingerprint: "next" }]);
    first.receive({ id: 3, error: { message: "load failed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.write).toHaveBeenCalledTimes(4);
    expect(JSON.parse(first.write.mock.calls[3]![0]).params.plugins[0].fingerprint).toBe("next");
    first.receive({ id: 4, result: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.runs(spec.name)).toBe(true);
    client.update([]);
    first.stopped.release();
    await client.shutdown();
  });

  it("does not duplicate a reload started by the grant refresh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { client, first } = fixture();
    first.receive({ method: "ready" });
    first.receive({ id: 1, result: {} });
    await vi.advanceTimersByTimeAsync(0);
    client.update([{ ...spec, fingerprint: "2" }]);
    client.beforeRestart = () => client.update([{ ...spec, fingerprint: "3" }]);
    first.receive({ id: 2, error: { message: "load failed" } });
    await vi.advanceTimersByTimeAsync(timing.restartDelay);
    expect(first.write.mock.calls.map(([line]) => JSON.parse(line).params.plugins[0].fingerprint)).toEqual(["1", "2", "3"]);
    first.receive({ id: 3, result: {} });
    await vi.advanceTimersByTimeAsync(0);
    client.update([]);
    first.stopped.release();
    await client.shutdown();
  });

  it("wakes readiness waiters on exhaustion but accepts startup events again immediately after a crash", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { client, first, hosts } = fixture();
    const ready = vi.fn();
    void client.waitUntilReady(10_000).then(ready);
    await failLoads(first);
    await vi.advanceTimersByTimeAsync(20); // readiness poll
    expect(ready).toHaveBeenCalledWith(false);
    first.handlers.exit(1, null);
    expect(vi.getTimerCount()).toBe(1); // Only the unconfirmed process's exit deadline.
    client.event("opened", "next host");
    first.stopped.release();
    await vi.advanceTimersByTimeAsync(timing.restartDelay);
    const next = hosts[1]!;
    next.receive({ method: "ready" });
    next.receive({ method: "registered", params: { events: ["opened"] } });
    next.receive({ id: 4, result: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(next.write.mock.calls.map(([line]) => JSON.parse(line).method)).toEqual(["load", "event"]);
    expect(JSON.parse(next.write.mock.calls[1]![0]).params.data).toBe("next host");
    client.update([]);
    next.stopped.release();
    await client.shutdown();
  });

  it("probes once a minute after exhaustion without blocking web calls, until success", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { client, first } = fixture();
    await failLoads(first);
    client.beforeRestart = vi.fn();
    for (const id of [4, 5]) {
      await vi.advanceTimersByTimeAsync(59_999);
      expect(first.write).toHaveBeenCalledTimes(id - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.beforeRestart).toHaveBeenCalledTimes(id - 3);
      expect(first.write).toHaveBeenCalledTimes(id);
      const refused = vi.fn();
      void client.webCall(spec.name, "ping", {}, "chat").catch(refused);
      await vi.advanceTimersByTimeAsync(0);
      expect(refused).toHaveBeenCalledOnce();
      first.receive(id === 4 ? { id, error: { message: "still down" } } : { id, result: {} });
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(await client.waitUntilReady()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    first.receive({ method: "ready" });
    expect(first.write).toHaveBeenCalledTimes(6);
    first.receive({ id: 6, result: {} });
    await vi.advanceTimersByTimeAsync(0);
    client.update([]);
    first.stopped.release();
    await client.shutdown();
  });

  it("cancels background probes on disable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { client, first } = fixture();
    await failLoads(first);
    client.update([]);
    first.stopped.release();
    await client.shutdown();
    expect(vi.getTimerCount()).toBe(0);
    expect(first.write).toHaveBeenCalledTimes(3);
  });

  it("rechecks grants before retrying and cancels a retry on disable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (const disable of [false, true]) {
      const { client, first } = fixture();
      client.beforeRestart = vi.fn(() => client.update([]));
      first.receive({ method: "ready" });
      first.receive({ id: 1, error: { message: "private load error" } });
      await vi.advanceTimersByTimeAsync(0);
      if (disable) client.update([]);
      first.stopped.release();
      await vi.advanceTimersByTimeAsync(timing.restartDelay);
      expect(client.beforeRestart).toHaveBeenCalledTimes(disable ? 0 : 1);
      expect(first.write).toHaveBeenCalledTimes(1);
      await client.shutdown();
    }
  });

  it("redacts unknown cleanup names and remote load error messages", async () => {
    const { client, first, log } = fixture();
    first.receive({ method: "ready" });
    first.receive({ id: 1, result: { unloadFailed: [
      { name: spec.name, message: "private cleanup error" },
      { name: "private cleanup name", message: "private cleanup error" },
    ] } });
    await flush();
    expect(log.mock.calls.map(([line]) => line)).toEqual(expect.arrayContaining([
      'plugin host: a cleanup of "example" failed',
      'plugin host: a cleanup of ? failed',
    ]));
    first.receive({ method: "ready" });
    first.receive({ id: 2, error: { message: "private load error" } });
    await flush();
    expect(log.mock.calls.map(([line]) => line)).toContainEqual(expect.stringMatching(/loading failed.*example.*remote/i));
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
    client.update([]);
    first.stopped.release();
    await client.shutdown();
  });

  it("waits for the utility broker to close its port and keeps line framing", async () => {
    const parent = { postMessage: vi.fn<(message: unknown) => void>() };
    const launcher = new UtilityHostLauncher(parent);
    const client = new PluginHostClient("unused", { command: "", launch: launcher.launch }, tempDir("host-port"), undefined, timing);
    const port: PortLike = { postMessage: vi.fn(), on: vi.fn(), start: vi.fn(), close: vi.fn() };
    client.update([spec]);
    const pending = expect(client.request("work", {})).rejects.toThrow("The plugin host exited.");
    launcher.receive({ botling: "hostStarted", id: 1, pid: 9001 }, [port]);
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith('{"id":1,"method":"work","params":{}}');
    client.update([]);
    const shutdown = client.shutdown();
    await pending;
    expect(parent.postMessage).toHaveBeenLastCalledWith({ botling: "host", op: "kill", id: 1, graceMs: 1_000 });
    expect(port.close).not.toHaveBeenCalled();
    launcher.receive({ botling: "hostExit", id: 1, code: 0 });
    await shutdown;
    expect(port.close).toHaveBeenCalledTimes(1);
    expect(client.pid).toBeNull();
  });
});
