import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { PilotEvent } from "../../src/contract/pilot";
import { PilotSocket } from "../../src/main-v3/pilot/socket";
import { sshPilotTarget, startSshForward } from "../../src/main-v3/pilot/ssh";

type Launch = NonNullable<Parameters<typeof startSshForward>[2]>;

const env = { BOTLING_CORE_V5_SSH_HOST: "operator@botling.example", BOTLING_CORE_V5_SSH_SOCKET: "/home/operator/.botling/botling.sock" };
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function root() {
  const path = realpathSync.native(mkdtempSync("/tmp/btl-ssh-"));
  cleanups.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

it("treats absent SSH settings as local and refuses partial, unsafe or conflicting settings", () => {
  expect(sshPilotTarget({})).toBeUndefined();
  expect(sshPilotTarget(env)).toEqual({ host: env.BOTLING_CORE_V5_SSH_HOST, socket: env.BOTLING_CORE_V5_SSH_SOCKET, port: "22" });
  for (const host of ["", "-F", "user@-F", "user\n@host", "a@host -t", "ssh://host", "a@b@host"]) {
    expect(() => sshPilotTarget({ ...env, BOTLING_CORE_V5_SSH_HOST: host })).toThrow(/SSH configuration/);
  }
  for (const socket of ["", "relative/botling.sock", "/tmp/../botling.sock", "/tmp/./botling.sock",
    "/tmp//botling.sock", "/tmp/a:b/botling.sock", "/tmp/a'b/botling.sock", "/tmp/other.sock", "/" + "x".repeat(103) + "/botling.sock"]) {
    expect(() => sshPilotTarget({ ...env, BOTLING_CORE_V5_SSH_SOCKET: socket })).toThrow(/SSH configuration/);
  }
  for (const port of ["", "0", "01", "-1", "65536", "22 -R"]) {
    expect(() => sshPilotTarget({ ...env, BOTLING_CORE_V5_SSH_PORT: port })).toThrow(/SSH configuration/);
  }
  for (const partial of [
    { BOTLING_CORE_V5_SSH_PORT: "2222" }, { BOTLING_CORE_V5_SSH_HOST: "host" },
    { BOTLING_CORE_V5_SSH_SOCKET: env.BOTLING_CORE_V5_SSH_SOCKET },
    { ...env, BOTLING_CORE_V5_EXTERNAL_STATE: "/tmp/local" },
  ]) expect(() => sshPilotTarget(partial)).toThrow(/SSH configuration/);
});

it.each([":", "%", "\n"])("rejects ambiguous local SSH paths before spawning (%j)", (char) => {
  const path = join(root(), "state" + char + "dir");
  mkdirSync(path, { mode: 0o700 });
  const launch = vi.fn<Launch>();
  expect(() => startSshForward(path, sshPilotTarget(env)!, launch)).toThrow(/local SSH socket path/);
  expect(launch).not.toHaveBeenCalled();
  expect(readdirSync(path)).toEqual([]);
});

// Exercise the production command in a child with the real validator and real byte streams;
// use a local Unix proxy in place of the SSH transport so this fixture needs no sshd or credentials.
const proxy = `
const { spawn } = require("node:child_process");
const net = require("node:net");
const [local, remote, command, mode] = process.argv.slice(1);
const check = spawn("/bin/sh", ["-c", command], {stdio: ["pipe", "pipe", "ignore"]});
const peers = new Set();
const server = net.createServer(peer => {
  const upstream = net.createConnection(remote);
  for (const stream of [peer, upstream]) {
    peers.add(stream);
    stream.on("error", () => stream.destroy());
    stream.on("close", () => peers.delete(stream));
  }
  peer.on("close", () => upstream.destroy());
  upstream.on("close", () => peer.destroy());
  peer.pipe(upstream).pipe(peer);
});
server.listen(local, () => {
  require("node:fs").chmodSync(local, Number(mode));
  check.stdout.pipe(process.stdout);
});
check.on("close", code => {
  for (const peer of peers) peer.destroy();
  server.close(() => process.exit(code));
});
process.stdin.pipe(check.stdin);
`;

async function serverAt(path: string, handler: (req: IncomingMessage, res: ServerResponse) => void, mode = 0o600) {
  const server = createServer(handler);
  server.listen(path);
  await once(server, "listening");
  chmodSync(path, mode);
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  return server;
}

function connect(rootPath: string, remote: string, retryMs = 20, mode = 0o600) {
  const target = sshPilotTarget({ ...env, BOTLING_CORE_V5_SSH_SOCKET: remote, BOTLING_CORE_V5_SSH_PORT: "2222" })!;
  const children: ChildProcess[] = [];
  const ssh = vi.fn<Launch>();
  ssh.mockImplementation((command, argv) => {
    expect(command).toBe("/usr/bin/ssh");
    expect(argv.slice(0, 3)).toEqual(["-F", "/dev/null", "-T"]);
    for (const option of ["BatchMode=yes", "StrictHostKeyChecking=yes", "ExitOnForwardFailure=yes",
      "StreamLocalBindMask=0177", "StreamLocalBindUnlink=no", "ControlMaster=no", "EscapeChar=none"]) {
      expect(argv[argv.indexOf(option) - 1]).toBe("-o");
    }
    expect(argv.filter((arg) => ["-L", "-R", "-D", "-W"].includes(arg))).toEqual(["-L"]);
    const i = argv.indexOf("-L");
    const forward = argv[i + 1];
    const [local, endpoint, extra] = forward.split(":");
    expect(endpoint).toBe(remote);
    expect(extra).toBeUndefined();
    expect(argv.slice(i - 2, i)).toEqual(["-p", "2222"]);
    expect(argv.slice(i + 2, -1)).toEqual(["--", env.BOTLING_CORE_V5_SSH_HOST]);
    expect(lstatSync(dirname(local)).mode & 0o777).toBe(0o700);
    const previous = children.at(-1);
    if (previous) expect(previous.exitCode !== null || previous.signalCode !== null).toBe(true);
    const child = spawn(process.execPath, ["-e", proxy, local, endpoint, argv.at(-1)!, String(mode)], {
      env: { ...process.env, PATH: dirname(process.execPath) + ":" + process.env.PATH },
      stdio: ["pipe", "pipe", "ignore"],
    });
    children.push(child);
    return child;
  });
  const forward = startSshForward(rootPath, target, ssh, retryMs);
  cleanups.push(forward.close);
  const client = new PilotSocket(forward.socketPath, 15, forward);
  cleanups.push(() => client.close());
  const events: PilotEvent[] = [];
  client.subscribe((event) => events.push(event));
  return { forward, events, children, client };
}

it("validates the forwarded protocol and socket at use, then reconnects after SSH exits and removes the listener on quit", async () => {
  const path = join(root(), "botling.sock");
  let sshUnix = false;
  const received: string[] = [];
  await serverAt(path, (req, res) => {
    expect(req.headers.host).toBe("localhost");
    received.push(req.url ?? "");
    if (req.url === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("event: ready\ndata: {}\n\n");
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(req.url === "/api/capabilities" ? { desktopProtocol: 1, sshUnix } : []));
    }
  });
  const { client, forward, children, events } = connect(root(), path);
  await vi.waitFor(() => expect(received).toContain("/api/capabilities"));
  expect(received).not.toContain("/api/events");
  await expect(client.post({ type: "bots" })).resolves.toMatchObject({ status: 503 });
  sshUnix = true;
  await vi.waitFor(() => expect(events).toContainEqual({ type: "ready" }));
  await expect(client.post({ type: "bots" })).resolves.toEqual({ ok: true, value: [] });

  chmodSync(forward.socketPath, 0o666);
  await expect(client.post({ type: "bots" })).resolves.toMatchObject({ status: 503 });
  chmodSync(forward.socketPath, 0o600);
  chmodSync(dirname(forward.socketPath), 0o755);
  await expect(client.post({ type: "bots" })).resolves.toMatchObject({ status: 503 });
  chmodSync(dirname(forward.socketPath), 0o700);

  events.length = 0;
  const child = children[0];
  child.kill("SIGKILL");
  await once(child, "close");
  expect(forward.available()).toBe(false);
  await vi.waitFor(() => {
    expect(children).toHaveLength(2);
    expect(events.at(-1)).toEqual({ type: "ready" });
  });
  expect(events).toContainEqual({ type: "offline" });
  const retired = children[1];
  await forward.close();
  expect(retired.exitCode !== null || retired.signalCode !== null).toBe(true);
  expect(existsSync(dirname(forward.socketPath))).toBe(false);
  expect(await client.post({ type: "bots" })).toMatchObject({ status: 503 });
});

