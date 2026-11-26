#!/usr/bin/env node
// ACP peer for the vendored Antigravity runtime. It requests permission but never runs a tool.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const regularModel = "gemini-4-neon-high";
const orchestrator = "gemini-pro-orchestrator-neon";
const sessionId = "022abe79-c09c-4405-b6d2-e591ee046403";
const permissionTools = ["run_command", "invoke_subagent", "start_subagent", "write_file"];
const outcomes = [];
const configChanges = [];
let model = regularModel;
let effort = "medium";
let server, setup, promptId;
let hold = false;

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}
function reply(id, result) {
  send({ id, result });
}
function configOptions() {
  const options = [{
    id: "model", name: "Model", category: "model", type: "select", currentValue: model,
    options: [regularModel, orchestrator].map(value => ({ value, name: value })),
  }, {
    id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
    options: [{ value: "default", name: "Default" }],
  }];
  if (model !== orchestrator) options.push({
    id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: effort,
    options: ["medium", "xhigh"].map(value => ({ value, name: value })),
  });
  return options;
}
function requestPermission(index) {
  const name = permissionTools[index];
  send({
    id: `permission-${index}`, method: "session/request_permission",
    params: {
      sessionId, toolCall: { toolCallId: `tool-${index}`, name, title: `Run ${name}`, status: "pending" },
      options: [
        { optionId: "allow", name: "Allow once", kind: "allow_once" },
        { optionId: "reject", name: "Reject once", kind: "reject_once" },
      ],
    },
  });
}

assert.equal(process.argv[2], "acp");
assert.equal(process.env.AGY_ACP_FORCE_FILE_STORAGE, "1");
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params, result, error } = JSON.parse(line);
  if (method === "initialize") {
    reply(id, {
      protocolVersion: params.protocolVersion,
      agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } },
      authMethods: [{ id: "oauth-personal", name: "Fixture sign-in" }],
      agentInfo: { name: "antigravity-acp", version: "1.5.16" },
    });
  } else if (method === "authenticate") {
    assert.equal(params.methodId, "oauth-personal");
    reply(id, {});
  } else if (method === "session/new" || method === "session/resume") {
    if (method === "session/resume") {
      assert.equal(params.sessionId, sessionId);
      writeFileSync(join(process.cwd(), "wire-resume.json"), JSON.stringify({ sessionId, pid: process.pid }), { flag: "wx" });
    }
    assert.equal(params.mcpServers.length, 1);
    [server] = params.mcpServers;
    assert.equal(server.name, "botling");
    assert.equal(server.type, "http");
    assert.equal(new URL(server.url).hostname, "127.0.0.1");
    setup = {
      pid: process.pid,
      disableBuiltInTools: params._meta?.disableBuiltInTools,
      enabledTools: params._meta?.antigravity?.enabledTools,
    };
    reply(id, { sessionId, configOptions: configOptions() });
  } else if (method === "session/set_config_option") {
    assert.equal(params.sessionId, sessionId);
    configChanges.push(params.configId);
    if (params.configId === "model") {
      assert.ok([regularModel, orchestrator].includes(params.value));
      model = params.value;
    } else if (params.configId === "thought_level") {
      assert.notEqual(model, orchestrator);
      effort = params.value;
    } else {
      assert.equal(params.configId, "mode");
      assert.equal(params.value, "default");
    }
    reply(id, { configOptions: configOptions() });
  } else if (method === "session/prompt") {
    assert.equal(params.sessionId, sessionId);
    promptId = id;
    if (params.prompt.some(block => block.type === "text" && block.text === "Hold the next fixture turn.")) {
      writeFileSync(join(process.cwd(), "wire-next-prompt.json"), JSON.stringify({
        sessionId, model, effort: model === orchestrator ? null : effort, configChanges,
      }), { flag: "wx" });
      hold = true;
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Next fixture turn is ready." },
      } } });
      continue;
    }
    const headers = new Headers(server.headers.map(header => [header.name, header.value]));
    headers.set("content-type", "application/json");
    const response = await fetch(server.url, {
      method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 200);
    setup.toolNames = (await response.json()).result.tools.map(tool => tool.name);
    assert.equal(setup.toolNames.length, 1);
    permissionTools.push(`mcp_botling_${setup.toolNames[0]}`);
    requestPermission(0);
  } else if (method === "session/cancel") {
    assert.equal(params.sessionId, sessionId);
    assert.equal(hold, true);
    writeFileSync(join(process.cwd(), "wire-cancel.json"), JSON.stringify({ sessionId }), { flag: "wx" });
    hold = false;
    reply(promptId, { stopReason: "cancelled" });
  } else if (id === `permission-${outcomes.length}`) {
    assert.ok(!error, "ACP permission response failed");
    outcomes.push(result.outcome.optionId ?? result.outcome.outcome);
    if (outcomes.length < permissionTools.length) {
      requestPermission(outcomes.length);
    } else {
      writeFileSync(join(process.cwd(), "wire-receipt.json"), JSON.stringify({ ...setup, model, configChanges, outcomes }), { flag: "wx" });
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP fixture completed." },
      } } });
      reply(promptId, { stopReason: "end_turn" });
    }
  } else {
    assert.fail("Unexpected ACP message in the fixture");
  }
}
