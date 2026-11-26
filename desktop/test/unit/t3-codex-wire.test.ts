import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CodexThreads } from "../../src/core/agent/codex-head";
import { isolatedGitOwners } from "../../src/core/agent/codex-types";
import { isolatedGitOwnership } from "../../src/core/agent/isolated-git";
import { UnifiedMcpAggregator } from "../../src/core/agent/mcp-aggregator";
import type { T3ProviderEvent } from "../../src/core/agent/t3-bridge/agy-events";
import { openCodexHeadTransport, openCodexWorkerTransport } from "../../src/core/agent/t3-bridge/codex-wiring";
import { T3BridgeRuntime } from "../../src/core/agent/t3-bridge/runtime";
import { groupAlive } from "../../src/core/process/kill-tree";
import type { WorkerLedgerRecord } from "../../src/core/worker-core";
import { alive, tempDir, until } from "../helpers";

const fixture = join(__dirname, "../fixtures/t3-codex-wire.mjs");
const nativeThreadId = "ce3bed06-708b-4e13-9e37-f809bacb9c0e";
const terminal = (events: T3ProviderEvent[], ordinal: number) =>
  until(() => events.find(event => event.type === "turn.terminal" && event.runOrdinal === ordinal), { what: `Codex turn ${ordinal} terminal` });

async function wire(cwd: string, mode: string, options: { command?: string; scope?: "worker"; descendant?: boolean } = {}) {
  const runtime = new T3BridgeRuntime({ stateDir: join(cwd, "state") });
  const aggregator = new UnifiedMcpAggregator();
  const events: T3ProviderEvent[] = [];
  const failures: string[] = [];
  const pids: number[] = [];
  await aggregator.start();
  const register = () => aggregator.registerSession({
    scope: options.scope ?? "head", cwd,
    builtInTools: options.scope === "worker" ? [] : [{
      name: "app_routines", description: "Read a synthetic fixture result.", inputSchema: { type: "object" },
    }],
    async onBuiltInToolCall() { return "Codex fixture result."; },
  });
  const input = async () => ({
    command: process.execPath, prefixArgs: [fixture], cwd, codexHome: cwd, model: "gpt-6-luna",
    environment: { T3_CODEX_WIRE_MODE: mode, T3_CODEX_WIRE_COMMAND: options.command, T3_CODEX_WIRE_DESCENDANT: options.descendant ? "1" : undefined },
    instructions: "Fixture instructions.", mcpSession: await register(),
    onEvent: (event: T3ProviderEvent) => events.push(event), onProcessPid: (pid: number) => pids.push(pid),
    onTransportFailure: (reason: string) => failures.push(reason),
  });
  const close = async () => {
    await Promise.all([runtime.dispose(), aggregator.close()]);
    rmSync(cwd, { force: true, recursive: true });
  };
  return { runtime, input, events, failures, pids, close };
}

function workerRecord(): WorkerLedgerRecord {
  return {
    v: 3, id: randomUUID(), engine: "codex", adapter: "codex-thread", name: "Fixture", instructions: "Fixture",
    type: null, ownerSessionId: randomUUID(), run: 1, status: "running",
    report: { state: "none", text: null, status: null, attempts: 0 },
    conversationId: nativeThreadId, processes: [], createdAt: 0, runStartedAt: 0, endedAt: null, engineData: {},
  };
}

async function pendingApproval(events: T3ProviderEvent[], kind: string) {
  const pending = await until(() => {
    const request = events.find(event => event.type === "runtime_request.updated"
      && event.runtimeRequest?.status === "pending" && event.runtimeRequest.kind === kind)?.runtimeRequest;
    return request?.id || undefined;
  }, { what: `pending ${kind} approval` });
  return pending;
}

