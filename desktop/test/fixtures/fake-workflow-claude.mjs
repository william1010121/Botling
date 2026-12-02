import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const session = args[args.indexOf(args.includes("--resume") ? "--resume" : "--session-id") + 1];
const log = entry => appendFileSync(process.env.WORKFLOW_FIXTURE_LOG, JSON.stringify(entry) + "\n");
const write = value => process.stdout.write(JSON.stringify(value) + "\n");
let request = 0;
const pending = new Map();

function app(method, params) {
  const id = `mcp-${++request}`;
  return new Promise(resolve => {
    pending.set(id, resolve);
    write({ type: "control_request", request_id: id, request: {
      subtype: "mcp_message", server_name: "botling", message: { jsonrpc: "2.0", id, method, params },
    } });
  });
}

async function turn(message) {
  const text = typeof message.message.content === "string" ? message.message.content
    : message.message.content.filter(item => item.type === "text").map(item => item.text).join("\n");
  if (text.includes("Start the confirmed workflow plan.")) {
    log({ kind: "begin", uuid: message.uuid });
    // The Core can die after receipt and before the coordinator produces acknowledgement or output.
    if (process.env.WORKFLOW_FIXTURE_COMPLETE_BEGIN) {
      write({ type: "result", subtype: "success", is_error: false, result: "Work started.", session_id: session, total_cost_usd: 0 });
    }
    return;
  }
  const tools = await app("tools/list");
  log({ kind: "tools", names: tools.tools.map(tool => tool.name) });
  const proposal = await app("tools/call", { name: "app_workflow_plan", arguments: {
    steps: [{ title: "Compare", description: "Read both reports", engine: "claude" }],
  } });
  log({ kind: "proposal", result: proposal });
  write({ type: "result", subtype: "success", is_error: false, result: "Plan ready.", session_id: session, total_cost_usd: 0 });
}

write({ type: "system", subtype: "init", session_id: session });
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.type === "user") void turn(message).catch(error => { console.error(error); process.exit(1); });
  if (message.type === "control_request" && message.request.subtype === "initialize") {
    write({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
  }
  if (message.type === "control_response") {
    const id = message.response.request_id;
    pending.get(id)?.(message.response.response.mcp_response.result);
    pending.delete(id);
  }
});
