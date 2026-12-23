import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import type { AgyConfig } from "../../src/core/agent/agy";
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

it.each([0, -1, 2, 999, null, true, "1", "constructor", "__proto__"])("fails closed once on an unissued reply ID (%j)", async id => {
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

it("rejects a fractional ID below the last issued ID after completing initialize", async () => {
  const fatal = vi.fn();
  const write = vi.fn();
  const client = new AgyAcpProtocol(config, write, () => {}, fatal);
  const started = client.start();
  const rejected = expect(started).rejects.toThrow("ACP connection closed.");
  try {
    client.receive(reply(1, initialize));
    await vi.waitFor(() => expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ id: 2, method: "session/new" })));
    client.receive(reply(1.5, { sessionId: "test" }));
    expect(fatal).toHaveBeenCalledExactlyOnceWith(new Error("Unexpected ACP response."));
    await rejected;
  } finally {
    client.close();
    await rejected;
  }
});

it("drops duplicate replies, even malformed ones, without advancing the next request", async () => {
  const fatal = vi.fn();
  const next = vi.fn();
  const client = new AgyAcpProtocol(config, frame => {
    switch (frame.method) {
      case "initialize":
        client.receive(reply(frame.id, initialize));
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

it("rejects all three outstanding requests once and clears their timers on close", async () => {
  vi.useFakeTimers();
  const settled = [vi.fn(), vi.fn(), vi.fn()];
  const pending: Promise<unknown>[] = [];
  const fatal = vi.fn();
  // Re-enter start from the transport before the outer start caches initialization.
  const write = vi.fn(() => {
    const next = settled[write.mock.calls.length];
    if (next) pending.push(client.start().catch(next));
  });
  const client = new AgyAcpProtocol(config, write, () => {}, fatal);
  try {
    pending.push(client.start().catch(settled[0]));
    expect(write.mock.calls).toHaveLength(3);
    client.close();
    for (const id of [3, 2, 1]) client.receive(reply(id, initialize));
    client.close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    await Promise.all(pending);
    for (const rejected of settled) {
      expect(rejected).toHaveBeenCalledExactlyOnceWith(new Error("ACP connection closed."));
    }
    expect(write).toHaveBeenCalledTimes(3);
    expect(fatal).not.toHaveBeenCalled();
    expect(client.initialized).toBe(false);
  } finally {
    client.close();
    vi.useRealTimers();
  }
});

it.each([{}, { result: initialize, error: {} }])("rejects an ambiguous pending reply (%j)", async fields => {
  const fatal = vi.fn();
  const client = new AgyAcpProtocol(config, () => {}, () => {}, fatal);
  const started = client.start();
  client.receive({ jsonrpc: "2.0", id: 1, ...fields });
  await expect(started).rejects.toThrow("ACP connection closed.");
  expect(fatal).toHaveBeenCalledExactlyOnceWith(new Error("Invalid ACP response."));
});

const signInFailure = "Antigravity may have refused the sign-in (ACP -32000, auth_required). This can be temporary. Wait a minute or two and retry once. If sign-in fails again, ask the user to sign in to Antigravity again.";
const genericFailure = (code: number | string) =>
  `ACP request failed (${code}). Conversation retained; check ACP authentication and availability.`;

it.each([
  { method: "session/load", code: -32002, expected: AGY_CONVERSATION_GONE },
  { method: "session/load", code: "-32002", expected: AGY_CONVERSATION_GONE },
  { method: "session/new", code: -32002, expected: genericFailure(-32002) },
  { method: "session/new", code: -32000, expected: signInFailure },
  { method: "session/load", code: -32000, expected: signInFailure },
  { method: "session/load", code: -32001, expected: genericFailure(-32001) },
  { method: "session/new", code: undefined, expected: genericFailure("protocol error") },
  { method: "session/new", code: { code: 1 }, expected: genericFailure("protocol error") },
])("sanitizes $method error with code $code", async ({ method, code, expected }) => {
  const fatal = vi.fn();
  const write = vi.fn();
  const client = new AgyAcpProtocol({ ...config, resume: method === "session/load" }, frame => {
    write(frame);
    if (frame.method === "initialize") client.receive(reply(frame.id, initialize));
    else if (frame.method === method) {
      client.receive({ jsonrpc: "2.0", id: frame.id, error: { code, message: "OAuth URL: https://auth.example.test/?code=private" } });
    }
  }, () => {}, fatal);
  try {
    await expect(client.start()).rejects.toEqual(new Error(expected));
    expect(write).toHaveBeenLastCalledWith(expect.objectContaining({
      method,
      ...(method === "session/load" ? { params: expect.objectContaining({ sessionId: config.sessionId }) } : {}),
    }));
    expect(fatal).toHaveBeenCalledExactlyOnceWith(new Error(expected));
  } finally {
    client.close();
  }
});

function pendingPrompt(worker = false, extraTools?: AgyConfig["extraTools"]) {
  let promptIssued!: (id: number) => void;
  const prompt = new Promise<number>(resolve => { promptIssued = resolve; });
  const write = vi.fn();
  const emit = vi.fn();
  const fatal = vi.fn();
  const client = new AgyAcpProtocol({ ...config, worker, extraTools }, frame => {
    write(frame);
    switch (frame.method) {
      case "initialize":
        client.receive(reply(frame.id, initialize));
        break;
      case "session/new":
        client.receive(reply(frame.id, { sessionId: config.sessionId }));
        break;
      case "session/set_config_option":
        client.receive(reply(frame.id, { configOptions: [{ id: "mode", currentValue: "default" }] }));
        break;
      case "session/prompt":
        promptIssued(frame.id);
        break;
    }
  }, emit, fatal);
  const turn = client.send("fixture message", "fixture-turn");
  return { client, prompt, turn, write, emit, fatal };
}

it.each([
  { worker: false, tool: false },
  { worker: true, tool: true },
])("finishes a long prompt without a deadline (worker=$worker, tool=$tool)", async ({ worker, tool }) => {
  vi.useFakeTimers();
  const { client, prompt, turn, emit, fatal } = pendingPrompt(worker);
  try {
    const id = await prompt;
    if (tool) {
      client.receive({ jsonrpc: "2.0", method: "session/update", params: { sessionId: config.sessionId,
        update: { sessionUpdate: "tool_call", toolCallId: "long-tool", status: "in_progress" } } });
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: "toolUse", id: "long-tool" }));
    }
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(fatal).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    client.receive(reply(id, { stopReason: "end_turn" }));
    await expect(turn).resolves.toBe(true);
  } finally {
    client.close();
    await turn;
    vi.useRealTimers();
  }
});

it("ends a pending prompt when ACP acknowledges manual cancellation", async () => {
  const { client, prompt, turn, write, emit } = pendingPrompt();
  try {
    const id = await prompt;
    client.interrupt();
    expect(write).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: config.sessionId } });
    client.receive(reply(id, { stopReason: "cancelled" }));
    await expect(turn).resolves.toBe(false);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: "result", how: "cancelled" }));
  } finally {
    client.close();
    await turn;
  }
});