it("answers a native file-read request for this turn exactly once and lets the turn finish", async () => {
  const cwd = tempDir("t3-codex-read");
  const peer = await wire(cwd, "file-read");
  try {
    const session = await peer.runtime.openCodexSession(await peer.input());
    await session.startTurn("Run the fixture.", randomUUID());
    await expect(session.steer("Steer the fixture.", randomUUID())).resolves.toBe(true);
    const id = await pendingApproval(peer.events, "file-read");
    await expect(session.answer(id, true)).resolves.toBe(true);
    await expect(session.answer(id, true)).resolves.toBe(false);
    expect((await terminal(peer.events, 1)).status).toBe("completed");
  } finally {
    await peer.close();
  }
});

it.each(["stale-start", "stale-steer", "stale-answer"] as const)("refuses Worker authority that expires during %s", async mode => {
  const cwd = tempDir("t3-codex-stale");
  const peer = await wire(cwd, mode, { scope: "worker" });
  const record = workerRecord();
  let live = true;
  let duringAnswer = false;
  try {
    const session = await openCodexWorkerTransport(peer.runtime, await peer.input(), { autoMode: false, bypassPermissions: true }, {
      taskId: record.id, number: record.run,
      current() {
        const current = live ? record : undefined;
        if (duringAnswer) live = false;
        return current;
      },
      records: () => [record],
    });
    const start = session.startTurn("Run the fixture.", randomUUID());
    if (mode === "stale-start") {
      const rejected = expect(start).rejects.toThrow();
      await until(() => existsSync(join(cwd, "turn-config-seen")), { what: "worker native start preflight" });
      record.run++;
      writeFileSync(join(cwd, "turn-config-release"), "", { flag: "wx" });
      await rejected;
      expect(existsSync(join(cwd, "unexpected-start"))).toBe(false);
    } else if (mode === "stale-steer") {
      await until(() => existsSync(join(cwd, "native-turn-start-seen")), { what: "worker native turn request" });
      const steering = session.steer("Steer the fixture.", randomUUID());
      record.status = "stopped";
      writeFileSync(join(cwd, "native-turn-start-release"), "", { flag: "wx" });
      await start;
      await expect(steering).resolves.toBe(false);
      expect(existsSync(join(cwd, "unexpected-steer"))).toBe(false);
      await expect(session.interrupt()).resolves.toBe(true);
      expect((await terminal(peer.events, 1)).status).toBe("interrupted");
    } else {
      await start;
      await session.steer("Steer the fixture.", randomUUID());
      const id = await pendingApproval(peer.events, "command");
      duringAnswer = true;
      await expect(session.answer(id, true)).resolves.toBe(false);
      expect((await terminal(peer.events, 1)).status).toBe("completed");
      await expect(session.answer(id, true)).resolves.toBe(false);
    }
    await expect(session.startTurn("Run the fixture.", randomUUID())).rejects.toThrow();
    await expect(session.steer("Steer the fixture.", randomUUID())).resolves.toBe(false);
  } finally {
    await peer.close();
  }
});

it.each(["/goal Fixture objective", "/goal clear"])("refuses %s after the Worker run expires during native goal read", async command => {
  const cwd = tempDir("t3-codex-stale-goal");
  const peer = await wire(cwd, "stale-goal", { scope: "worker" });
  const record = workerRecord();
  try {
    const session = await openCodexWorkerTransport(peer.runtime, await peer.input(), { autoMode: false, bypassPermissions: true }, {
      taskId: record.id, number: record.run, current: () => record, records: () => [record],
    });
    const rejected = expect(session.startTurn(command, randomUUID())).rejects.toThrow();
    await until(() => existsSync(join(cwd, "goal-read-seen")), { what: "native goal read held" });
    record.run++;
    writeFileSync(join(cwd, "goal-read-release"), "", { flag: "wx" });
    await rejected;
    expect(existsSync(join(cwd, "unexpected-goal-write"))).toBe(false);
    expect(alive(peer.pids[0])).toBe(true);
  } finally {
    await peer.close();
  }
});

