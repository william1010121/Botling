// A transparent stdio tap for the isolated real-CLI test. The CLI sees only its synthetic home and loopback API.
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";

const keys = [
  "HOME", "PATH", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_DISABLE_AUTO_MEMORY", "DISABLE_AUTOUPDATER",
  "DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING",
];
const env = Object.fromEntries(keys.map(key => [key, process.env[key]]));
const api = new URL(env.ANTHROPIC_BASE_URL);
if (api.origin !== `http://127.0.0.1:${api.port}` || env.ANTHROPIC_API_KEY !== "synthetic-local-fixture") process.exit(2);
const cli = spawn(process.env.CLAUDE_SDK_FIXTURE_CLI, process.argv.slice(2), { env });
const controlsFile = process.env.CLAUDE_SDK_FIXTURE_CONTROLS;
const controls = new Map();
const setupFile = process.env.CLAUDE_SDK_FIXTURE_BOOT;
const lifecycleFile = process.env.CLAUDE_SDK_FIXTURE_LIFECYCLE;
const record = (event, fields = {}) => {
  if (lifecycleFile) appendFileSync(lifecycleFile, JSON.stringify({ event, pid: cli.pid, ...fields }) + "\n");
};
if (controlsFile) {
  const requests = createInterface({ input: process.stdin });
  requests.on("line", line => {
    const frame = JSON.parse(line);
    const operation = frame.request?.subtype;
    if (setupFile && frame.type === "control_request" && ["initialize", "mcp_set_servers"].includes(operation)) {
      const names = operation === "initialize" ? frame.request.sdkMcpServers ?? [] : Object.keys(frame.request.servers);
      appendFileSync(setupFile, JSON.stringify({ operation, names: [...names].sort() }) + "\n");
    }
    if (frame.type === "control_request" && ["set_model", "apply_flag_settings"].includes(operation)) {
      controls.set(frame.request_id, operation);
    }
    cli.stdin.write(line + "\n");
  });
  process.stdin.once("end", () => record("stdin-eof"));
  requests.once("close", () => cli.stdin.end());
} else process.stdin.pipe(cli.stdin);
cli.stdin.on("error", () => {});
cli.stderr.pipe(process.stderr);
const copy = new PassThrough();
cli.stdout.pipe(copy);
const lines = createInterface({ input: copy });
let captured = false;
lines.on("line", line => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  const operation = frame.type === "control_response" && controls.get(frame.response?.request_id);
  if (controlsFile && operation) {
    appendFileSync(controlsFile, JSON.stringify({ operation, response: frame.response.subtype }) + "\n");
  }
  const statuses = frame.type === "control_response" && frame.response?.response?.mcpServers;
  if (controlsFile && Array.isArray(statuses)) {
    appendFileSync(controlsFile, JSON.stringify(statuses.map(({ name, status, transport, scope, source }) =>
      ({ name, status, transport, scope, source }))) + "\n");
  }
  const rpc = frame.type === "control_request" && frame.request?.subtype === "mcp_message" ? frame.request.message : null;
  const args = rpc?.method === "tools/call" ? rpc.params.arguments : null;
  if (!captured && args?.label === "first" && typeof args.__botling_sdk_receipt === "string") {
    writeFileSync(process.env.CLAUDE_SDK_FIXTURE_RECEIPT, args.__botling_sdk_receipt, { mode: 0o600, flag: "wx" });
    captured = true;
  }
});
cli.stdout.pipe(process.stdout, { end: false });
cli.on("exit", (code, signal) => {
  record("cli-exit", { code, signal });
  process.exitCode = code ?? 1;
  process.stdin.destroy();
});
cli.on("error", () => { process.exitCode = 2; process.stdin.destroy(); });