it.each([
  { method: "initialize", ms: 60_000 },
  { method: "session/load", ms: 60_000 },
  { method: "session/set_config_option", ms: 30_000 },
])("keeps the $method deadline at $ms ms", async ({ method, ms }) => {
  vi.useFakeTimers();
  const fatal = vi.fn();
  let issued!: () => void;
  const pending = new Promise<void>(resolve => { issued = resolve; });
  const client = new AgyAcpProtocol({ ...config, resume: true }, frame => {
    if (frame.method === method) issued();
    else if (frame.method === "initialize") client.receive(reply(frame.id, initialize));
    else if (frame.method === "session/load") client.receive(reply(frame.id, { sessionId: config.sessionId }));
  }, () => {}, fatal);
  const started = client.start().catch(() => {});
  try {
    await pending;
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(fatal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fatal).toHaveBeenCalledOnce();
    await started;
  } finally {
    client.close();
    vi.useRealTimers();
  }
});

it.each(["answer", "close"] as const)("routes a same-ID permission request and defers its response until %s", async action => {
  const { client, prompt, turn, write, emit, fatal } = pendingPrompt();
  try {
    const id = await Promise.race([prompt, turn.then(() => { throw new Error("Turn ended before prompt"); })]);
    const requestId = `acp:${id}`;
    const writesBeforeRequest = write.mock.calls.length;
    client.receive({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId: config.sessionId,
        options: [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "deny" }],
        toolCall: { name: "fixture", title: "Fixture", kind: "execute", rawInput: {} },
      },
    });
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: "permission", requestId }));
    expect(write).toHaveBeenCalledTimes(writesBeforeRequest);
    expect(client.approving).toBe(true);
    if (action === "answer") {
      client.answer(requestId, true);
      expect(write).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
      client.receive(reply(id, { stopReason: "end_turn" }));
      await expect(turn).resolves.toBe(true);
    } else {
      client.close();
      expect(write).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
      expect(emit).toHaveBeenCalledWith({ kind: "permissionCancelled", requestId });
      await expect(turn).resolves.toBeUndefined();
    }
    expect(client.approving).toBe(false);
    expect(fatal).not.toHaveBeenCalled();
  } finally {
    client.close();
    await turn;
  }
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

