// Drives the real vendored SDK without executing any tools or spending model tokens.
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const mode = process.env.T3_CLAUDE_TEST_MODE;
function flag(name) {
  const inline = process.argv.find(arg => arg.startsWith(`${name}=`));
  const index = process.argv.indexOf(name);
  return inline ? inline.slice(name.length + 1) : index >= 0 ? process.argv[index + 1] : undefined;
}
const resumed = flag("--resume");
const formal = mode?.startsWith("native-runner");
if (formal) {
  assert.ok(process.env.T3CODE_THREAD_ID, "the native runner attributes its own CLI");
  assert.notEqual(!!resumed, !!flag("--session-id"));
  appendFileSync(join(process.cwd(), "native-launch"), JSON.stringify({ resumed, sessionId: resumed ?? flag("--session-id"), model: flag("--model"), effort: flag("--effort") }) + "\n");
}
const sessionId = resumed ?? flag("--session-id");
if (mode?.startsWith("resume-")) appendFileSync(join(process.cwd(), "setup-attempts"), JSON.stringify({ resumed, sessionId }) + "\n");
if (process.env.T3_CLAUDE_TEST_PERMISSION_MODE) assert.equal(flag("--permission-mode"), process.env.T3_CLAUDE_TEST_PERMISSION_MODE);
assert.ok(process.argv.includes("--strict-mcp-config"));
const out = value => console.log(JSON.stringify(value));
const answer = (id, response, subtype = "success") => out({
  type: "control_response", response: { request_id: id, subtype, ...(subtype === "success" ? { response } : { error: "test rejected setup" }) },
});
const request = (id, body) => out({ type: "control_request", request_id: id, request: body });
let hooks, server, previousServer, views = {}, user;
let promptHook;
let immediateMcp;
const deferredSteer = mode === "v2-deferred-steer" || mode === "v2-immediate-deferred-steer";
const v2Authority = mode === "v2-root-authority" || deferredSteer || mode === "v2-monitor-unverified";
const approvalProjection = mode === "sdk-approval-projection" || mode === "native-approval-projection";
const initialSdk = approvalProjection || (mode?.startsWith("native-runner-compat-") && !mode.endsWith("-no-mcp")) || [
  "native-runner-retired", "native-runner-sdk", "native-runner-pending", "native-runner-wrong-source",
  "native-runner-hold-init", "native-runner-reject-init", "native-runner-wrong-init", "native-runner-foreign-before-offer",
  "native-runner-lifecycle-replay", "native-runner-replay-replacement",
].includes(mode);
const queuedEventId = "01234567-89ab-4cde-8fab-0123456789ab";
const hookProbes = new Map();
const hookReplies = new Map();
function mcpRequest(view, method, params) {
  return fetch(view.url, {
    method: "POST", headers: { ...view.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}
async function mcp(method, params, view = server) {
  return (await mcpRequest(view, method, params)).json();
}
function lifecycle(command, state, nativeSession = sessionId, uuid = randomUUID()) {
  out({ type: "command_lifecycle", command_uuid: command, state, uuid, session_id: nativeSession });
}
function result(text, id = sessionId) {
  if (formal) lifecycle(user.uuid, "completed");
  else out({ type: "command_lifecycle", command_uuid: user.uuid, state: "completed" });
  turnFrame("result", id, text);
}
function turnFrame(kind, id, text, extra = {}) {
  const frame = { type: kind, uuid: randomUUID(), session_id: id, parent_tool_use_id: null };
  if (kind === "assistant") out({ ...frame, message: { content: [{ type: "text", text }] } });
  if (kind === "user") out({ ...frame, message: { content: [{ type: "tool_result", tool_use_id: "test-tool", content: text }] } });
  if (kind === "stream_event") out({ ...frame, event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  if (kind === "result") out({
    ...frame, subtype: "success", result: text, is_error: false, num_turns: 1,
    duration_ms: 1, duration_api_ms: 1, total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    modelUsage: {}, permission_denials: [], ...extra,
  });
}
function readPermission(id) {
  request(id, { subtype: "can_use_tool", tool_name: "Read", tool_use_id: id, input: { file_path: "fixture.md" } });
}
function approvalPrompt(label, message) {
  lifecycle(message.uuid, "started");
  request(`prompt-${label}`, { subtype: "hook_callback", callback_id: promptHook,
    input: { hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt_id: randomUUID(), prompt: label, source: "sdk" },
  });
}
const input = createInterface({ input: process.stdin });
for await (const line of input) {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    const req = msg.request;
    if (req.subtype === "initialize") {
      if (resumed && ["resume-missing-stderr", "resume-missing-result", "resume-wrong-session", "resume-unrelated-stderr"].includes(mode)) {
        const missingId = mode === "resume-wrong-session" ? randomUUID() : resumed;
        const diagnostic = `No conversation found with session ID: ${missingId}`;
        const result = {
          type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: resumed, errors: [diagnostic],
        };
        if (mode === "resume-missing-result") {
          out({ type: "system", subtype: "status", status: null, session_id: resumed });
          process.stdout.write(JSON.stringify(result) + "\n", () => process.exit(1));
        } else {
          const prefix = mode === "resume-unrelated-stderr" ? "unrelated provider error: " : "";
          process.stderr.write(prefix + diagnostic + "\n", () => process.exit(1));
        }
        continue;
      }
      if (formal) appendFileSync(join(process.cwd(), "native-initialize"), "initialize\n");
      if (initialSdk) assert.deepEqual(req.sdkMcpServers, ["botling"]);
      if (mode === "native-runner-hold-init") continue;
      if (mode === "native-runner-wrong-init") out({ type: "system", subtype: "init", session_id: randomUUID() });
      if (mode === "native-runner-foreign-before-offer") lifecycle(randomUUID(), "started", randomUUID());
      hooks = req.hooks?.PreToolUse;
      if (approvalProjection) promptHook = req.hooks.UserPromptSubmit[0].hookCallbackIds[0];
      const compatible = { claude_code_version: "2.1.330" };
      if (mode === "native-runner-retired") appendFileSync(join(process.cwd(), "retired-init-id"), msg.request_id + "\n");
      if (["native-runner-compat-wrong-id", "native-runner-compat-old-id"].includes(mode)) {
        const wrong = mode === "native-runner-compat-old-id" ? readFileSync(join(process.cwd(), "retired-init-id"), "utf8").trim() : randomUUID();
        assert.notEqual(wrong, msg.request_id);
        answer(wrong, compatible);
        appendFileSync(join(process.cwd(), "unmatched-init-ack"), wrong + "\n");
        continue;
      }
      let reply = formal || approvalProjection ? compatible : {};
      if (mode?.startsWith("native-runner-compat-unsupported")) reply = { claude_code_version: "2.1.331" };
      if (mode === "native-runner-compat-wrong-envelope") reply = { initialization: compatible };
      if (["native-runner-compat-missing-version", "native-runner-compat-other-control", "native-runner-compat-replay"].includes(mode)) reply = {};
      answer(msg.request_id, reply, ["reject-init", "native-runner-reject-init"].includes(mode) ? "error" : "success");
      if (mode === "native-runner-compat-replay") answer(msg.request_id, compatible);
    } else if ((formal || approvalProjection) && req.subtype === "mcp_status") {
      answer(msg.request_id, { ...(mode === "native-runner-compat-other-control" ? { claude_code_version: "2.1.330" } : {}), mcpServers: initialSdk
        ? [{ name: "botling", status: mode === "native-runner-pending" ? "pending" : "connected",
          transport: "sdk", scope: "dynamic", source: mode === "native-runner-wrong-source" ? "project" : "sdk" }] : [] });
    } else if ((formal || approvalProjection) && req.subtype === "mcp_set_servers") {
      assert.ok(!initialSdk, "initial SDK servers must not be dynamically registered");
      assert.deepEqual(req.servers, {});
      answer(msg.request_id, {
        added: [], removed: [],
        errors: mode === "native-runner-reject-registration" ? { fixture: "unavailable" } : {},
      });
    } else if (formal && req.subtype === "rename_session") {
      assert.fail("the hosted blank title cannot rename a resumed session");
    } else if (formal && ["set_model", "apply_flag_settings"].includes(req.subtype)) {
      appendFileSync(join(process.cwd(), "native-controls"), JSON.stringify(req) + "\n");
      if (mode === "native-runner-lifecycle-replay" && req.subtype === "set_model") {
        if (req.model === "sonnet") {
          lifecycle(user.uuid, "queued", sessionId, queuedEventId);
          lifecycle(user.uuid, "started", sessionId, queuedEventId);
          turnFrame("stream_event", sessionId, "replay received");
        } else {
          const fresh = randomUUID();
          lifecycle(user.uuid, "started", sessionId, fresh);
          lifecycle(user.uuid, "started", sessionId, fresh);
          lifecycle(user.uuid, "started");
          result("fresh lifecycle result");
        }
      }
      answer(msg.request_id, {});
    } else if (req.subtype === "mcp_set_servers") {
      const expected = mode === "mcp-views" ? JSON.parse(process.env.T3_CLAUDE_TEST_VIEWS)
        : ["mcp-deny", "mcp-result"].includes(mode) ? ["botling", "approved"] : ["botling"];
      assert.deepEqual(Object.keys(req.servers).sort(), expected.sort());
      views = req.servers;
      if (v2Authority) previousServer = server;
      server = views.botling;
      for (const view of Object.values(views)) {
        assert.equal(view.type, "http");
        assert.ok(!process.argv.some(arg => arg.includes(view.headers.Authorization) || arg.includes(view.url)));
      }
      if (mode === "resume-timeout" && resumed) {
        appendFileSync(join(process.cwd(), "mcp-setup-received"), "unanswered\n");
        continue;
      }
      const errors = mode === "reject-mcp" || mode === "resume-reject" || mode === "resume-timeout" ? { botling: "unavailable" } : {};
      answer(msg.request_id, { added: ["botling"], removed: [], errors });
      if (immediateMcp) {
        const startedCall = await immediateMcp;
        immediateMcp = undefined;
        const late = await mcpRequest(previousServer, "tools/call", { name: "app_notify_owner", arguments: { message: "old" } });
        await late.arrayBuffer();
        appendFileSync(join(process.cwd(), "immediate-mcp"), JSON.stringify({ startedCall, oldStatus: late.status }) + "\n");
        result("deferred steer");
      }
      if (mode === "v2-monitor-unverified" && previousServer && user.message.content === "native wire") {
        // A progress wake can arrive as bare turn frames without a task/run correlation.
        out({ type: "system", subtype: "init", session_id: sessionId });
        turnFrame("stream_event", sessionId, "uncorrelated monitor progress");
      }
    } else if (req.subtype === "set_model" && mode === "v2-deferred-steer") {
      answer(msg.request_id, {});
      readPermission("v2-mcp-started");
    } else if (req.subtype === "set_model" && mode === "v2-steer-race") {
      answer(msg.request_id, {});
      readPermission("v2-complete-original");
    } else if (req.subtype === "set_model" && mode === "v2-monitor-unverified") {
      answer(msg.request_id, {});
      const probe = await mcp("tools/call", { name: "app_notify_owner", arguments: { message: "unverified wake" } });
      appendFileSync(join(process.cwd(), "unverified-wake-status"), `${probe.error?.code ?? 0}\n`);
    } else if (req.subtype === "interrupt") {
      if (mode !== "mcp-views") answer(msg.request_id, {});
      if (mode === "swap-wire" || mode === "swap-queue") result("");
      if (mode === "v2-steer-race") result("interrupted wire");
      if (mode === "native-runner-retired") {
        lifecycle(user.uuid, "started", sessionId, queuedEventId);
        result("retired generation");
      }
      if (mode === "hold") appendFileSync(join(process.cwd(), "interrupt-received"), "interrupt\n");
      if (mode === "late-native") {
        out({ type: "command_lifecycle", command_uuid: user.uuid, state: "started" });
        readPermission("late-interrupted");
      }
      if (mode === "late-http") {
        // This request starts AFTER the native interrupt, using its old connection credentials.
        const late = await mcpRequest(server, "tools/call", { name: "app_notify_owner", arguments: { message: "late" } });
        await late.arrayBuffer();
        appendFileSync(join(process.cwd(), "late-http-status"), `${late.status}\n`);
      }
      if (mode === "mcp-views") {
        const statuses = [];
        for (const [view, tool] of [[server, "app_notify_owner"], [views.plugin_fixture_server, "plugin_allow"], [views.approved, "external_tool"]]) {
          const late = await mcpRequest(view, "tools/call", { name: tool });
          await late.arrayBuffer();
          statuses.push(late.status);
        }
        appendFileSync(join(process.cwd(), "late-http-status"), `${statuses.join(",")}\n`);
        answer(msg.request_id, {});
      }
    }
  } else if (msg.type === "user") {
    appendFileSync(join(process.cwd(), "input-received"), "user\n");
    if (mode === "compat-hosted-fork") {
      assert.ok(resumed && process.argv.includes("--fork-session"));
      const forkId = randomUUID();
      user = msg;
      out({ type: "system", subtype: "init", session_id: forkId });
      out({ type: "command_lifecycle", command_uuid: msg.uuid, state: "started" });
      turnFrame("result", forkId, "hosted fork result", { user_message_uuid: msg.uuid });
      out({ type: "command_lifecycle", command_uuid: msg.uuid, state: "completed" });
      continue;
    }
    if (formal) {
      appendFileSync(join(process.cwd(), "native-prompts"), JSON.stringify(msg) + "\n");
      if (!user) out({ type: "system", subtype: "init", session_id: sessionId });
      user = msg;
      const noisy = mode === "native-runner-lifecycle";
      if (noisy) {
        const foreign = randomUUID();
        lifecycle(foreign, "started");
        lifecycle(foreign, "completed");
        lifecycle(msg.uuid, "completed");
      }
      if (mode === "native-runner-revoked") lifecycle(msg.uuid, "started", randomUUID());
      if (mode === "native-runner-retired" || mode === "native-runner-lifecycle-replay") {
        lifecycle(msg.uuid, "queued", sessionId, queuedEventId);
        continue;
      }
      lifecycle(msg.uuid, "started", sessionId, mode === "native-runner-replay-replacement" ? queuedEventId : undefined);
      if (noisy) lifecycle(msg.uuid, "started");
      result("native runner result");
      continue;
    }
    if (approvalProjection) {
      if (!user) {
        out({ type: "system", subtype: "init", session_id: sessionId });
        approvalPrompt("first", msg);
      } else {
        assert.equal(msg.priority, "now");
        lifecycle(msg.uuid, "queued");
        turnFrame("result", sessionId, "prior approval result", { user_message_uuid: user.uuid });
        approvalPrompt("next", msg);
      }
      user = msg;
      continue;
    }
    if (deferredSteer && msg.message.content === "deferred steer") {
      assert.equal(msg.priority, "now");
      const original = user;
      user = msg;
      out({ type: "command_lifecycle", command_uuid: msg.uuid, state: "queued" });
      out({ type: "command_lifecycle", command_uuid: original.uuid, state: "completed" });
      turnFrame("result", sessionId, "original completed", { user_message_uuid: original.uuid });
      // This start comes from the CLI queue. It does not wait for another user message or MCP control.
      out({ type: "command_lifecycle", command_uuid: msg.uuid, state: "started" });
      if (mode === "v2-immediate-deferred-steer") {
        // Capture the CLI's current HTTP configuration right at dispatch, before the
        // control loop can handle any rebind. No inbound control triggers this call.
        immediateMcp = mcpRequest(server, "tools/call", { name: "app_notify_owner", arguments: { message: "deferred steer" } })
          .then(async response => {
            const reply = await response.json();
            return { status: response.status, delivered: reply.result?.content?.[0]?.text === "worker tool ok" };
          });
      }
      continue;
    }
    user = msg;
    if (mode === "mcp-result" && user.message.content === "finish the turn") { result("original turn ended"); continue; }
    if (mode === "resume-silent-delivered" && resumed) process.exit(1);
    if (mode === "fresh-wrong-init-id" || mode === "fresh-output-drift") {
      assert.equal(resumed, undefined);
      const wrongId = randomUUID();
      out({ type: "system", subtype: "init", session_id: mode === "fresh-wrong-init-id" ? wrongId : sessionId });
      turnFrame("result", wrongId, "unverified fresh output");
      continue;
    }
    if (mode === "fresh-mcp-before-init") {
      assert.equal(resumed, undefined);
      // A started host command alone must not authorize tools before init.
      out({ type: "command_lifecycle", command_uuid: user.uuid, state: "started" });
      const reply = await mcp("tools/call", { name: "app_notify_owner" });
      appendFileSync(join(process.cwd(), "before-init"), `${reply.error?.code ?? 0}\n`);
      readPermission("fresh-before-init");
      continue;
    }
    const outputProbe = /^resume-output-(before-init|drift|missing)-(assistant|user|stream_event|result)$/.exec(mode ?? "");
    if (outputProbe && resumed && outputProbe[1] === "before-init") {
      turnFrame(outputProbe[2], resumed, "unverified turn output");
      continue;
    }
    if (mode?.startsWith("swap-queue") && user.message.content.includes("Steer the original turn")) {
      out({ type: "command_lifecycle", command_uuid: user.uuid, state: "queued" });
      appendFileSync(join(process.cwd(), "steered"), JSON.stringify({ uuid: user.uuid, priority: user.priority }) + "\n");
      continue;
    }
    if (mode === "late-native" && user.message.content === "queue before interrupt") {
      out({ type: "command_lifecycle", command_uuid: user.uuid, state: "queued" });
      continue;
    }
    if (mode === "late-native" && user.message.content === "next prompt") {
      out({ type: "command_lifecycle", command_uuid: user.uuid, state: "queued" });
      readPermission("before-started");
      continue;
    }
    let reportedId = sessionId;
    if (resumed && mode === "resume-drift") reportedId = randomUUID();
    if (resumed && mode === "resume-invalid-init") reportedId = null;
    if (resumed && ["resume-normalized-id", "resume-normalized-output"].includes(mode)) reportedId = resumed.toLowerCase();
    if (mode === "resume-mcp-before-init" && resumed) {
      const reply = await mcp("tools/call", { name: "app_notify_owner" });
      appendFileSync(join(process.cwd(), "before-init"), `${reply.error?.code ?? 0}\n`);
    }
    out({ type: "system", subtype: "init", session_id: reportedId });
    out({ type: "command_lifecycle", command_uuid: user.uuid, state: "started" });
    if (mode === "v2-steer-race") {
      if (user.message.content !== "native wire") {
        if (user.message.content === "replacement V2 turn") {
          appendFileSync(join(process.cwd(), "fresh-launch"), JSON.stringify({ resumed, sessionId, pid: process.pid }) + "\n");
        }
        result(user.message.content);
      }
      continue;
    }
    if (deferredSteer) continue;
    if (v2Authority) {
      if (mode === "v2-monitor-unverified") {
        out({ type: "assistant", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
          message: { id: "msg_monitor_fixture", content: [{ type: "tool_use", name: "Monitor", id: "monitor-fixture", input: {} }] } });
        out({ type: "system", subtype: "task_started", session_id: sessionId, task_id: "monitor-task", task_type: "monitor_mcp",
          tool_use_id: "monitor-fixture", is_backgrounded: true, description: "fixture monitor" });
      }
      readPermission("v2-mcp-started");
      continue;
    }
    if (outputProbe && resumed) {
      turnFrame(outputProbe[2], outputProbe[1] === "missing" ? undefined : randomUUID(), "unverified turn output");
      continue;
    }
    if (mode === "resume-normalized-output" && resumed) {
      turnFrame("assistant", reportedId, "case-normalized assistant");
      turnFrame("user", reportedId, "case-normalized tool result");
      turnFrame("stream_event", reportedId, "case-normalized delta");
      result("fallback fixture complete", reportedId);
      continue;
    }
    if (mode?.startsWith("swap-queue")) {
      if (user.message.content.includes("Run the queued turn")) {
        appendFileSync(join(process.cwd(), "fresh-launch"), JSON.stringify({ resumed, sessionId, pid: process.pid }) + "\n");
        result("queued turn completed");
      }
      continue;
    }
    if (mode === "swap-wire") {
      if (user.message.content === "next prompt") {
        appendFileSync(join(process.cwd(), "fresh-launch"), JSON.stringify({ resumed, sessionId, pid: process.pid, priority: user.priority }) + "\n");
      }
      readPermission("reused-approval-id");
      continue;
    }
    if (mode === "late-native") continue;
    if (mode === "resume-mcp-before-init") {
      readPermission("after-init");
      continue;
    }
    if (mode === "mcp-result") {
      void mcpRequest(views.approved, "tools/call", { name: "external_tool" }).then(async response => {
        await response.arrayBuffer();
        appendFileSync(join(process.cwd(), "mcp-result-status"), `${response.status}\n`);
      });
      continue;
    }
    if (mode?.startsWith("resume-")) {
      result("fallback fixture complete");
      continue;
    }
    if (mode === "mcp-deny") {
      const codes = [];
      for (const [view, name] of [[server, "app_notify_owner"], [server, "app_secondary_probe"], [views.approved, "external_tool"], [views.approved, "external_secondary"]]) {
        const reply = await mcp("tools/call", { name }, view);
        codes.push(reply.error?.code ?? 0);
      }
      result(JSON.stringify(codes));
      continue;
    }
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
    if (mode === "mcp-views") {
      const expected = JSON.parse(process.env.T3_CLAUDE_TEST_VIEWS);
      assert.deepEqual(Object.keys(views).sort(), expected.sort());
      const list = async view => (await mcp("tools/list", {}, view)).result.tools.map(tool => tool.name);
      const call = (view, name) => mcp("tools/call", { name }, view);
      if (expected.length === 3) {
        const plugin = views.plugin_fixture_server;
        const ext = views.approved;
        assert.equal(new Set(Object.values(views).map(view => view.headers.Authorization)).size, 3);
        assert.ok(flag("--allowedTools").split(",").includes("mcp__plugin_fixture_server__plugin_allow"));
        assert.ok(JSON.parse(flag("--settings")).permissions.deny.includes("mcp__plugin_fixture_server__plugin_deny"));
        assert.deepEqual(await list(plugin), ["plugin_allow", "plugin_deny"]);
        assert.deepEqual(await list(ext), ["external_tool"]);
        assert.deepEqual(await list(server), ["app_notify_owner"]);
        assert.equal((await call(plugin, "plugin_allow")).result.content[0].text, "plugin_allow");
        assert.equal((await call(plugin, "plugin_deny")).error.code, -32003);
        assert.equal((await call(ext, "external_tool")).result.content[0].text, "external_tool");
        for (const [view, tool] of [[plugin, "external_tool"], [plugin, "app_handoff"], [ext, "plugin_allow"], [server, "plugin_allow"], [server, "app_handoff"]]) {
          assert.equal((await call(view, tool)).error.code, -32602);
        }
      } else if (server) {
        assert.deepEqual(await list(server), []);
        assert.equal((await call(server, "app_notify_owner")).error.code, -32602);
      }
      result("MCP views checked");
      continue;
    }
    if (mode === "late-http") {
      if (user.message.content === "fresh") {
        const reply = await mcp("tools/call", { name: "app_notify_owner", arguments: { message: "fresh" } });
        assert.equal(reply.result?.content?.[0]?.text, "worker tool ok");
        result("fresh authority");
      }
      continue;
    }
    if (mode === "long-line") {
      const helper = spawn(process.execPath, ["-e", "process.stdout.write('ready'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
      await new Promise(resolve => helper.stdout.once("data", resolve));
      appendFileSync(join(process.cwd(), "helper-pid"), `${helper.pid}\n`);
      const exact = { type: "command_lifecycle", command_uuid: user.uuid, state: "completed", padding: "" };
      const room = 8 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(exact));
      exact.padding = "字".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
      out(exact);
      out({ type: "assistant", message: { content: [{ type: "text", text: "字".repeat(3 * 1024 * 1024) }] } });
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
      ["Agent", { run_in_background: true }, ["deny"]],
      ["Task", {}, ["deny"]],
      ["Write", { file_path: join(process.cwd(), "spec", "new.md") }, ["allow", "deny"]],
      ["Write", { file_path: join(process.cwd(), "site-tools", "new.md") }, ["allow", "deny"]],
      ["Monitor", { timeout_ms: 3_600_000 }, ["cap"]],
      ["Bash", { command: "echo fixture > spec/new.md", run_in_background: true, timeout: 3_600_000 }, ["allow", "cap", "deny"]],
      ["Bash", { command: `echo fixture > "${join(process.cwd(), "site-tools", "new.md")}"` }, ["allow", "allow", "deny"]],
    ];
    checks.forEach(([tool, args, decisions], index) => {
      const matching = hooks.filter(hook => !hook.matcher || new RegExp(hook.matcher).test(tool));
      assert.equal(matching.length, decisions.length);
      const ids = matching.map((hook, callback) => {
        const id = `hook-${index}-${callback}`;
        request(id, { subtype: "hook_callback", callback_id: hook.hookCallbackIds[0], tool_use_id: `tool-${index}`,
          input: { hook_event_name: "PreToolUse", tool_name: tool, tool_input: args },
        });
        return id;
      });
      hookProbes.set(index, { ids, decisions });
    });
    request("permission-1", {
      subtype: "can_use_tool", tool_name: "Read", tool_use_id: "read-1",
      input: { file_path: "fixture.md" }, suppress_always_allow_rule: true,
    });
  } else if (msg.type === "control_response") {
    const id = msg.response.request_id;
    assert.equal(msg.response.subtype, "success");
    if (approvalProjection) {
      if (id === "prompt-first" || id === "prompt-next") {
        const label = id === "prompt-first" ? "first" : "next";
        const ordinary = mode === "native-approval-projection";
        request(`decision-${label}`, {
          subtype: "can_use_tool", tool_name: ordinary ? "Read" : "mcp__botling__app_notify_owner",
          tool_use_id: `toolu_${label}`, input: ordinary ? { file_path: `${label}.md` } : { label },
        });
      } else if (id === "decision-first" || id === "decision-next") {
        const behavior = msg.response.response.behavior;
        appendFileSync(join(process.cwd(), "approval-decision"), JSON.stringify({ id, behavior }) + "\n");
        if (id === "decision-next") {
          lifecycle(user.uuid, "completed");
          turnFrame("result", sessionId, "next approval result");
        }
      }
      continue;
    }
    if (mode === "fresh-mcp-before-init" && id === "fresh-before-init") {
      const { behavior, message } = msg.response.response;
      appendFileSync(join(process.cwd(), "before-init"), `${JSON.stringify({ behavior, message })}\n`);
      out({ type: "system", subtype: "init", session_id: sessionId });
      readPermission("fresh-after-init");
      continue;
    }
    if (mode === "fresh-mcp-before-init") {
      assert.equal(id, "fresh-after-init");
      const reply = await mcp("tools/call", { name: "app_notify_owner" });
      result(reply.error ? "post-init MCP rejected" : "post-init MCP allowed");
      continue;
    }
    if (mode === "v2-steer-race" && id === "v2-complete-original") {
      if (msg.response.response.behavior === "allow") result("original completed");
      continue;
    }
    if (v2Authority) {
      assert.equal(id, "v2-mcp-started");
      if (previousServer) {
        const late = await mcpRequest(previousServer, "tools/call", { name: "app_notify_owner", arguments: { message: "old" } });
        await late.arrayBuffer();
        appendFileSync(join(process.cwd(), "previous-bearer-status"), `${late.status}\n`);
      }
      const reply = await mcp("tools/call", { name: "app_notify_owner", arguments: { message: user.message.content } });
      assert.ok(reply.result?.content.length);
      result(user.message.content);
      continue;
    }
    if (mode === "resume-mcp-before-init") {
      const reply = await mcp("tools/call", { name: "app_notify_owner" });
      result(reply.error ? "post-init MCP rejected" : "post-init MCP allowed");
      continue;
    }
    if (mode === "swap-wire") {
      assert.equal(id, "reused-approval-id");
      if (resumed) {
        assert.equal(msg.response.response.behavior, "allow");
        result("fresh swap complete");
      }
      continue;
    }
    if (mode === "late-native") {
      appendFileSync(join(process.cwd(), "approval-decision"), JSON.stringify({ id, behavior: msg.response.response.behavior }) + "\n");
      if (id === "before-started") {
        out({ type: "system", subtype: "init", session_id: sessionId });
        out({ type: "command_lifecycle", command_uuid: user.uuid, state: "started" });
        readPermission("fresh-started");
      } else if (id === "fresh-started") {
        result("new native turn complete");
        readPermission("after-completed");
      }
      continue;
    }
    if (mode === "hold") {
      assert.equal(id, "waiting-permission");
      appendFileSync(join(process.cwd(), "approval-decision"), JSON.stringify({ behavior: msg.response.response.behavior }) + "\n");
      continue;
    }
    hookReplies.set(id, msg.response.response);
    if (!hookReplies.has("permission-1") || [...hookProbes.values()].some(probe => probe.ids.some(id => !hookReplies.has(id)))) continue;
    for (const { ids, decisions } of hookProbes.values()) {
      const actual = ids.map(id => {
        const answer = hookReplies.get(id).hookSpecificOutput;
        if (answer?.permissionDecision === "deny") return "deny";
        const cap = answer?.updatedInput?.timeout_ms ?? answer?.updatedInput?.timeout;
        if (cap === undefined) return "allow";
        assert.equal(cap, 3_000_000);
        assert.equal(answer.permissionDecision, undefined);
        return "cap";
      }).sort();
      assert.deepEqual(actual, decisions);
    }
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
