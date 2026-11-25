// Minimal app-server peer for the vendored Codex V2 adapter. It never executes commands.
import assert from "node:assert/strict";
import { createInterface } from "node:readline";

const mode = process.env.T3_CODEX_WIRE_MODE;
const threadId = mode === "empty-thread-id" ? "" : "ce3bed06-708b-4e13-9e37-f809bacb9c0e";
const turnId = "79b5da08-c9f8-40de-abba-f4fc386aa1de";
const model = "gpt-6-luna";
const cwd = process.cwd();
const sandbox = { type: "readOnly", networkAccess: false };
const thread = {
  id: threadId, sessionId: threadId, preview: "", ephemeral: false, modelProvider: "openai", model,
  createdAt: 1, updatedAt: 1, status: { type: "idle" }, path: null, cwd, cliVersion: "0.156.1",
  source: "vscode", turns: [], projectId: null, forkedFromId: null, parentThreadId: null, name: null,
};
const turn = { id: turnId, items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: 1, completedAt: null, durationMs: null };
let server;
const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");

assert.equal(process.argv[2], "app-server");
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (method === "initialize") {
    if (mode === "hold-initialize") continue;
    send({ id, result: { userAgent: "fixture/0.156.1", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: process.platform } });
  } else if (method === "initialized") {
    continue;
  } else if (method === "config/read") {
    send({ id, result: { config: {}, origins: {} } });
  } else if (method === "thread/start") {
    assert.equal(Object.hasOwn(params, "dynamicTools"), false);
    assert.deepEqual(Object.keys(params.config).filter(key => key.startsWith("mcp_servers.")), ["mcp_servers.botling"]);
    assert.equal(params.config["features.multi_agent"], false);
    assert.equal(params.config["features.shell_tool"], false);
    assert.equal(params.developerInstructions, "Fixture instructions.");
    server = params.config["mcp_servers.botling"];
    assert.equal(new URL(server.url).hostname, "127.0.0.1");
    send({ id, result: {
      thread, model, modelProvider: "openai", serviceTier: null, cwd, runtimeWorkspaceRoots: [cwd],
      instructionSources: [], approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox,
      activePermissionProfile: { id: ":workspace", extends: null }, reasoningEffort: null,
      multiAgentMode: "explicitRequestOnly", disabledPluginIds: [],
    } });
  } else if (method === "thread/name/set") {
    send({ id, result: {} });
  } else if (method === "turn/start") {
    assert.equal(params.threadId, threadId);
    assert.equal(params.approvalPolicy, "untrusted");
    assert.equal(params.sandboxPolicy?.type, "readOnly");
    assert.equal(params.input[0]?.text, "Run the fixture.");
    send({ id, result: { turn } });
    send({ method: "turn/started", params: { threadId, turn } });
    const response = await fetch(server.url, {
      method: "POST", headers: { ...server.http_headers, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "app_routines", arguments: {} } }),
    });
    assert.equal(response.status, 200);
    const text = (await response.json()).result.content[0].text;
    const item = { type: "agentMessage", id: "fixture-message", text, phase: "final_answer", memoryCitation: null, delivery: null, questions: null };
    send({ method: "item/started", params: { item: { ...item, text: "" }, threadId, turnId, startedAtMs: 1 } });
    send({ method: "item/completed", params: { item, threadId, turnId, completedAtMs: 2 } });
    send({ method: "turn/completed", params: {
      threadId, turn: { ...turn, items: [item], itemsView: "summary", status: "completed", completedAt: 2, durationMs: 1_000 },
    } });
  } else {
    assert.fail("Unexpected method in the Codex wire fixture.");
  }
}
