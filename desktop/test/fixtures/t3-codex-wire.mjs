// Minimal app-server peer for the vendored Codex V2 adapter. It never executes commands.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";

const mode = process.env.T3_CODEX_WIRE_MODE;
const threadId = mode === "empty-thread-id" ? "" : "ce3bed06-708b-4e13-9e37-f809bacb9c0e";
const model = "gpt-6-luna";
const cwd = process.cwd();
const orphanGoal = mode === "goal-stop-orphan";
const goalStop = orphanGoal || mode === "goal-stop" || mode === "goal-stop-no-reply";
const followOnTurnId = "fixture-goal-follow-on";
const worker = mode === "worker" || goalStop || mode?.startsWith("stale-");
const auto = mode === "auto";
const approvalPolicy = worker ? "never" : auto ? "on-request" : "untrusted";
const approvalsReviewer = auto ? "auto_review" : "user";
const sandbox = { type: worker ? "dangerFullAccess" : auto ? "workspaceWrite" : "readOnly" };
const thread = {
  id: threadId, sessionId: threadId, preview: "", ephemeral: false, modelProvider: "openai", model,
  createdAt: 1, updatedAt: 1, status: { type: "idle" }, path: null, cwd, cliVersion: "0.156.1",
  source: "vscode", turns: [], projectId: null, forkedFromId: null, parentThreadId: null, name: null,
};
let turns = 0;
let turn;
let server;
let goal;
const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");
async function gate(name) {
  writeFileSync(join(cwd, `${name}-seen`), "", { flag: "wx" });
  const deadline = Date.now() + 5_000;
  while (!existsSync(join(cwd, `${name}-release`))) {
    assert.ok(Date.now() < deadline, `Timed out waiting on ${name}`);
    await setTimeout(10);
  }
}
if (process.env.T3_CODEX_WIRE_DESCENDANT === "1") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  writeFileSync(join(cwd, "descendant-pid"), String(child.pid), { flag: "wx" });
}
function finish(status, item) {
  send({ method: "turn/completed", params: {
    threadId, turn: { ...turn, items: item ? [item] : [], itemsView: "summary", status, completedAt: 2, durationMs: 1_000 },
  } });
}
function requestApproval(id, command, overrides = {}) {
  send({ id, method: "item/commandExecution/requestApproval", params: {
    threadId, turnId: turn.id, itemId: id, environmentId: "local", command, cwd, startedAtMs: 1, ...overrides,
  } });
}

