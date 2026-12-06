import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { lstatSync, mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { pilotSocket, privateDirectory } from "./paths";

const marker = "botling-ssh-socket-verified";

// Runs inside the same SSH session that owns the forward. The account must be able
// to reach the exact private socket and must keep the session alive through stdin.
const remoteCheck = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const socket = process.argv[1];
const uid = process.getuid();
const privateDir = path.dirname(socket);
const info = fs.lstatSync(privateDir);
const endpoint = fs.lstatSync(socket);
if (fs.realpathSync.native(privateDir) !== privateDir || !info.isDirectory() || info.uid !== uid ||
    (info.mode & 0o077) !== 0 || !endpoint.isSocket() || endpoint.uid !== uid ||
    (endpoint.mode & 0o777) !== 0o600) process.exit(1);
for (let parent = path.dirname(privateDir); ; parent = path.dirname(parent)) {
  const ancestor = fs.lstatSync(parent);
  const stickyRoot = ancestor.uid === 0 && (ancestor.mode & 0o1000) !== 0;
  if (!ancestor.isDirectory() || (ancestor.uid !== uid && ancestor.uid !== 0) ||
      (!stickyRoot && (ancestor.mode & 0o022) !== 0)) process.exit(1);
  if (parent === "/") break;
}
process.stdout.write("\n${marker}\n");
process.stdin.resume();
`.trim();

export function sshPilotTarget(env: NodeJS.ProcessEnv) {
  const { BOTLING_CORE_V5_SSH_HOST: host, BOTLING_CORE_V5_SSH_SOCKET: socket,
    BOTLING_CORE_V5_SSH_PORT: configuredPort } = env;
  if (host === undefined && socket === undefined && configuredPort === undefined) return;
  const port = configuredPort ?? "22";
  const target = validateSshTarget(host, socket, port);
  if (env.BOTLING_CORE_V5_EXTERNAL_STATE !== undefined || !target) {
    throw new Error("Invalid core pilot SSH configuration.");
  }
  return target;
}

export function validateSshTarget(host: string | undefined, socket: string | undefined, port: string) {
  if (!host || !/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host) ||
      !socket || !/^\/(?:[A-Za-z0-9_.-]+\/)+botling\.sock$/.test(socket) ||
      socket.split("/").some((part) => part === "." || part === "..") || Buffer.byteLength(socket) >= 104 ||
      !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return;
  return { host, socket, port };
}

type Target = NonNullable<ReturnType<typeof sshPilotTarget>>;

type Launch = (program: string, args: string[], options: SpawnOptions) => ChildProcess;

export function startSshForward(root: string, target: Target, launch: Launch = spawn, retryMs = 1_000) {
  const parent = privateDirectory(root);
  const directory = mkdtempSync(join(parent, "ssh-"));
  const identity = lstatSync(directory);
  let socketPath: string;
  try {
    socketPath = pilotSocket(directory);
    if (/[:%\x00-\x1f\x7f]/.test(socketPath)) throw new Error("Invalid local SSH socket path.");
  } catch (error) {
    rmdirSync(directory);
    throw error;
  }

  let child: ChildProcess | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let verified = false;
  let stopping = false;
  let resolveStop: (() => void) | undefined;
  let stopped: Promise<void> | undefined;

  function sameDirectory() {
    try {
      const current = lstatSync(directory);
      return current.dev === identity.dev && current.ino === identity.ino && privateDirectory(directory) === directory;
    } catch { return false; }
  }

  function removeSocket() {
    if (!sameDirectory()) return;
    const socket = lstatSync(socketPath, { throwIfNoEntry: false });
    if (socket?.isSocket() && socket.uid === process.getuid?.()) unlinkSync(socketPath);
  }

  function connect() {
    if (!sameDirectory()) return;
    const remote = "exec env -u NODE_OPTIONS -u NODE_PATH node -e '" + remoteCheck.replaceAll("'", "'\\''") + "' -- '" + target.socket + "'";
    const args = [
      "-F", "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
      "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5",
      "-o", "ServerAliveCountMax=3", "-o", "StreamLocalBindMask=0177", "-o", "StreamLocalBindUnlink=no",
      "-o", "ControlMaster=no", "-o", "EscapeChar=none",
      "-p", target.port, "-L", socketPath + ":" + target.socket, "--", target.host, remote,
    ];
    const attempt = child = launch("/usr/bin/ssh", args, { stdio: ["pipe", "pipe", "ignore"] });
    let tail = "";
    const readyLine = "\n" + marker + "\n";
    attempt.stdin?.on("error", () => attempt.stdin?.destroy());
    attempt.on("error", () => { verified = false; });
    const deadline = setTimeout(() => attempt.kill("SIGKILL"), 15_000);
    attempt.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stopping || verified) return;
      const combined = tail + chunk;
      if (combined.includes(readyLine)) {
        verified = true;
        clearTimeout(deadline);
      }
      tail = combined.slice(-readyLine.length);
    });
    attempt.once("exit", () => { verified = false; });
    attempt.once("close", () => {
      clearTimeout(deadline);
      verified = false;
      child = undefined;
      if (stopping) {
        resolveStop?.();
        return;
      }
      try { removeSocket(); }
      catch {
        process.stderr.write("Core pilot could not remove its SSH socket.\n");
        return;
      }
      retry = setTimeout(connect, retryMs);
    });
  }

  connect();
  return {
    socketPath,
    available: () => verified && !stopping && sameDirectory(),
    close: () => stopped ??= (async () => {
      stopping = true;
      clearTimeout(retry);
      if (child) {
        const attempt = child;
        const closed = new Promise<void>((resolve) => { resolveStop = resolve; });
        attempt.stdin?.end();
        attempt.kill("SIGTERM");
        const deadline = setTimeout(() => attempt.kill("SIGKILL"), 2_000);
        try { await closed; }
        finally { clearTimeout(deadline); }
      }
      removeSocket();
      if (sameDirectory() && !lstatSync(socketPath, { throwIfNoEntry: false })) rmdirSync(directory);
    })(),
  };
}