it.each(["goal-stop", "goal-stop-no-reply", "goal-stop-orphan"])("interrupts a revoked Worker even when goal pause never answers (%s)", async mode => {
  const cwd = tempDir("t3-codex-goal-stop");
  const peer = await wire(cwd, mode, { scope: "worker" });
  const record = workerRecord();
  try {
    const session = await openCodexWorkerTransport(peer.runtime, await peer.input(), { autoMode: false, bypassPermissions: true }, {
      taskId: record.id, number: record.run, current: () => record, records: () => [record],
    });
    await session.startTurn("/goal Fixture objective", randomUUID());
    record.status = "stopped";
    const stopping = session.interrupt();
    expect(session.interrupt()).toBe(stopping);
    const outcome = stopping.then(value => ({ value }), error => ({ error }));
    await until(() => existsSync(join(cwd, "goal-pause-seen")), { what: "native goal pause sent" });
    const original = join(cwd, "goal-interrupt-seen");
    await until(() => existsSync(original), { timeout: 3_000, what: "native interrupt after goal pause" });
    expect(readFileSync(original, "utf8")).toBe("fixture-turn-1");
    expect(await outcome).toEqual({ value: true });
    if (mode === "goal-stop-orphan") {
      await until(() => existsSync(join(cwd, "follow-on-pause-seen")), { what: "orphan follow-on pause sent" });
      const followOn = join(cwd, "follow-on-interrupt-seen");
      await until(() => existsSync(followOn), { timeout: 3_000, what: "orphan follow-on native interrupt after its pause" });
      expect(readFileSync(followOn, "utf8")).toBe("fixture-goal-follow-on");
    }
    expect((await terminal(peer.events, 1)).status).toBe("interrupted");
    expect(alive(peer.pids[0])).toBe(true);
  } finally {
    await peer.close();
  }
}, 10_000);

