// Synthetic SDK stdio peer. Its background child stays in the real owned process group.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, existsSync, watch } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const cwd = process.cwd();
const record = (event, fields = {}) => appendFileSync(join(cwd, "lifecycle.jsonl"), JSON.stringify({ event, pid: process.pid, ...fields }) + "\n");
function waitForFile(name) {
  return new Promise(resolve => {
    const ready = () => {
      if (!existsSync(join(cwd, name))) return;
      watcher.close();
      resolve();
    };
    const watcher = watch(cwd, ready);
    ready();
  });
}
if (process.argv[2] === "--drain-leaf") {
  const finish = () => {
    if (!existsSync(join(cwd, "release-background"))) return;
    record("leaf-released");
    watcher.close();
    process.exit(0);
  };
  const watcher = watch(cwd, finish);
  process.on("SIGTERM", () => record("leaf-sigterm"));
  record("leaf-ready");
  finish();
} else {
  await main();
}

async function main() {
  const flag = name => {
    const i = process.argv.indexOf(name);
    return i === -1 ? process.argv.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1) : process.argv[i + 1];
  };
  const resumed = flag("--resume");
  const session = resumed ?? flag("--session-id");
  const send = (type, fields) => process.stdout.write(frame(type, fields));
  const frame = (type, fields) => JSON.stringify({ type, uuid: randomUUID(), session_id: session, ...fields }) + "\n";
  const life = (message, state) => send("command_lifecycle", { command_uuid: message.uuid, state });
  const task = subtype => send("system", { subtype, task_id: "drain-task", tool_use_id: "drain-task", task_type: "local_bash",
    is_backgrounded: true, description: "synthetic descendant", ...(subtype === "task_notification" ? { status: "completed" } : {}) });
  const delta = text => ({ parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  const approval = id => ({ request_id: id, request: { subtype: "can_use_tool", tool_name: "Read", tool_use_id: id, input: { file_path: "synthetic-only" } } });
  const resultFields = (text, fields) => ({ subtype: "success", result: text, is_error: false, num_turns: 1,
    duration_ms: 1, duration_api_ms: 1, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, permission_denials: [], ...fields });
  const result = (text, fields) => send("result", resultFields(text, fields));
  const ack = (id, response) => send("control_response", { response: { type: "control_response", subtype: "success", request_id: id, response } });
  record("leader-open", { session, resumed: !!resumed });
  let leafDone;
  let promptHook;
  let reconcilePrompt;
  let stopping = false;
  process.on("SIGTERM", () => {
    if (stopping) return;
    stopping = true;
    record("leader-sigterm");
    const late = reconcilePrompt ? frame("result", resultFields("late result after retirement", { user_message_uuid: reconcilePrompt.uuid })) : "";
    process.stdout.write(late + frame("stream_event", delta("aborted output")) + frame("control_request", approval("late-read")), () => process.exit(0));
  });

  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    const message = JSON.parse(line);
    if (message.type === "control_response") {
      const response = message.response;
      if (response?.request_id === "prompt-hook") send("control_request", approval("active-read"));
      if (response?.request_id === "active-read" || response?.request_id === "late-read") {
        record("permission-decision", { id: response.request_id, behavior: response.response?.behavior ?? response.subtype });
        if (response.request_id === "active-read" && process.env.CLAUDE_FINISH_APPROVAL_RESULT === "1") {
          result("first command settled");
        }
      }
    } else if (message.type === "control_request") {
      const operation = message.request.subtype;
      if (operation === "initialize") {
        promptHook = message.request.hooks?.UserPromptSubmit?.[0]?.hookCallbackIds?.[0];
        record("initialize", { sdk: message.request.sdkMcpServers ?? [] });
        if (process.env.CLAUDE_FINISH_HOLD_BOOT === "1") await waitForFile("release-boot");
      }
      const response = operation === "mcp_set_servers" ? { added: [], removed: [], errors: {} }
        : operation === "mcp_status" ? { mcpServers: promptHook ? [{ name: "botling", status: "connected", transport: "sdk", scope: "dynamic", source: "sdk" }] : [] }
          : operation === "initialize" ? { claude_code_version: "2.1.330" }
          : {};
      ack(message.request_id, response);
    } else if (message.type === "user") {
      const content = message.message.content;
      record("prompt", { content });
      const orphan = resumed && process.env.CLAUDE_FINISH_RESUME_ORPHAN === "1" && content === "new run after stop";
      const orphanId = randomUUID();
      if (orphan) {
        send("system", { subtype: "init" });
        result("", { uuid: orphanId });
      }
      const resultCase = process.env.CLAUDE_FINISH_WORKER_RESULT;
      if (resultCase === "reconcile" && content === "never-sent queued worker") {
        life(message, "queued");
        life(message, "started");
        send("system", { subtype: "init" });
        result("queued worker report", { user_message_uuid: message.uuid });
        life(message, "completed");
        continue;
      }
      if (resultCase === "reconcile" && content === "reconcile first attempt") {
        reconcilePrompt = message;
        const leaf = spawn(process.execPath, [fileURLToPath(import.meta.url), "--drain-leaf"], { cwd, stdio: "ignore" });
        leaf.unref();
        life(message, "queued");
        life(message, "started");
        send("system", { subtype: "init" });
        life({ uuid: randomUUID() }, "completed");
        result("unknown terminal before completion", { origin: { kind: "human" } });
        void waitForFile("release-completion").then(() => {
          if (stopping) return;
          life(message, "completed");
          life(message, "completed");
          result("unknown terminal after completion", { origin: { kind: "human" } });
          return waitForFile("release-result").then(() => {
            if (!stopping) result("late correlated first report", { user_message_uuid: message.uuid });
          });
        });
        continue;
      }
      if (resultCase === "reconcile") {
        life(message, "queued");
        if (content === "cancel the deferred steer") {
          life(message, "cancelled");
          life(message, "completed");
        } else if (content === "absorb the deferred steer") {
          life(message, "completed");
        } else {
          life(message, "started");
          void waitForFile("release-follow-up").then(() => {
            if (stopping) return;
            result("newer correlated report", { user_message_uuid: message.uuid });
            life(message, "completed");
          });
        }
        continue;
      }
      if (resultCase === "startup-failure") {
        send("system", { subtype: "init" });
        result("unbound setup result");
        process.exitCode = 17;
        input.close();
        process.stdin.destroy();
        return;
      }
      life(message, "queued");
      life(message, "started");
      if (!orphan) send("system", { subtype: "init" });
      if (resultCase === "empty" || resultCase === "error") {
        life(message, "completed");
        if (resultCase === "empty") result("", { user_message_uuid: message.uuid });
        else result(undefined, { subtype: "error_during_execution", is_error: true, errors: ["synthetic active attempt failure"],
          user_message_uuid: message.uuid });
        continue;
      }
      if (resultCase === "missing-terminal" || resultCase === "delayed-terminal") {
        life(message, "completed");
        result("unbound terminal", { origin: { kind: "human" } });
        await waitForFile("release-result");
        if (resultCase === "delayed-terminal") {
          result("correlated late terminal", { user_message_uuid: message.uuid });
          continue;
        }
        record("leader-exiting-without-terminal");
        process.exitCode = 17;
        input.close();
        process.stdin.destroy();
        return;
      }
      if (resultCase === "background-wake") {
        task("task_started");
        result("held worker report", { user_message_uuid: message.uuid });
        await waitForFile("release-initial");
        task("task_notification");
        send("stream_event", delta("background wake output"));
        result("", { origin: { kind: "task-notification" }, num_turns: 0 });
        result("background worker report", { origin: { kind: "task-notification" } });
        life(message, "completed");
        continue;
      }
      if (resumed) {
        if (orphan) {
          result("replayed native frame", { uuid: orphanId.toUpperCase() });
          result("other command's result", { user_message_uuid: randomUUID() });
          result("cancelled prior attempt", { resume_reason: "interrupted_turn" });
          const unknown = process.env.CLAUDE_FINISH_UNKNOWN_RESULT;
          if (unknown === "success") {
            result("unattached result from A", { origin: { kind: "human" }, result_index: 0 });
          } else if (unknown === "error") {
            result(undefined, { subtype: "error_during_execution", is_error: true, result_index: 0,
              errors: ["synthetic unattached error"] });
          }
          if (unknown === "success" || unknown === "error") await waitForFile("release-result");
          const finalId = randomUUID();
          const echoed = unknown === "upper-list" || unknown === "upper-single" ? message.uuid.toUpperCase() : message.uuid;
          const correlation = unknown === "upper-single" ? { user_message_uuid: echoed } : { user_message_uuids: [echoed] };
          process.stdout.write(frame("result", resultFields("resumed report", { uuid: finalId, ...correlation }))
            + frame("result", resultFields("replayed final", { uuid: finalId.toUpperCase() })));
          life(message, "completed");
        } else {
          life(message, "completed");
          result(content === "kept-alive follow-up" ? "kept-alive report" : "resumed report", { user_message_uuid: message.uuid });
        }
        continue;
      }
      const leaf = spawn(process.execPath, [fileURLToPath(import.meta.url), "--drain-leaf"], { cwd, stdio: "ignore" });
      leafDone = once(leaf, "exit");
      if (process.env.CLAUDE_FINISH_LEADER_FIRST === "1") leaf.unref();
      task("task_started");
      if (String(content).includes("hold active approval")) {
        if (promptHook) send("control_request", { request_id: "prompt-hook", request: { subtype: "hook_callback", callback_id: promptHook,
          input: { hook_event_name: "UserPromptSubmit", session_id: session, prompt_id: randomUUID(), prompt: content, source: "sdk" } } });
        else send("control_request", approval("active-read"));
        continue;
      }
      if (process.env.CLAUDE_FINISH_HOLD_INITIAL === "1") await waitForFile("release-initial");
      life(message, "completed");
      result("initial report", { user_message_uuid: message.uuid });
    }
  }
  if (stopping) return;
  record("stdin-eof");
  if (leafDone) {
    if (process.env.CLAUDE_FINISH_DRAIN_FAILURE === "1") {
      record("leader-failed");
      process.exitCode = 17;
      return;
    }
    if (process.env.CLAUDE_FINISH_LEADER_FIRST !== "1") await leafDone;
    record("leader-drained");
    task("task_notification");
    send("stream_event", delta("drained output"));
    result("drained final");
  }
}
