import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { AgyAcpHead } from "../../src/core/agent/agy-acp-head";
import { AgyAcpProtocol } from "../../src/core/agent/agy-acp-protocol";
import { AGY_CONVERSATION_GONE } from "../../src/core/agent/agy-acp-wire";
import type { ManagedProcess } from "../../src/core/process/tree";

const config = { command: "fixture", cwd: "/fixture", sessionId: "test", resume: false };
const initialize = {
  protocolVersion: 1,
  agentInfo: { name: "antigravity-acp", version: "1.4.3" },
  agentCapabilities: { loadSession: true },
};
const reply = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });

it.each([999, "1", "constructor", "__proto__"])("fails closed once on an unissued reply ID (%j)", async id => {
  const write = vi.fn();
  const fatal = vi.fn();
  const client = new AgyAcpProtocol(config, write, () => {}, fatal);
  const rejected = vi.fn();
  const started = client.start().catch(rejected);
  client.receive(reply(id, initialize));
  client.receive(reply(1, initialize));
  client.receive(reply(id, initialize));
  await started;
  expect(fatal).toHaveBeenCalledExactlyOnceWith(new Error("Unexpected ACP response."));
  expect(rejected).toHaveBeenCalledExactlyOnceWith(new Error("ACP connection closed."));
  expect(write).toHaveBeenCalledOnce();
  expect(client.initialized).toBe(false);
});

it("drops duplicate replies, even malformed ones, without advancing the next request", async () => {
  const fatal = vi.fn();
  const next = vi.fn();
  const client = new AgyAcpProtocol(config, frame => {
    switch (frame.method) {
      case "initialize":
        client.receive(reply(frame.id, initialize));
        break;
      case "session/new":
        client.receive(reply(1, { sessionId: "stale" }));
        client.receive({ jsonrpc: "2.0", id: 1 });
        client.receive(reply(frame.id, { sessionId: "test" }));
        break;
      case "session/set_config_option":
        next(frame.params);
        client.receive(reply(frame.id, { configOptions: [{ id: "mode", currentValue: "default" }] }));
        break;
    }
  }, () => {}, fatal);
  try {
    await client.start();
    expect(next.mock.calls).toEqual([
      [{ sessionId: "test", configId: "mode", value: "default" }],
      [{ sessionId: "test", configId: "mode", value: "default" }],
    ]);
    expect(client.initialized).toBe(true);
    expect(fatal).not.toHaveBeenCalled();
  } finally {
    client.close();
  }
});

it("rejects both outstanding requests on close and ignores ACKs after closing", async () => {
  const first = vi.fn();
  const second = vi.fn();
  const fatal = vi.fn();
  let nested: Promise<unknown> | undefined;
  // A synchronous transport can re-enter start while the first initialization write is in progress.
  const write = vi.fn(() => {
    if (write.mock.calls.length === 1) nested = client.start().catch(second);
  });
  const client = new AgyAcpProtocol(config, write, () => {}, fatal);
  const started = client.start().catch(first);
  expect(write).toHaveBeenCalledTimes(2);
  client.close();
  client.receive(reply(2, initialize));
  client.receive(reply(1, initialize));
  client.close();
  await Promise.all([started, nested]);
  expect(first).toHaveBeenCalledExactlyOnceWith(new Error("ACP connection closed."));
  expect(second).toHaveBeenCalledExactlyOnceWith(new Error("ACP connection closed."));
  expect(write).toHaveBeenCalledTimes(2);
  expect(fatal).not.toHaveBeenCalled();
  expect(client.initialized).toBe(false);
});

it.each([{}, { result: initialize, error: {} }])("rejects an ambiguous pending reply (%j)", async fields => {
  const fatal = vi.fn();
  const client = new AgyAcpProtocol(config, () => {}, () => {}, fatal);
  const started = client.start();
  client.receive({ jsonrpc: "2.0", id: 1, ...fields });
  await expect(started).rejects.toThrow("ACP connection closed.");
  expect(fatal).toHaveBeenCalledExactlyOnceWith(new Error("Invalid ACP response."));
});