it("opens a Codex V2 thread with scoped HTTP MCP and reaps the app-server", async () => {
  const cwd = tempDir("t3-codex");
  const codexHome = join(cwd, "profile");
  mkdirSync(codexHome);
  const aggregator = new UnifiedMcpAggregator();
  const runtime = new T3BridgeRuntime({ stateDir: join(cwd, "state") });
  const events: T3ProviderEvent[] = [];
  let calls = 0;
  let pid = -1;
  try {
    await aggregator.start();
    const mcp = await aggregator.registerSession({
      scope: "head", cwd,
      builtInTools: [{ name: "app_routines", description: "Read a synthetic fixture result.", inputSchema: { type: "object" } }],
      async onBuiltInToolCall(name, _args, context) {
        expect(name).toBe("app_routines");
        expect(context.scope).toBe("head");
        calls++;
        return "Codex fixture result.";
      },
    });
    const session = await runtime.openCodexSession({
      command: process.execPath, prefixArgs: [fixture], environment: {}, cwd, codexHome, model: "gpt-6-luna",
      instructions: "Fixture instructions.",
      mcpSession: mcp,
      onEvent: event => events.push(event), onProcessPid: started => { pid = started; },
    });
    expect(session.nativeThreadId).toBe(nativeThreadId);
    expect(pid).toBeGreaterThan(0);
    expect(alive(pid)).toBe(true);
    await session.startTurn("Run the fixture.", randomUUID());
    const end = await until(() => events.find(event => event.type === "turn.terminal"), { what: "Codex terminal event" });
    expect(end.status).toBe("completed");
    expect(events.some(event => event.message?.text === "Codex fixture result.")).toBe(true);
    expect(calls).toBe(1);
    const token = mcp.token;
    await runtime.dispose();
    await until(() => !alive(pid), { what: "Codex app-server exit" });
    expect(mcp.revoked).toBe(true);
    expect((await fetch(mcp.url, { method: "POST", headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    await expect(session.startTurn("Run the fixture.", randomUUID())).rejects.toThrow("Codex transport is closed.");
  } finally {
    await Promise.all([runtime.dispose(), aggregator.close()]);
    rmSync(cwd, { force: true, recursive: true });
  }
});

it.each(["hold-initialize", "empty-thread-id", "unsafe-posture"])("reaps the Codex app-server when opening fails (%s)", async (mode) => {
  const cwd = tempDir("t3-codex-opening");
  const runtime = new T3BridgeRuntime({ stateDir: join(cwd, "state") });
  const aggregator = new UnifiedMcpAggregator();
  let disposal: Promise<void> | undefined;
  let pid = -1;
  try {
    await aggregator.start();
    const mcp = await aggregator.registerSession({ scope: "head", cwd, builtInTools: [], async onBuiltInToolCall() {} });
    const opening = runtime.openCodexSession({
      command: process.execPath, prefixArgs: [fixture], environment: { T3_CODEX_WIRE_MODE: mode }, cwd,
      codexHome: cwd, model: "gpt-6-luna", instructions: "Fixture instructions.",
      mcpSession: mcp,
      onEvent() {},
      onProcessPid(started) {
        pid = started;
      },
    });
    if (mode === "hold-initialize") {
      const rejected = expect(opening).rejects.toThrow();
      await until(() => existsSync(join(cwd, "initialize-seen")), { what: "native initialize received" });
      disposal = runtime.dispose();
      await rejected;
      expect(disposal).toBeDefined();
      expect(runtime.dispose()).toBe(disposal);
      await disposal;
    } else if (mode === "empty-thread-id") {
      await expect(opening).rejects.toThrow("Codex returned an invalid thread identity.");
    } else {
      await expect(opening).rejects.toMatchObject({
        cause: expect.objectContaining({ message: "Codex did not confirm the requested thread permissions." }),
      });
    }
    expect(pid).toBeGreaterThan(0);
    expect(alive(pid)).toBe(false);
    expect(mcp.revoked).toBe(true);
  } finally {
    await Promise.all([runtime.dispose(), aggregator.close()]);
    rmSync(cwd, { force: true, recursive: true });
  }
});

it("steers and interrupts a head turn, then reuses and resumes the exact stored native thread", async () => {
  const cwd = tempDir("t3-codex-head");
  const head = await wire(cwd, "interactive");
  const state = { sessionId: randomUUID(), resume: false, threads: new CodexThreads(join(cwd, "threads")) };
  try {
    const session = await openCodexHeadTransport(head.runtime, await head.input(), state);
    expect(state.threads.thread(state.sessionId)).toBe(nativeThreadId);
    const starting = session.startTurn("Run the fixture.", randomUUID());
    await expect(session.steer("Steer the fixture.", randomUUID())).resolves.toBe(true);
    await starting;
    const stopping = session.interrupt();
    expect(session.interrupt()).toBe(stopping);
    await expect(stopping).resolves.toBe(true);
    expect((await terminal(head.events, 1)).status).toBe("interrupted");
    expect(alive(head.pids[0])).toBe(true);
    await expect(session.steer("Steer the fixture.", randomUUID())).resolves.toBe(false);
    await expect(session.interrupt()).resolves.toBe(false);
    await session.startTurn("Run the fixture.", randomUUID());
    expect((await terminal(head.events, 2)).status).toBe("completed");
    await session.close();
    const resumed = await openCodexHeadTransport(head.runtime, await head.input(), { ...state, resume: true });
    expect(resumed.nativeThreadId).toBe(nativeThreadId);
    expect(head.pids[0]).not.toBe(head.pids[1]);
    expect(state.threads.thread(state.sessionId)).toBe(nativeThreadId);
  } finally {
    await head.close();
  }
});

it("delivers the configured auto reviewer policy without opening the head shell", async () => {
  const cwd = tempDir("t3-codex-auto");
  const head = await wire(cwd, "auto");
  try {
    const session = await openCodexHeadTransport(head.runtime, await head.input(), {
      sessionId: randomUUID(), resume: false, threads: new CodexThreads(join(cwd, "threads")),
      policy: { autoMode: true, bypassPermissions: false },
    });
    await session.startTurn("Run the fixture.", randomUUID());
    expect((await terminal(head.events, 1)).status).toBe("completed");
  } finally {
    await head.close();
  }
});

it("allows the caller to route an explicitly declined steer to the next turn", async () => {
  const cwd = tempDir("t3-codex-late-steer");
  const head = await wire(cwd, "late-steer");
  try {
    const session = await head.runtime.openCodexSession(await head.input());
    await session.startTurn("Run the fixture.", randomUUID());
    const messageId = randomUUID();
    await expect(session.steer("Steer the fixture.", messageId)).resolves.toBe(false);
    expect((await terminal(head.events, 1)).status).toBe("completed");
    await session.startTurn("Steer the fixture.", messageId);
    expect((await terminal(head.events, 2)).status).toBe("completed");
    expect(head.pids).toHaveLength(1);
  } finally {
    await head.close();
  }
});

it("adopts the exact native restart evidence without replaying a saved prompt", async () => {
  const cwd = tempDir("t3-codex-restart");
  const head = await wire(cwd, "restart");
  try {
    const state = { sessionId: randomUUID(), resume: true, threads: new CodexThreads(join(cwd, "threads")) };
    state.threads.save(nativeThreadId, state.sessionId);
    const session = await openCodexHeadTransport(head.runtime, await head.input(), state);
    await expect(session.verifyRestart("saved-turn")).resolves.toEqual({
      state: "completed", said: [{ phase: "final_answer", text: "Saved result." }],
    });
    await expect(session.verifyRestart("unrelated-turn")).resolves.toEqual({ state: "unconfirmed" });
    expect(head.events.some(event => event.type === "provider_turn.updated")).toBe(false);
  } finally {
    await head.close();
  }
});

it.each(["missing", "wrong-resume"])("preserves the saved head mapping on failed resume (%s)", async mode => {
  const cwd = tempDir("t3-codex-resume");
  const head = await wire(cwd, mode);
  const state = { sessionId: randomUUID(), resume: true, threads: new CodexThreads(join(cwd, "threads")) };
  try {
    const input = await head.input();
    if (mode === "wrong-resume") state.threads.save(nativeThreadId, state.sessionId);
    await expect(openCodexHeadTransport(head.runtime, input, state)).rejects.toThrow(
      mode === "missing" ? "Saved Codex thread is unavailable." : "Codex resumed a different thread.",
    );
    expect(state.threads.thread(state.sessionId)).toBe(mode === "missing" ? null : nativeThreadId);
    expect(input.mcpSession.revoked).toBe(true);
  } finally {
    await head.close();
  }
});

// This fixture checks a real POSIX process group plus a child's PID retained after leader exit.
it.skipIf(process.platform === "win32").each(["hold-initialize", "crash"])("reaps a Codex process and descendant on %s", async mode => {
  const cwd = tempDir("t3-codex-tree");
  const head = await wire(cwd, mode, { descendant: true });
  const abort = new AbortController();
  try {
    const input = await head.input();
    const opening = head.runtime.openCodexSession(input, abort.signal);
    const rejected = mode === "hold-initialize" ? expect(opening).rejects.toThrow() : undefined;
    const descendant = await until(() => {
      const path = join(cwd, "descendant-pid");
      return existsSync(path) ? Number(readFileSync(path, "utf8")) : undefined;
    }, { what: "Codex descendant registered" });
    expect(alive(descendant)).toBe(true);
    if (mode === "hold-initialize") {
      await until(() => existsSync(join(cwd, "initialize-seen")), { what: "native initialize received" });
      abort.abort();
      await rejected;
    } else {
      const session = await opening;
      await session.startTurn("Run the fixture.", randomUUID());
      await expect(session.steer("Steer the fixture.", randomUUID())).rejects.toThrow();
      expect(await terminal(head.events, 1)).toMatchObject({ status: "failed", threadDisposition: "retired" });
      await until(() => head.failures[0], { what: "Codex transport retirement" });
      expect(head.failures).toEqual(["Codex app-server connection ended."]);
      await expect(session.startTurn("Run the fixture.", randomUUID())).rejects.toThrow("Codex transport is closed.");
    }
    expect(input.mcpSession.revoked).toBe(true);
    expect(alive(head.pids[0])).toBe(false);
    expect(alive(descendant)).toBe(false);
    expect(groupAlive(head.pids[0])).toBe(false);
  } finally {
    abort.abort();
    await head.close();
  }
});

it.skipIf(process.platform !== "darwin")("uses the worker's current isolated_git grant, exact thread resume, and one-off native decisions", async () => {
  const cwd = realpathSync.native(mkdtempSync("/private/tmp/botling-2x-codex-v2-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  writeFileSync(join(cwd, "owned.txt"), "fixture\n");
  git("add", "--", "owned.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "initial");
  const worktree = `${cwd}-worker`;
  const grant = isolatedGitOwnership({
    implementationAuthorized: true, repo: cwd, worktree, branch: "bot/wire-fixture",
    baseCommit: git("rev-parse", "HEAD"), files: ["owned.txt"],
  }, cwd);
  if (!grant) throw new Error("Fixture ownership refused.");
  const command = `git worktree add -b ${grant.branch} ${grant.worktree} ${grant.baseCommit}`;
  const worker = await wire(cwd, "worker", { command, scope: "worker" });
  const headCwd = join(cwd, "head");
  mkdirSync(headCwd);
  const head = await wire(headCwd, "interactive");
  const record = workerRecord();
  record.engineData.isolatedGit = grant;
  isolatedGitOwners.set(worktree, record.id);
  try {
    const session = await openCodexWorkerTransport(worker.runtime, await worker.input(), { autoMode: false, bypassPermissions: true }, {
      taskId: record.id, number: record.run, current: () => record, records: () => [record],
    });
    expect(session.nativeThreadId).toBe(nativeThreadId);
    const headSession = await openCodexHeadTransport(head.runtime, await head.input(), {
      sessionId: record.ownerSessionId, resume: false, threads: new CodexThreads(join(headCwd, "threads")),
    });
    await headSession.startTurn("Run the fixture.", randomUUID());
    await session.startTurn("Run the fixture.", randomUUID());
    await expect(headSession.interrupt()).resolves.toBe(true);
    expect(alive(worker.pids[0])).toBe(true);
    expect(worker.events.some(event => event.type === "turn.terminal")).toBe(false);
    await expect(session.steer("Steer the fixture.", randomUUID())).resolves.toBe(true);
    const pending = await until(() => worker.events.find(event => event.type === "runtime_request.updated"
      && event.runtimeRequest?.status === "pending"), { what: "manual Codex command approval" });
    expect(pending.runtimeRequest?.kind).toBe("command");
    expect(pending.runtimeRequest?.nativeRequestRef).toMatchObject({ nativeId: "manual" });
    const approvalId = pending.runtimeRequest?.id as string;
    await expect(session.answer(approvalId, false)).resolves.toBe(true);
    await expect(session.answer(approvalId, true)).resolves.toBe(false);
    expect((await terminal(worker.events, 1)).status).toBe("completed");
    expect(existsSync(worktree)).toBe(false);

    delete record.engineData.isolatedGit;
    await session.startTurn("Run the fixture.", randomUUID());
    await expect(session.steer("Steer the fixture.", randomUUID())).resolves.toBe(true);
    const secondApproval = await until(() => worker.events.find(event => event.type === "runtime_request.updated"
      && event.runtimeRequest?.id !== approvalId && event.runtimeRequest?.status === "pending"), { what: "live approval during Stop" });
    const secondId = secondApproval.runtimeRequest?.id as string;
    await expect(session.interrupt()).resolves.toBe(true);
    expect((await terminal(worker.events, 2)).status).toBe("interrupted");
    expect(worker.events.some(event => event.runtimeRequest?.id === secondId && event.runtimeRequest.status === "cancelled")).toBe(true);
    await expect(session.answer(secondId, true)).resolves.toBe(false);
    expect(alive(head.pids[0])).toBe(true);
  } finally {
    isolatedGitOwners.delete(worktree);
    await head.close();
    await worker.close();
  }
});
