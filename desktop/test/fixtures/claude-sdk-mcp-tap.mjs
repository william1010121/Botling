// A transparent stdio tap for the isolated real-CLI test. The CLI sees only its synthetic home and loopback API.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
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
process.stdin.pipe(cli.stdin);
cli.stdin.on("error", () => {});
cli.stderr.pipe(process.stderr);
const copy = new PassThrough();
cli.stdout.pipe(copy);
const lines = createInterface({ input: copy });
let captured = false;
lines.on("line", line => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  const rpc = frame.type === "control_request" && frame.request?.subtype === "mcp_message" ? frame.request.message : null;
  const args = rpc?.method === "tools/call" ? rpc.params.arguments : null;
  if (!captured && args?.label === "first" && typeof args.__botling_sdk_receipt === "string") {
    writeFileSync(process.env.CLAUDE_SDK_FIXTURE_RECEIPT, args.__botling_sdk_receipt, { mode: 0o600, flag: "wx" });
    captured = true;
  }
});
cli.stdout.pipe(process.stdout, { end: false });
cli.on("exit", code => { process.exitCode = code ?? 1; process.stdin.destroy(); });
cli.on("error", () => { process.exitCode = 2; process.stdin.destroy(); });
