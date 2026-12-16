// Exercise the scoped RPC and head promotion gates without a macOS ACP binary.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { AgyAcpHead } from "../../src/core/agent/agy-acp-head";
import { AgyAcpProtocol } from "../../src/core/agent/agy-acp-protocol";
import type { HeadExit } from "../../src/core/agent/head";
import { HeadEvents } from "../../src/core/bot/head-events";
import { BotHead } from "../../src/core/bot/head";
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
  // `call` takes `{ timeoutMs }` since fe042b625 (a bare number left the RPC with no deadline, so this test hung).
  const call = (client as unknown as { call(method: string, params: Frame, options?: { timeoutMs?: number }): Promise<Frame> }).call.bind(client);
  try {
    await expect(call("test/expire", {}, { timeoutMs: 1 })).rejects.toThrow("ACP test/expire timed out.");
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

function attach(head: AgyAcpHead, process: Omit<ManagedProcess, "child">, release: () => void) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  }) as unknown as ManagedProcess["child"];
  const managed = { ...process, child };
  const internal = head as unknown as {
    process: ManagedProcess;
    attachTransport(managed: ManagedProcess, releaseSignIn: () => void): void;
  };
  internal.process = managed;
  internal.attachTransport(managed, release);
  child.emit("spawn");
  return child;
}

it("holds the ACP exit gate after leader close until the process group is confirmed gone", async () => {
  let onFirstProbe!: () => void;
  const firstProbe = new Promise<void>((resolve) => { onFirstProbe = resolve; });
  const released = vi.fn();
  const replacement = vi.fn();
  const head = new AgyAcpHead({ ...config }, { onItem: () => {}, onExit: replacement });
  let gone = false;
  const child = attach(head, {
    pid: 100, gone: () => { onFirstProbe(); return gone; },
    terminate: async () => ({ killed: [100], forced: true, alive: !gone }),
  }, released);
  child.emit("exit", null, "SIGTERM");
  child.emit("close", null, "SIGTERM");
  await firstProbe;
  expect(head.running).toBe(true);
  expect(replacement).not.toHaveBeenCalled();
  expect(released).not.toHaveBeenCalled();
  gone = true;
  await vi.waitFor(() => expect(replacement).toHaveBeenCalledOnce());
  await head.exited;
  expect(head.running).toBe(false);
  expect(released).toHaveBeenCalledOnce();
});

it.each([
  { label: "live group with no close event", probe: () => false, close: false, alive: true },
  { label: "throwing probe", probe: () => { throw new Error("EIO"); }, close: true, alive: false },
  { label: "undefined probe despite successful terminate", probe: () => undefined, close: true, alive: false },
  { label: "undefined probe and terminate reports alive", probe: () => undefined, close: true, alive: true },
])("reports group unconfirmed by its deadline for $label", async ({ probe, close, alive }) => {
  vi.useFakeTimers();
  try {
    let confirmed = false;
    const released = vi.fn();
    const onExit = vi.fn();
    const forget = vi.fn();
    const startReplacement = vi.fn(() => { throw new Error("replacement reached"); });
    // `profile`: ensureHead refuses a broken Workflow bot's head (b14000913); this one is neither.
    const ctx = { requireEngineRoute() {}, owner: { engine: "agy" }, profile: {}, options: { ledger: { forget } } };
    // Use real exit handlers up to the ledger boundary. The old head is detached
    // when its transport reaches terminal state, just as after a normal exit.
    // `headRun` is the bot's BotHead, as in `Bot`: onExit takes its idle-sleep mark (`takeSlept`, dc19ed398).
    const events = new HeadEvents({ head: null, drained() {}, get headRun() { return bot; } } as never, ctx as never);
    const bot = new BotHead({
      settings: { applySleepingSwitch: startReplacement },
      onExit(head: AgyAcpHead, exit: HeadExit) { events.onExit(head, exit); bot.detach(); onExit(exit); },
    } as never, ctx as never);
    const head = new AgyAcpHead({ ...config }, { onItem: () => {}, onExit: (exit) => {
      (bot as unknown as { onExit(head: AgyAcpHead, exit: HeadExit): void }).onExit(head, exit);
    } });
    bot.attach(head);
    const child = attach(head, {
      pid: 100, gone: (() => confirmed ? true : probe()) as ManagedProcess["gone"],
      terminate: async () => ({ killed: [100], forced: true, alive }),
    }, released);

    if (close) {
      child.emit("exit", null, "SIGTERM");
      child.emit("close", null, "SIGTERM");
    } else head.finish(); // A stuck leader may emit neither event.
    await vi.advanceTimersByTimeAsync(3_999);
    expect(onExit).not.toHaveBeenCalled();
    expect(() => bot.ensureHead()).toThrow("ACP is stopping");
    await vi.advanceTimersByTimeAsync(1);
    expect(onExit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      code: 1, expected: false, silent: false, groupUnconfirmed: true, stderr: expect.stringContaining("group unconfirmed"),
    }));
    await head.exited;
    expect(head.running).toBe(false);
    expect(released).toHaveBeenCalledOnce();
    expect(forget).not.toHaveBeenCalled();
    expect(() => bot.ensureHead()).toThrow("group unconfirmed");
    expect(startReplacement).not.toHaveBeenCalled();
    confirmed = true;
    expect(() => bot.ensureHead()).toThrow("replacement reached");
    expect(forget).toHaveBeenCalledExactlyOnceWith(100);
  } finally { vi.useRealTimers(); }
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