it.each(["remote socket mode", "remote socket symlink", "remote state mode", "remote parent alias", "remote writable ancestor"])(
  "fails closed on %s before the HTTP capability probe", async (boundary) => {
    const base = root();
    const parent = join(base, "parent");
    const state = join(parent, "state");
    mkdirSync(parent, { mode: 0o700 });
    mkdirSync(state, { mode: 0o700 });
    const path = join(state, "botling.sock");
    const alias = join(base, "alias");
    const received = vi.fn();
    if (boundary === "remote socket symlink") {
      const real = join(state, "actual.sock");
      await serverAt(real, received);
      symlinkSync(real, path);
    } else {
      await serverAt(path, received, boundary === "remote socket mode" ? 0o660 : 0o600);
    }
    if (boundary === "remote state mode") chmodSync(state, 0o750);
    if (boundary === "remote writable ancestor") chmodSync(parent, 0o777);
    if (boundary === "remote parent alias") symlinkSync(parent, alias);
    const { forward, children, events } = connect(root(), boundary === "remote parent alias" ? join(alias, "state", "botling.sock") : path, 5_000);
    const [code] = await once(children[0], "close");
    expect(code).toBe(1);
    expect(forward.available()).toBe(false);
    expect(events).not.toContainEqual({ type: "ready" });
    expect(received).not.toHaveBeenCalled();
    await forward.close();
    expect(existsSync(dirname(forward.socketPath))).toBe(false);
  },
);
