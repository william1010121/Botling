// `node out/relay/main.cjs --rooms <room id>[,…] [--static out/web-remote] [--host 127.0.0.1] [--port 8787]`
// The personal relay (remote v1, docs/remote-v1.md). Loopback by default; put a TLS proxy in front to reach it from a phone.
import { loadConfig } from "./config";
import { startRelay } from "./server";

async function main(): Promise<void> {
  const config = loadConfig(process.argv.slice(2));
  if (!config.rooms.length) process.stderr.write("relay: no --rooms given; no host can open a room until one is listed.\n");
  const relay = await startRelay(config);
  process.stdout.write(`relay: listening on ${config.host}:${relay.port} (${config.rooms.length} room(s))\n`);
  const stop = () => { void relay.close().then(() => process.exit(0)); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((error) => { process.stderr.write(`relay: ${error instanceof Error ? error.message : String(error)}\n`); process.exit(2); });