it("maps -32002 for session/load without exposing provider details", async () => {
  const fatal = vi.fn();
  const client = new AgyAcpProtocol({ ...config, resume: true }, frame => {
    if (frame.method === "initialize") client.receive(reply(frame.id, initialize));
    else if (frame.method === "session/load") {
      expect(frame.params.sessionId).toBe(config.sessionId);
      client.receive({ jsonrpc: "2.0", id: frame.id, error: { code: -32002, message: "private provider detail" } });
    }
  }, () => {}, fatal);
  await expect(client.start()).rejects.toThrow(AGY_CONVERSATION_GONE);
  expect(fatal).toHaveBeenCalledExactlyOnceWith(new Error(AGY_CONVERSATION_GONE));
});

function attachStdout() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdio: ManagedProcess["child"]["stdio"] = [stdin, stdout, stderr, null, null];
  const child = Object.assign(new ChildProcess(), { stdin, stdout, stderr, stdio });
  const exit = vi.fn();
  const write = vi.fn();
  const head = new AgyAcpHead(config, { onItem: () => {}, onExit: exit });
  const client = new AgyAcpProtocol(config, write, () => {}, () => {});
  // Attach an in-memory child to production stdout wiring without an OS-specific ACP binary.
  head["protocol"] = client;
  head["attachTransport"]({ child, pid: 0, terminate: async () => ({ killed: [], forced: false, alive: false }) }, () => {});
  return { stdout, child, head, client, exit, write };
}

const limit = 8 * 1024 * 1024;
function fullInitialize(bytes: number) {
  const line = JSON.stringify(reply(1, { ...initialize, padding: "" }));
  const paddingBytes = bytes - Buffer.byteLength(line);
  return Buffer.from(line.replace('"padding":""',
    `"padding":"${"界".repeat(Math.floor(paddingBytes / 3))}${"x".repeat(paddingBytes % 3)}"`));
}

it("accepts an exact-cap UTF-8 frame even when a character crosses chunks", async () => {
  const { stdout, child, head, client, write, exit } = attachStdout();
  let sessionRequested!: () => void;
  const requested = new Promise<void>(resolve => { sessionRequested = resolve; });
  write.mockImplementation(frame => { if (frame.method === "session/new") sessionRequested(); });
  const handled = client.start().catch(() => {});
  try {
    const line = fullInitialize(limit);
    expect(line.length).toBe(limit);
    const split = line.indexOf(Buffer.from("界")) + 1;
    stdout.write(line.subarray(0, split));
    expect(write).toHaveBeenCalledOnce();
    stdout.write(line.subarray(split));
    stdout.write("\r\n");
    await Promise.race([requested, handled]);
    expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ method: "session/new" }));
    expect(head.retiring).toBe(false);
  } finally {
    child.emit("close", 0, null);
    await head.exited;
    await handled;
  }
  expect(exit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stderr: "" }));
});

it.each([
  { label: "a valid reply one byte over the cap", line: () => Buffer.concat([fullInitialize(limit + 1), Buffer.from("\n")]), reason: "ACP frame exceeds limit." },
  { label: "a garbage line", line: () => Buffer.from("not JSON\n"), reason: "Invalid ACP JSON." },
])("closes on $label before processing the next reply", async ({ line, reason }) => {
  const { stdout, child, head, client, exit, write } = attachStdout();
  const started = client.start();
  const rejected = expect(started).rejects.toThrow("ACP connection closed.");
  stdout.write(Buffer.concat([line(), Buffer.from(JSON.stringify(reply(1, initialize)) + "\n")]));
  expect(head.retiring).toBe(true);
  child.emit("close", 1, null);
  await rejected;
  await head.exited;
  expect(write).toHaveBeenCalledOnce();
  expect(exit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stderr: reason }));
});
