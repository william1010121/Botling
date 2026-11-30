import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginHostClient, type HostHandlers } from "../../src/core/plugins/host-client";
import { UtilityHostLauncher, type PortLike } from "../../src/core/plugins/utility-host";
import { tempDir } from "../helpers";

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

afterEach(() => { vi.useRealTimers(); });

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
    expect(vi.getTimerCount()).toBe(0);
    first.stopped.release();
    await client.shutdown();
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
