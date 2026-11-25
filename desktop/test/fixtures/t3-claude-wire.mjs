// Drives the real vendored SDK without executing any tools or spending model tokens.
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const mode = process.env.T3_CLAUDE_TEST_MODE;
function flag(name) {
  const inline = process.argv.find(arg => arg.startsWith(`${name}=`));
  const index = process.argv.indexOf(name);
  return inline ? inline.slice(name.length + 1) : index >= 0 ? process.argv[index + 1] : undefined;
}
const sessionId = flag("--session-id");
if (mode !== "core") assert.equal(flag("--permission-mode"), process.env.T3_CLAUDE_TEST_PERMISSION_MODE);
assert.ok(process.argv.includes("--strict-mcp-config"));
const out = value => console.log(JSON.stringify(value));
const answer = (id, response, subtype = "success") => out({
  type: "control_response", response: { request_id: id, subtype, ...(subtype === "success" ? { response } : { error: "test rejected setup" }) },
});
const request = (id, body) => out({ type: "control_request", request_id: id, request: body });
let hooks, server, user;
const hookReplies = new Map();
async function mcp(method, params) {
  const response = await fetch(server.url, {
    method: "POST", headers: { ...server.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return response.json();
}
function result(text) {
  out({ type: "command_lifecycle", command_uuid: user.uuid, state: "completed" });
  out({ type: "result", subtype: "success", result: text, is_error: false, uuid: randomUUID(), session_id: sessionId });
}
const input = createInterface({ input: process.stdin });
for await (const line of input) {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    const req = msg.request;
    if (req.subtype === "initialize") {
      hooks = req.hooks.PreToolUse;
      answer(msg.request_id, {}, mode === "reject-init" ? "error" : "success");
    } else if (req.subtype === "mcp_set_servers") {
      assert.deepEqual(Object.keys(req.servers), ["botling"]);
      server = req.servers.botling;
      assert.equal(server.type, "http");
      assert.ok(!process.argv.some(arg => arg.includes(server.headers.Authorization) || arg.includes(server.url)));
      const errors = mode === "reject-mcp" ? { botling: "unavailable" } : {};
      answer(msg.request_id, { added: ["botling"], removed: [], errors });
    } else if (req.subtype === "interrupt") {
      answer(msg.request_id, {});
      if (mode === "hold") appendFileSync(join(process.cwd(), "interrupt-received"), "interrupt\n");
    }
  } else if (msg.type === "user") {
    appendFileSync(join(process.cwd(), "input-received"), "user\n");
    user = msg;
    out({ type: "system", subtype: "init", session_id: sessionId });
    out({ type: "command_lifecycle", command_uuid: user.uuid, state: "started" });
    if (mode === "core") {
      const body = user.message.content;
      if (body.includes("Start the fixture worker.")) {
        const reply = await mcp("tools/call", { name: "app_handoff", arguments: { prompt: "Return fixture worker report." } });
        const taskId = JSON.parse(reply.result.content[0].text).task_id;
        result(`Dispatched ${taskId}`);
      } else if (body.includes("Return fixture worker report.") && !body.includes("<app_task_result")) {
        const tools = await mcp("tools/list", {});
        assert.ok(tools.result.tools.some(tool => tool.name === "app_notify_owner"));
        assert.ok(!tools.result.tools.some(tool => tool.name === "app_handoff"));
        result("fixture worker report");
      } else {
        result("fixture report received");
      }
      continue;
    }
    if (mode === "hold") {
      request("waiting-permission", { subtype: "can_use_tool", tool_name: "Read", tool_use_id: "read-1", input: { file_path: "fixture.md" } });
      continue;
    }
    assert.equal(mode, "normal");
    assert.equal(hooks.length, 4);
    assert.equal(msg.priority, "now");
    const checks = [
      ["Agent", { run_in_background: true }],
      ["Write", { file_path: join(process.cwd(), "spec", "new.md") }],
      ["Write", { file_path: join(process.cwd(), "site-tools", "new.md") }],
      ["Monitor", { timeout_ms: 3_600_000 }],
    ];
    checks.forEach(([tool, args], i) => request(`hook-${i}`, {
      subtype: "hook_callback", callback_id: hooks[i].hookCallbackIds[0], tool_use_id: `tool-${i}`,
      input: { hook_event_name: "PreToolUse", tool_name: tool, tool_input: args },
    }));
    request("permission-1", {
      subtype: "can_use_tool", tool_name: "Read", tool_use_id: "read-1",
      input: { file_path: "fixture.md" }, suppress_always_allow_rule: true,
    });
  } else if (msg.type === "control_response") {
    const id = msg.response.request_id;
    assert.equal(msg.response.subtype, "success");
    if (mode === "hold") {
      assert.equal(id, "waiting-permission");
      appendFileSync(join(process.cwd(), "approval-decision"), JSON.stringify({ behavior: msg.response.response.behavior }) + "\n");
      continue;
    }
    hookReplies.set(id, msg.response.response);
    if (hookReplies.size !== 5) continue;
    for (let i = 0; i < 3; i++) assert.equal(hookReplies.get(`hook-${i}`).hookSpecificOutput.permissionDecision, "deny");
    const capped = hookReplies.get("hook-3").hookSpecificOutput;
    assert.equal(capped.updatedInput.timeout_ms, 3_000_000);
    assert.equal(capped.permissionDecision, undefined);
    assert.equal(hookReplies.get("permission-1").behavior, "deny");
    const tools = await mcp("tools/list", {});
    assert.deepEqual(tools.result?.tools?.map(tool => tool.name), ["app_notify_owner"]);
    const payload = await mcp("tools/call", { name: "app_notify_owner", arguments: { message: "fixture" } });
    assert.equal(payload.result?.content?.[0]?.text, "worker tool ok");
    out({ type: "system", subtype: "task_started", task_type: "local_bash", is_backgrounded: true, tool_use_id: "bash-1" });
    out({ type: "system", subtype: "task_notification", status: "completed", task_id: "bash-1" });
    result("wire complete");
  }
}
