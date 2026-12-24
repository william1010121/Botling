// Offline ACP peer. Only writes to the test log and makes calls to the Botling loopback bridge.
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const log = process.argv[2];
const sessionId = "11111111-2222-4333-8444-555555555555";
const out = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const record = (message) => appendFileSync(log, JSON.stringify(message) + "\n");
const respond = (id, result) => out({ id, result });
const awaiting = new Map();
const last = existsSync(log) && readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line))
  .findLast(row => row.type === "calls");
let endpoint, previous = last && last.selector, callId = 10_000, active;
async function mcp(method, params) {
  const result = await fetch(endpoint, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: ++callId, method, params }) });
  if (!result.ok) return { isError: true, code: result.status };
  return (await result.json()).result;
}
async function tool(name, args) {
  return mcp("tools/call", { name, arguments: args });
}
function approval(name, rawInput) {
  const id = ++callId;
  const result = new Promise(resolve => awaiting.set(id, resolve));
  out({ id, method: "session/request_permission", params: {
    sessionId, toolCall: { name: "mcp_botling_" + name, title: name, rawInput },
    options: [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "deny" }],
  } });
  return result;
}
async function prompt(id, items) {
  const text = items[0].text;
  const grant = /use the Botling MCP tool (read_file|app_component_usage) with (path|name) set to "(chart:[a-f0-9-]+:)recipe:<ID>"/.exec(text);
  record({ type: "prompt", text, images: items.slice(1).map(({ type, mimeType }) => ({ type, mimeType })) });
  if (grant) {
    const [, toolName, key, prefix] = grant;
    const args = (selection) => ({ [key]: prefix + selection });
    const permission = await approval(toolName, args("recipe:a102"));
    const invalidPermission = await approval(toolName, args("recipe:a107"));
    const wrappedPermission = await approval(toolName, { arguments: args("recipe:a102") });
    const conflictingPermission = await approval(toolName, { ...args("recipe:a103"), arguments: args("recipe:a102") });
    const alias = { filePath: prefix + "recipe:a102" };
    const aliasPermission = toolName === "read_file" ? await approval(toolName, alias) : undefined;
    const wrappedAliasPermission = toolName === "read_file" ? await approval(toolName, { arguments: alias }) : undefined;
    const aliasResult = toolName === "read_file" ? await tool(toolName, alias) : undefined;
    const conflict = { ...alias, path: "chart:notes.txt" };
    const aliasConflictPermission = toolName === "read_file" ? await approval(toolName, conflict) : undefined;
    const aliasConflictResult = toolName === "read_file" ? await tool(toolName, conflict) : undefined;
    const recipe = await tool(toolName, args("recipe:a102"));
    const figure = await tool(toolName, args("fixture:a102"));
    const variant = await tool(toolName, args("fixture:a102:atlas"));
    if (/^\/chart a103 /m.test(text)) {
      const samples = ["a103", "a104", "a105", "a106"].flatMap(id => [`recipe:${id}`, `fixture:${id}`]);
      for (const kind of [...samples, "catalogue:index", "kit:css", "lessons:chart"]) {
        record({ type: "html-sample", kind, result: await tool(toolName, args(kind)) });
      }
    }
    const stale = previous && await tool(previous.toolName, previous.args);
    const invalid = await Promise.all([
      tool(toolName, args("recipe:a107")),
      tool(toolName, args("recipe:a102:geometry")),
      tool(toolName, args("fixture:a102:chat-compact")),
      tool(toolName, args("fixture:a102:../../arbitrary")),
      tool(toolName, { ...args("recipe:a102"), offset: 1 }),
      tool(toolName, { [key]: "chart:recipe:a102" }),
      tool(toolName === "read_file" ? "app_component_usage" : "read_file", {
        [key === "path" ? "name" : "path"]: prefix + "recipe:a102",
      }),
    ]);
    const ordinary = toolName === "read_file"
      ? await tool(toolName, { path: "/etc/passwd" })
      : await tool(toolName, { name: "*" });
    previous = { toolName, args: args("recipe:a102") };
    record({ type: "calls", toolName, permission, invalidPermission, wrappedPermission, conflictingPermission,
      recipe, figure, variant, stale, invalid, ordinary, selector: previous,
      aliasPermission, wrappedAliasPermission, aliasResult, aliasConflictPermission, aliasConflictResult });
  } else if (previous) {
    record({ type: "stale", result: await tool(previous.toolName, previous.args) });
  }
  if (active !== id) return;
  out({ method: "session/update", params: { sessionId, update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Offline chart fixture." },
  } } });
  if (/^\/chart [^\n]+ CHART-HOLD$/m.test(text)) return;
  active = undefined;
  respond(id, { stopReason: "end_turn" });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (awaiting.has(id) && !method) {
    awaiting.get(id)(result.outcome.optionId);
    awaiting.delete(id);
  } else if (method === "initialize") {
    respond(id, { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.1" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
  } else if (method === "session/new" || method === "session/load") {
    endpoint = params.mcpServers[0].url;
    record({ type: "session", enabledTools: params._meta.antigravity.enabledTools, tools: (await mcp("tools/list", {})).tools.map(tool => tool.name) });
    respond(id, { sessionId });
  } else if (method === "session/set_config_option") {
    respond(id, { configOptions: [{ id: params.configId, currentValue: params.value }] });
  } else if (method === "session/prompt") {
    active = id;
    void prompt(id, params.prompt).catch(error => { record({ type: "error", message: error.message }); process.exitCode = 1; process.stdin.destroy(); });
  } else if (method === "session/cancel" && active !== undefined) {
    respond(active, { stopReason: "cancelled" });
    active = undefined;
  }
}
