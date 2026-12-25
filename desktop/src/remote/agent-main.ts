// `node out/remote/agent.cjs <command>`: remote v1's host agent (docs/remote-v1.md). Off until set up: nothing starts it,
// and `run` refuses without a host.json. It connects out to the user's own relay and to the local botlingd; it opens no port.
//
//   init --name <host name> --relay <wss://relay/ws>   set up this host (prints the room id the relay must list)
//   room                                               print the room id again
//   pair [--bots id,id] [--project <folder>]           a one-time pairing link (5 minutes, single use)
//   devices                                            the paired devices
//   revoke <device id>                                 unpair a device (a running agent ends its session within 2 s)
//   run                                                connect to botlingd and the relay, serve paired devices
//
// Common: --server-data <botlingd data folder> (default $BOTLING_SERVER_DATA_DIR), --state <folder> (default
// <server data>/remote-v1).
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { DeviceStore, encodePairLink, initHost, readHost, roomOfKey, type DeviceScope } from "./devices";

interface Args { command: string; positional: string[]; flags: Map<string, string> }

function parseArgs(argv: string[]): Args {
  const [command = "help", ...rest] = argv;
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg.startsWith("--")) {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      flags.set(arg.slice(2), value);
      i++;
    } else positional.push(arg);
  }
  return { command, positional, flags };
}

function serverData(args: Args): string | null {
  const dir = args.flags.get("server-data") ?? process.env.BOTLING_SERVER_DATA_DIR;
  return dir ? resolve(dir) : null;
}

function stateDir(args: Args): string {
  const explicit = args.flags.get("state");
  if (explicit) return resolve(explicit);
  const server = serverData(args);
  if (!server) throw new Error("give --state <folder> or --server-data <botlingd data folder>");
  return join(server, "remote-v1");
}

/** The page's address for a relay address: wss://host/ws → https://host/ (ws:// on loopback → http://). */
export function pageOrigin(relay: string): string {
  const url = new URL(relay);
  return `${url.protocol === "wss:" ? "https:" : "http:"}//${url.host}/`;
}

async function run(args: Args): Promise<void> {
  const dir = stateDir(args);
  const config = readHost(dir);
  if (!config) throw new Error(`not set up: run \`init\` first (${dir}/host.json is missing)`);
  const server = serverData(args) ?? resolve(dir, "..");
  const log = (text: string) => process.stdout.write(`${new Date().toISOString()} ${text}\n`);
  const [{ SqliteFeStorage }, { unixDial }, { DaemonLink }, { RemoteGateway }, { HostLink }, { Journal }, { Uploads }, { KeepAwake, anyWorking }] = await Promise.all([
    import("../fe-link/sqlite-storage"), import("../fe-link/unix-dial"), import("./daemon-port"), import("./gateway"),
    import("./host-link"), import("./journal"), import("./uploads"), import("./keep-awake"),
  ]);
  const tokenFile = join(server, "botlingd.token");
  const daemon = await DaemonLink.open({
    storage: new SqliteFeStorage(join(dir, "fe-link.sqlite")),
    dial: unixDial({ path: process.env.BOTLING_SERVER_SOCKET || join(server, "botlingd.sock") }),
    token: () => { try { return readFileSync(tokenFile, "utf8").trim() || undefined; } catch { return undefined; } },
    log,
  });
  const devices = new DeviceStore(dir);
  // The gateway ties the journal to the outbox as stored (reconcile) before botlingd is reached.
  const gateway = new RemoteGateway({ hostId: config.hostId, hostName: config.hostName, devices, journal: new Journal(dir), daemon,
    serverData: server, uploads: new Uploads({ serverData: server, stateDir: dir }), log });
  daemon.start();
  let keepAwake: InstanceType<typeof KeepAwake> | null = null;
  const link = new HostLink({ config, devices, gateway, log, onDevice: () => keepAwake?.poke() });
  link.start();
  // Displaced (another agent has the room): nothing here is reachable, so no reason is left; a held caffeinate is let go
  // at the first poll after the grace time.
  keepAwake = new KeepAwake({
    connected: () => !link.displaced && link.devices > 0,
    working: async () => !link.displaced && anyWorking(await daemon.listed()),
    log,
  });
  keepAwake.start();
  process.on("exit", () => keepAwake?.stop());
  log(`remote: host ${config.hostName} (${config.hostId}) connecting to ${new URL(config.relay).host}`);
  const stop = () => { keepAwake?.stop(); link.stop(); void daemon.close().then(() => process.exit(0)); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const out = (text: string) => process.stdout.write(`${text}\n`);
  switch (args.command) {
    case "init": {
      const name = args.flags.get("name");
      const relay = args.flags.get("relay");
      if (!name || !relay) throw new Error("init needs --name and --relay");
      const config = initHost(stateDir(args), { hostName: name, relay });
      out(`host ${config.hostName} (${config.hostId}) set up.`);
      out(`room id (give it to the relay's --rooms): ${roomOfKey(config.roomKey)}`);
      return 0;
    }
    case "room": {
      const config = readHost(stateDir(args));
      if (!config) throw new Error("not set up");
      out(roomOfKey(config.roomKey));
      return 0;
    }
    case "pair": {
      const dir = stateDir(args);
      const config = readHost(dir);
      if (!config) throw new Error("not set up");
      const bots = args.flags.get("bots");
      const scope: DeviceScope = { bots: bots ? bots.split(",").map((id) => id.trim()).filter(Boolean) : "*", project: args.flags.get("project") ? resolve(args.flags.get("project")!) : null };
      const { secret, expiresAt } = new DeviceStore(dir).createOffer(scope);
      const fragment = encodePairLink({ v: 1, relayRoom: roomOfKey(config.roomKey), hostId: config.hostId, hostName: config.hostName, secret });
      out(`${pageOrigin(config.relay)}#pair=${fragment}`);
      out(`valid until ${new Date(expiresAt).toISOString()}, once. A running agent offers it to the relay within 2 s.`);
      return 0;
    }
    case "devices": {
      for (const device of new DeviceStore(stateDir(args)).list()) {
        const state = device.revokedAt ? "revoked" : device.expiresAt <= Date.now() ? "expired" : "active";
        out(`${device.id}  ${state}  ${device.name}  bots=${device.bots === "*" ? "*" : device.bots.join(",")}${device.project ? ` project=${device.project}` : ""}  until ${new Date(device.expiresAt).toISOString()}`);
      }
      return 0;
    }
    case "revoke": {
      const id = args.positional[0];
      if (!id) throw new Error("revoke needs a device id");
      if (!new DeviceStore(stateDir(args)).revoke(id)) throw new Error(`no active device ${id}`);
      out(`revoked ${id}`);
      return 0;
    }
    case "run": await run(args); return -1;
    default:
      out("usage: agent.cjs init|room|pair|devices|revoke|run [--state <folder>] [--server-data <botlingd data folder>]");
      return args.command === "help" ? 0 : 2;
  }
}

if (typeof require !== "undefined" && typeof module !== "undefined" && require.main === module) {
  main(process.argv.slice(2)).then((code) => { if (code >= 0) process.exitCode = code; }, (error: unknown) => {
    process.stderr.write(`remote: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}