assert.equal(process.argv[2], "app-server");
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params, result } = JSON.parse(line);
  if (method === undefined) {
    if (id === "accept-once") {
      assert.deepEqual(result, { decision: "accept" });
      requestApproval("wrong-turn", process.env.T3_CODEX_WIRE_COMMAND, { turnId: "stale-turn" });
    } else if (id === "wrong-turn") {
      assert.deepEqual(result, { decision: "decline" });
      requestApproval("wrong-thread", process.env.T3_CODEX_WIRE_COMMAND, { threadId: "other-thread" });
    } else if (id === "wrong-thread") {
      assert.deepEqual(result, { decision: "decline" });
      requestApproval("manual", "echo manual approval");
    } else if (id === "manual") {
      assert.deepEqual(result, { decision: "decline" });
      finish("completed");
    } else if (id === "stop-pending") {
      assert.deepEqual(result, { decision: "decline" });
    } else if (id === "file-read") {
      assert.deepEqual(result, { permissions: { fileSystem: { read: [join(cwd, "read-me")] } }, scope: "turn" });
      finish("completed");
    } else if (id === "stale-answer") {
      assert.deepEqual(result, { decision: "decline" });
      finish("completed");
    } else {
      assert.fail("Unexpected response in the Codex wire fixture.");
    }
    continue;
  }
  if (method === "initialize") {
    if (mode === "hold-initialize") {
      writeFileSync(join(cwd, "initialize-seen"), "", { flag: "wx" });
      continue;
    }
    send({ id, result: { userAgent: "fixture/0.156.1", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: process.platform } });
  } else if (method === "initialized") {
    continue;
  } else if (method === "config/read") {
    if (mode === "stale-start" && server) await gate("turn-config");
    send({ id, result: { config: {}, origins: {} } });
  } else if (method === "thread/start" || method === "thread/resume") {
    assert.equal(params.approvalPolicy, approvalPolicy);
    assert.equal(params.approvalsReviewer, approvalsReviewer);
    assert.equal(params.sandbox, worker ? "danger-full-access" : auto ? "workspace-write" : "read-only");
    if (method === "thread/resume") assert.equal(params.threadId, threadId);
    assert.equal(Object.hasOwn(params, "dynamicTools"), false);
    assert.deepEqual(Object.keys(params.config).filter(key => key.startsWith("mcp_servers.")), ["mcp_servers.botling"]);
    assert.equal(params.config["features.multi_agent"], false);
    assert.equal(params.config["features.shell_tool"], worker ? undefined : false);
    if (auto) assert.match(params.config["auto_review.extra_policy"], /Botling critical risk \(block\)/);
    assert.equal(params.developerInstructions, "Fixture instructions.");
    server = params.config["mcp_servers.botling"];
    assert.equal(new URL(server.url).hostname, "127.0.0.1");
    send({ id, result: {
      thread: method === "thread/resume" && mode === "wrong-resume" ? { ...thread, id: "replacement" } : thread,
      model, modelProvider: "openai", serviceTier: null, cwd, runtimeWorkspaceRoots: [cwd],
      instructionSources: [], approvalPolicy: mode === "unsafe-posture" ? "never" : approvalPolicy, approvalsReviewer,
      sandbox: mode === "unsafe-posture" ? { type: "dangerFullAccess" } : sandbox,
      activePermissionProfile: { id: ":workspace", extends: null }, reasoningEffort: null,
      multiAgentMode: "explicitRequestOnly", disabledPluginIds: [],
    } });
  } else if (method === "thread/goal/get") {
    assert.ok(mode === "stale-goal" || goalStop);
    assert.equal(params.threadId, threadId);
    if (mode === "stale-goal") await gate("goal-read");
    send({ id, result: { goal: goal ?? null } });
  } else if (method === "thread/goal/set" || method === "thread/goal/clear") {
    assert.equal(params.threadId, threadId);
    if (mode === "stale-goal") {
      writeFileSync(join(cwd, "unexpected-goal-write"), method, { flag: "wx" });
      send({ id, error: { code: -32603, message: "Stale native goal mutation reached the fixture." } });
      continue;
    }
    assert.ok(goalStop);
    assert.equal(method, "thread/goal/set");
    if (!goal) assert.deepEqual(params, { threadId, objective: "Fixture objective", status: "paused" });
    if (goal?.status === "paused") assert.deepEqual(params, { threadId, status: "active" });
    if (goal?.status === "active") {
      assert.deepEqual(params, { threadId, status: "paused" });
      const seen = turn?.id === followOnTurnId ? "follow-on-pause-seen" : "goal-pause-seen";
      writeFileSync(join(cwd, seen), "", { flag: "wx" });
      if (orphanGoal || mode === "goal-stop-no-reply") continue;
    }
    goal = { threadId, objective: "Fixture objective", status: params.status, createdAt: 1, updatedAt: 2, timeUsedSeconds: 0, tokensUsed: 0 };
    send({ id, result: { goal } });
  } else if (method === "thread/name/set") {
    send({ id, result: {} });
  } else if (method === "thread/read") {
    assert.equal(mode, "restart");
    assert.equal(params.threadId, threadId);
    assert.equal(params.includeTurns, true);
    send({ id, result: { thread: { ...thread, turns: [{
      id: "saved-turn", itemsView: "summary", status: "completed", error: null, startedAt: 1, completedAt: 2, durationMs: 1_000,
      items: [{ id: "saved-message", type: "agentMessage", phase: "final_answer", text: "Saved result." }],
    }] } } });
  } else if (method === "turn/start") {
    if (mode === "stale-start") writeFileSync(join(cwd, "unexpected-start"), "");
    assert.notEqual(mode, "restart");
    assert.equal(params.threadId, threadId);
    assert.equal(params.approvalPolicy, approvalPolicy);
    assert.equal(params.approvalsReviewer, approvalsReviewer);
    assert.equal(params.sandboxPolicy?.type, sandbox.type);
    if (goalStop) assert.equal(goal?.status, "paused");
    else assert.equal(params.input[0]?.text, mode === "late-steer" && turns === 1 ? "Steer the fixture." : "Run the fixture.");
    turn = { id: `fixture-turn-${++turns}`, items: [], itemsView: "notLoaded", status: "inProgress",
      error: null, startedAt: 1, completedAt: null, durationMs: null };
    const turnId = turn.id;
    if (mode === "stale-steer") await gate("native-turn-start");
    send({ id, result: { turn } });
    send({ method: "turn/started", params: { threadId, turn } });
    if ((["interactive", "late-steer"].includes(mode) && turns === 1) || mode === "crash" || mode === "file-read" || worker) continue;
    const response = await fetch(server.url, {
      method: "POST", headers: { ...server.http_headers, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "app_routines", arguments: {} } }),
    });
    assert.equal(response.status, 200);
    const text = (await response.json()).result.content[0].text;
    const item = { type: "agentMessage", id: "fixture-message", text, phase: "final_answer", memoryCitation: null, delivery: null, questions: null };
    send({ method: "item/started", params: { item: { ...item, text: "" }, threadId, turnId, startedAtMs: 1 } });
    send({ method: "item/completed", params: { item, threadId, turnId, completedAtMs: 2 } });
    finish("completed", item);
  } else if (method === "turn/steer") {
    if (mode === "stale-steer") writeFileSync(join(cwd, "unexpected-steer"), "");
    assert.equal(params.threadId, threadId);
    assert.equal(params.expectedTurnId, turn.id);
    assert.equal(params.input[0]?.text, "Steer the fixture.");
    if (mode === "crash") process.exit(41);
    if (mode === "late-steer") {
      finish("completed");
      send({ id, error: { code: -32600, message: "No active turn to steer" } });
      continue;
    }
    send({ id, result: { turnId: turn.id } });
    if (mode === "worker" && turns === 1) requestApproval("accept-once", process.env.T3_CODEX_WIRE_COMMAND);
    if (mode === "worker" && turns === 2) requestApproval("stop-pending", process.env.T3_CODEX_WIRE_COMMAND);
    if (mode === "stale-answer") requestApproval("stale-answer", "echo manual approval");
    if (mode === "file-read") {
      send({ id: "file-read", method: "item/permissions/requestApproval", params: {
        threadId, turnId: turn.id, itemId: "file-read", environmentId: "local", cwd, startedAtMs: 1,
        permissions: { fileSystem: { read: [join(cwd, "read-me")] } }, reason: "Read fixture file",
      } });
    }
  } else if (method === "turn/interrupt") {
    if (goalStop) {
      const seen = turn.id === followOnTurnId ? "follow-on-interrupt-seen" : "goal-interrupt-seen";
      writeFileSync(join(cwd, seen), params.turnId, { flag: "wx" });
    }
    assert.equal(params.threadId, threadId);
    assert.equal(params.turnId, turn.id);
    send({ id, result: {} });
    finish("interrupted");
    if (orphanGoal && turn.id !== followOnTurnId) {
      turn = { ...turn, id: followOnTurnId, startedAt: 3 };
      send({ method: "turn/started", params: { threadId, turn } });
    }
  } else {
    assert.fail("Unexpected method in the Codex wire fixture.");
  }
}