it("skips whitespace-only stdout lines", async () => {
  const { stdout, child, head, client, exit } = attachStdout();
  const handled = client.start().catch(() => {});
  try {
    stdout.write("   \n\t \r\n");
    expect(head.retiring).toBe(false);
  } finally {
    child.emit("close", 0, null);
    await head.exited;
    await handled;
  }
  expect(exit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stderr: "" }));
});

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
  { label: "a valid reply one byte over the cap", line: () => {
    const frame = fullInitialize(limit + 1);
    expect(frame.length).toBe(limit + 1);
    expect(frame.toString("utf8").length).toBeLessThan(limit);
    return Buffer.concat([frame, Buffer.from("\n")]);
  }, reason: "ACP frame exceeds limit." },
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


it("opens the permission route only for a tab tool registered for this ACP session", async () => {
  const { client, prompt, turn, write } = pendingPrompt(true, [
    { name: "tab_read", description: "Read", inputSchema: {}, workers: true, effect: "read" },
    { name: "tab_write", description: "Write", inputSchema: {}, effect: "write" },
  ]);
  try {
    const id = await prompt;
    const ask = (request: number, name: string) => {
      client.receive({ jsonrpc: "2.0", method: "session/request_permission", id: request, params: {
        sessionId: config.sessionId, toolCall: { name, title: "Run mcp_botling_tab_read", toolCallId: String(request) },
        options: [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "deny" }],
      } });
    };
    ask(301, "mcp_botling_tab_read");
    ask(302, "mcp_botling_tab_write");
    ask(303, "mcp_botling_tab_unknown");
    for (const [request, optionId] of [[301, "allow"], [302, "deny"], [303, "deny"]] as const) {
      expect(write).toHaveBeenCalledWith(reply(request, { outcome: { outcome: "selected", optionId } }));
    }
    client.receive(reply(id, { stopReason: "end_turn" }));
    await turn;
  } finally { client.close(); }
});

it("app_wait on ACP 1.5 follows run_command: a card, except in a full-permission turn", async () => {
  for (const full of [false, true]) {
    const { client, prompt, turn, write, emit } = pendingPrompt(true);
    try {
      await prompt;
      Object.assign(client, { acpVersion: "1.5", mode: full ? "yolo" : "default" });
      client.receive({ jsonrpc: "2.0", method: "session/request_permission", id: 401, params: {
        sessionId: config.sessionId, toolCall: { name: "mcp_botling_app_wait", title: "Run mcp_botling_app_wait", toolCallId: "w" },
        options: [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "deny" }],
      } });
      const card = expect.objectContaining({ kind: "permission", requestId: "acp:401" });
      if (full) {
        expect(write).toHaveBeenCalledWith({ jsonrpc: "2.0", id: 401, result: { outcome: { outcome: "selected", optionId: "allow" } } });
        expect(emit).not.toHaveBeenCalledWith(card);
      } else expect(emit).toHaveBeenCalledWith(card);
    } finally {
      client.close();
      await turn.catch(() => {});
    }
  }
});
