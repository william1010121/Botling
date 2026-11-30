// Exercise the scoped RPC and head promotion gates without a macOS ACP binary.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { AgyAcpHead, AgyAcpProtocol } from "../../src/core/agent/agy-acp";
import type { ManagedProcess } from "../../src/core/process/tree";

const config = { command: "fixture", cwd: "/fixture", sessionId: "test", resume: false };
type Frame = Record<string, unknown>;

function protocol(write: (frame: Frame) => void) {
  const fatal = vi.fn();
  return { client: new AgyAcpProtocol({ ...config }, write, () => {}, fatal), fatal };
}

it("drops an expired ID while another RPC waits, then accepts that RPC's own reply once", async () => {
  const writes: Frame[] = [];
  const { client, fatal } = protocol((frame) => writes.push(frame));
  const call = (client as unknown as { call(method: string, params: Frame, timeout?: number): Promise<Frame> }).call.bind(client);
  try {
    await expect(call("test/expire", {}, 1)).rejects.toThrow("ACP test/expire timed out.");
    const pending = call("test/next", {});
    client.receive({ jsonrpc: "2.0", id: writes[0]?.id, result: { stale: true } });
    const fresh = { jsonrpc: "2.0", id: writes[1]?.id, result: { fresh: true } };
    client.receive(fresh);
    client.receive(fresh);
    expect(await pending).toEqual({ fresh: true });
    expect(fatal).not.toHaveBeenCalled();
  } finally {
    client.close();
  }
});

it("settles synchronous write failures and makes close idempotent with outstanding RPCs", async () => {
  let writeThrows = true;
  const writes: Frame[] = [];
  const { client, fatal } = protocol((frame) => {
    writes.push(frame);
    if (writeThrows) throw new Error("private transport detail");
  });
  const call = (client as unknown as { call(method: string, params: Frame): Promise<Frame> }).call.bind(client);
  await expect(call("test/write", {})).rejects.toThrow("ACP request could not be written.");
  writeThrows = false;
  const first = call("test/first", {});
  const second = call("test/second", {});
  client.close();
  client.close();
  client.receive({ jsonrpc: "2.0", id: writes[1]?.id, result: {} });
  await expect(first).rejects.toThrow("ACP connection closed.");
  await expect(second).rejects.toThrow("ACP connection closed.");
  await expect(call("test/closed", {})).rejects.toThrow("ACP connection closed.");
  expect(writes).toHaveLength(3);
  expect(fatal).not.toHaveBeenCalled();
});

it.each([{ id: 999, result: {} }, { id: 1 }, { id: 1, result: {}, error: {} }])(
  "fails closed on an unissued ID or ambiguous RPC response (%j)",
  async (frame) => {
    const { client, fatal } = protocol(() => {});
    const started = client.start();
    client.receive({ jsonrpc: "2.0", ...frame });
    await expect(started).rejects.toThrow("ACP connection closed.");
    expect(fatal).toHaveBeenCalledOnce();
    expect(client.initialized).toBe(false);
  },
);

it("holds the ACP exit gate after leader close until the process group is confirmed gone", async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  }) as unknown as ManagedProcess["child"];
  let onFirstProbe!: () => void;
  const firstProbe = new Promise<void>((resolve) => { onFirstProbe = resolve; });
  const released = vi.fn();
  const replacement = vi.fn();
  const head = new AgyAcpHead({ ...config }, { onItem: () => {}, onExit: replacement });
  const internal = head as unknown as {
    process: ManagedProcess;
    attachTransport(managed: ManagedProcess, releaseSignIn: () => void): void;
  };
  let gone = false;
  const managed: ManagedProcess = {
    pid: 100, child, gone: () => { onFirstProbe(); return gone; },
    terminate: async () => ({ killed: [100], forced: true, alive: !gone }),
  };
  internal.process = managed;
  internal.attachTransport(managed, released);
  child.emit("spawn");
  child.emit("exit", null, "SIGTERM");
  child.emit("close", null, "SIGTERM");
  await firstProbe;
  expect(head.running).toBe(true);
  expect(replacement).not.toHaveBeenCalled();
  expect(released).not.toHaveBeenCalled();
  gone = true;
  // The supervisor's confirmation timer is unref'ed to allow core shutdown.
  await vi.waitFor(() => expect(replacement).toHaveBeenCalledOnce());
  await head.exited;
  expect(head.running).toBe(false);
  expect(released).toHaveBeenCalledOnce();
});

it("keeps handshake and prompt ACKs in order even when the peer replies inside write", async () => {
  const methods: string[] = [];
  const results: unknown[] = [];
  let initializeId: unknown;
  let client: AgyAcpProtocol;
  const fatal = vi.fn();
  client = new AgyAcpProtocol({ ...config }, (frame) => {
    if (typeof frame.id !== "number") return;
    methods.push(frame.method);
    const reply = (id: unknown, result: unknown) => client.receive({ jsonrpc: "2.0", id, result });
    switch (frame.method) {
      case "initialize":
        initializeId = frame.id;
        reply(frame.id, { protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "1.4.3" } });
        break;
      case "session/new":
        reply(initializeId, { sessionId: "stale" });
        reply(frame.id, { sessionId: "new" });
        break;
      case "session/set_config_option":
        reply(frame.id, { configOptions: [{ id: "mode", currentValue: "default" }] });
        break;
      case "session/prompt":
        expect(frame.params.sessionId).toBe("new");
        reply(frame.id, { stopReason: "end_turn" });
        break;
    }
  }, (item) => { if (item.kind === "result") results.push(item); }, fatal);
  try {
    await expect(client.send("fixture message", "fixture-turn")).resolves.toBe(true);
    expect(methods).toEqual(["initialize", "session/new", "session/set_config_option", "session/set_config_option",
      "session/set_config_option", "session/prompt"]);
    expect(results).toEqual([expect.objectContaining({ ok: true, how: "normal" })]);
    expect(fatal).not.toHaveBeenCalled();
  } finally {
    client.close();
  }
});
