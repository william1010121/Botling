// The SSH transport to one satellite (docs/remote-server-ssh.md, "SSH handling"): the user's own OpenSSH, Botling's own
// ControlMaster, and every later step (`-O check|forward|cancel|exit`, an exec, the `peer.token` read) riding that master.
//
// Rules this file holds, each with a test in test/unit/satellite-ssh.test.ts:
// - argv only. ssh is spawned with an argument list, never through a local shell. The one string that is a shell
//   command is the remote command, and it is built by `sh` below, which quotes every value it is given.
// - The alias passes ALIAS_PATTERN, does not start with "-", and always comes right after "--" (CVE-2023-51385);
//   a bad alias is refused before anything is spawned.
// - Every ssh run carries FIXED_OPTIONS (BatchMode, strict host keys, no host-key updates, no agent, X11, tunnel or
//   config forwardings, no local or remote command from the user's config, no TTY, no DNS host keys, 0600 sockets).
//   One exception, measured with `ssh -G`: ClearAllForwardings=yes also clears a `-L` given on the same command line, so
//   `-O forward` / `-O cancel` run with `-F /dev/null` instead (no user config is read at all, so none of its
//   forwardings can ride along to the master) and without ClearAllForwardings.
// - The master is ours: its control socket sits in a 0700 folder under the primary's data folder with a short hashed
//   name, never a ControlPath from the user's config. Clients use ControlMaster=no and a ProxyCommand that fails, so
//   when the master is gone they fail instead of opening a TCP connection of their own (the connection budget is the
//   supervisor's, R05).
// - A secret read (`peer.token`) is piped into memory; it is never in argv, a log line or an error text (L-015).
// - A new master starts only after the old master's process group is confirmed gone (CS-15).
//
// What is not here: backoff, the connection budget, stop states and the SSH_AUTH_SOCK choice (R05 passes `env`).
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, type Stats } from "node:fs";
import { isAbsolute, join } from "node:path";
import { shellQuote } from "../../core/shot-command";
import { endTree, processTreeAdapter, type ManagedProcess, type ProcessTreeAdapter } from "../../core/process/tree";

/** The system OpenSSH (user decision 2026-12-15: system OpenSSH only). */
export const SYSTEM_SSH = "/usr/bin/ssh";

/** A `Host` alias Botling will pass to ssh. Anything else (`;`, `$()`, `%`, spaces, a leading "-") is refused. */
export const ALIAS_PATTERN = /^[A-Za-z0-9._-]+$/;
const ALIAS_MAX = 255;

/**
 * The longest socket path we create. sockaddr_un.sun_path is 104 bytes on macOS (108 on Linux) including the NUL, and
 * ssh binds the control socket first under `<ControlPath>.<16 hex digits>` before renaming it, so the ControlPath
 * itself must leave 17 bytes for that suffix.
 */
export const SOCKET_PATH_MAX = 103;
export const CONTROL_SUFFIX_ROOM = 17;

/** Options every ssh run carries. Command-line options win over ~/.ssh/config (ssh takes the first value it sees). */
const CLEAR_FORWARDINGS = "ClearAllForwardings=yes";
export const FIXED_OPTIONS: readonly string[] = [
  "-o", "BatchMode=yes",
  "-o", "StrictHostKeyChecking=yes",
  "-o", "UpdateHostKeys=no",
  "-o", "VerifyHostKeyDNS=no",
  "-o", "ForwardAgent=no",
  "-o", "ForwardX11=no",
  "-o", CLEAR_FORWARDINGS,
  "-o", "GatewayPorts=no",
  "-o", "Tunnel=no",
  "-o", "PermitLocalCommand=no",
  "-o", "RemoteCommand=none",
  "-o", "RequestTTY=no",
  "-o", "ExitOnForwardFailure=yes",
  "-o", "StreamLocalBindMask=0177",
  "-o", "StreamLocalBindUnlink=yes",
  "-o", "ServerAliveInterval=15",
  "-o", "ServerAliveCountMax=3",
];

/** FIXED_OPTIONS for `-O forward` / `-O cancel`, which run with `-F /dev/null` (see the head of this file). */
const FORWARD_OPTIONS: readonly string[] = FIXED_OPTIONS.filter((value, i, all) => value !== CLEAR_FORWARDINGS && all[i + 1] !== CLEAR_FORWARDINGS);

/** Only the master: it owns the TCP connection. Never `-R`. */
const MASTER_OPTIONS: readonly string[] = ["-M", "-N", "-o", "ControlMaster=yes", "-o", "ControlPersist=no", "-o", "ConnectTimeout=15"];

/**
 * Every other run: ride the master or fail. With ControlMaster=yes a client finding the socket taken would connect on its
 * own; with ControlMaster=no and a dead master ssh falls back to a direct connection, which `ProxyCommand=false` ends.
 */
const CLIENT_OPTIONS: readonly string[] = ["-o", "ControlMaster=no", "-o", "ProxyCommand=false"];

export type SshErrorKind = "alias" | "path" | "socket" | "busy" | "no-master" | "spawn" | "exit" | "timeout" | "output";

export class SshError extends Error {
  constructor(readonly kind: SshErrorKind, message: string) {
    super(message);
    this.name = "SshError";
  }
}

/** Returns the alias when ssh may be given it; throws SshError("alias") otherwise. Nothing is spawned for a bad alias. */
export function checkAlias(alias: unknown): string {
  if (typeof alias !== "string" || alias.length === 0 || alias.length > ALIAS_MAX || alias.startsWith("-") || !ALIAS_PATTERN.test(alias)) {
    throw new SshError("alias", `Not a usable ssh host alias: ${oneLine(String(alias))}`);
  }
  return alias;
}

/** A remote command line whose every interpolated value is one single-quoted word. Build it only with `sh`. */
export interface RemoteCommand {
  readonly text: string;
  readonly brand: "RemoteCommand";
}

/**
 * sh`cat -- ${path}`: the template's literal parts are trusted text written in this repo; every value becomes one
 * POSIX single-quoted word. A value with a NUL cannot be passed to a shell and is refused.
 */
export function sh(parts: TemplateStringsArray, ...values: (string | number)[]): RemoteCommand {
  let text = parts[0] ?? "";
  values.forEach((value, i) => {
    const word = String(value);
    if (word.includes("\0")) throw new SshError("output", "A value for the remote command holds a NUL byte.");
    text += shellQuote(word) + (parts[i + 1] ?? "");
  });
  return { text, brand: "RemoteCommand" };
}

/** Text from ssh (stderr) as one clean, short line for an error or a log (L-004). */
function oneLine(text: string, max = 300): string {
  // eslint-disable-next-line no-control-regex
  const escape = (c: string) => (c === "\n" || c === "\r" || c === "\t" ? " " : `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, escape).replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

const socketThere = (path: string) => { try { return lstatSync(path).isSocket(); } catch { return false; } };

const isOwnPrivate = (st: Stats) => (typeof process.getuid !== "function" || st.uid === process.getuid()) && (st.mode & 0o077) === 0;

/**
 * Makes `<dataDir>/ssh` a real folder, owned by us, mode 0700, and returns it. A link, a file or another owner's folder
 * there is refused; a folder of ours with wider bits is narrowed.
 */
export function controlFolder(dataDir: string): string {
  const dir = join(dataDir, "ssh");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let st = lstatSync(dir);
  if (!st.isDirectory()) throw new SshError("path", `${dir} is not a folder.`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new SshError("path", `${dir} belongs to another user.`);
  if ((st.mode & 0o777) !== 0o700) {
    chmodSync(dir, 0o700);
    st = lstatSync(dir);
    if (!st.isDirectory() || (st.mode & 0o777) !== 0o700) throw new SshError("path", `${dir} could not be made private (0700).`);
  }
  return dir;
}

/**
 * Short, stable, per-alias socket names: 16 hex digits of sha256(alias), so a long alias never lengthens the path.
 * ssh expands `%` tokens and `${VAR}` in a ControlPath (`-S`) and in a forward's local socket path, and `~` at the start:
 * a data folder with those would make ssh bind somewhere other than the path we check, so it is refused.
 */
export function socketPaths(dataDir: string, alias: string): { control: string; forward: string } {
  if (!isAbsolute(dataDir) || /[%$]/.test(dataDir)) {
    throw new SshError("path", `The data folder cannot hold an ssh control socket (it must be absolute, without "%" or "$"): ${oneLine(dataDir)}`);
  }
  const id = createHash("sha256").update(checkAlias(alias)).digest("hex").slice(0, 16);
  const dir = join(dataDir, "ssh");
  const control = join(dir, `${id}.cm`);
  const forward = join(dir, `${id}.sock`);
  if (Buffer.byteLength(control) > SOCKET_PATH_MAX - CONTROL_SUFFIX_ROOM || Buffer.byteLength(forward) > SOCKET_PATH_MAX) {
    throw new SshError("path", `The data folder's path is too long for an ssh control socket (${Buffer.byteLength(control)} bytes): ${dir}`);
  }
  return { control, forward };
}

/** One ssh run, by kind. */
export type SshRun =
  | { kind: "resolve" }
  | { kind: "master" }
  | { kind: "control"; op: "check" | "exit" }
  | { kind: "forward"; op: "forward" | "cancel"; spec: string }
  | { kind: "exec"; command: RemoteCommand };

/**
 * The argv of one ssh run against `alias` through our control socket `control`: the only place argv is built. The
 * alias is checked again here and always stands right after "--"; an exec's remote command is the one word after it.
 */
export function sshArgv(alias: string, control: string, run: SshRun, configFile?: string): string[] {
  checkAlias(alias);
  const head = [...(configFile ? ["-F", configFile] : []), "-S", control, ...FIXED_OPTIONS];
  switch (run.kind) {
    case "resolve": return ["-G", ...head, "--", alias];
    case "master": return [...MASTER_OPTIONS, ...head, "--", alias];
    case "control": return ["-O", run.op, ...head, ...CLIENT_OPTIONS, "--", alias];
    case "forward": return ["-O", run.op, "-L", run.spec, "-F", "/dev/null", "-S", control, ...FORWARD_OPTIONS, ...CLIENT_OPTIONS, "--", alias];
    case "exec": return ["-T", ...head, ...CLIENT_OPTIONS, "--", alias, run.command.text];
  }
}

/** A remote socket path for `-L local:remote`: absolute, no ":" (the forward separator), no spaces or control characters. */
const REMOTE_SOCKET_PATTERN = /^\/[A-Za-z0-9._/@+-]{1,200}$/;

export interface SshTransportOptions {
  alias: string;
  /** The primary's data folder. Our control and forward sockets live in `<dataDir>/ssh` (0700). */
  dataDir: string;
  /** The ssh program; default the system OpenSSH. */
  ssh?: string;
  /** An ssh config file (`-F`) instead of ~/.ssh/config; default none. */
  configFile?: string;
  /** Where a log line goes (alias, step, exit code, ssh's own message). Never given output of a secret read. */
  log?: (line: string) => void;
  /** Told when the master's process group is gone, whatever ended it. */
  onMasterGone?: () => void;
  adapter?: ProcessTreeAdapter;
}

export interface RunResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

export interface ExecOptions {
  /** Bytes written to the remote command's stdin (values that should not be on its command line). */
  stdin?: Buffer | string;
  timeoutMs?: number;
  /** Most stdout bytes kept; more makes the run fail with SshError("output"). Default 1 MiB. */
  maxStdout?: number;
  /** The run reads a secret: its output never reaches the log, and no error text carries stdout or stderr. */
  secret?: boolean;
}

export type MasterState = "none" | "starting" | "live" | "retiring";

const STDERR_KEEP = 4096;
const DEFAULT_TIMEOUT_MS = 20_000;
const MASTER_READY_MS = 30_000;
const STOP_GRACE_MS = 2_000;
const SECRET_MAX = 4096;

export class SshTransport {
  readonly alias: string;
  readonly dataDir: string;
  private readonly program: string;
  private readonly adapter: ProcessTreeAdapter;
  private master: ManagedProcess | undefined;
  private state: MasterState = "none";
  private retiring: Promise<boolean> | undefined;

  constructor(private readonly options: SshTransportOptions) {
    this.alias = checkAlias(options.alias);
    this.dataDir = options.dataDir;
    this.program = options.ssh ?? SYSTEM_SSH;
    this.adapter = options.adapter ?? processTreeAdapter();
    socketPaths(this.dataDir, this.alias); // a data folder too long for the socket fails here, before any spawn
  }

  get masterState(): MasterState {
    return this.state;
  }

  get forwardSocket(): string {
    return socketPaths(this.dataDir, this.alias).forward;
  }

  private argv(run: SshRun): string[] {
    return sshArgv(this.alias, socketPaths(this.dataDir, this.alias).control, run, this.options.configFile);
  }

  private log(line: string): void {
    this.options.log?.(`ssh ${this.alias}: ${line}`);
  }

  /** One ssh run to its end (not the master). stdout is kept as bytes, stderr as text for the error message. */
  private run(args: string[], opts: ExecOptions & { env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
    const { timeoutMs = DEFAULT_TIMEOUT_MS, maxStdout = 1 << 20 } = opts;
    return new Promise((resolve, reject) => {
      let child: ManagedProcess;
      try {
        child = this.adapter.spawn(this.program, args, { env: opts.env ?? process.env });
      } catch (error) {
        reject(new SshError("spawn", `Could not start ${this.program}: ${oneLine((error as Error).message)}`));
        return;
      }
      const out: Buffer[] = [];
      let outBytes = 0;
      let err = "";
      let failure: SshError | undefined;
      const end = (why: SshError) => {
        failure ??= why;
        void child.terminate({ graceMs: 500 });
      };
      const timer = setTimeout(() => end(new SshError("timeout", `ssh to ${this.alias} did not finish within ${timeoutMs} ms.`)), timeoutMs);
      child.child.stdout.on("data", (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes > maxStdout) end(new SshError("output", `ssh to ${this.alias} sent more than ${maxStdout} bytes.`));
        else out.push(chunk);
      });
      child.child.stderr.setEncoding("utf8");
      child.child.stderr.on("data", (chunk: string) => {
        if (err.length < STDERR_KEEP) err += chunk.slice(0, STDERR_KEEP - err.length);
      });
      child.child.on("error", (error) => end(new SshError("spawn", `Could not start ${this.program}: ${oneLine(error.message)}`)));
      child.child.stdin.on("error", () => { /* the remote end closed stdin early; its exit code tells */ });
      child.child.stdin.end(opts.stdin ?? "");
      child.child.on("close", (code) => {
        clearTimeout(timer);
        if (failure) reject(failure);
        else resolve({ code, stdout: Buffer.concat(out), stderr: err });
      });
    });
  }

  /** `ssh -G`: the options ssh would use for the alias (handles Include, Match, ProxyJump). Keys are lower case. */
  async resolve(): Promise<Map<string, string[]>> {
    const result = await this.run(this.argv({ kind: "resolve" }));
    if (result.code !== 0) throw new SshError("exit", `ssh -G ${this.alias} failed (exit ${result.code}): ${oneLine(result.stderr)}`);
    return parseSshG(result.stdout.toString("utf8"));
  }

  /**
   * Starts our master (`-N`, ControlMaster=yes) and resolves when `-O check` answers. Refused while an earlier master
   * of this transport is starting, live, or still exiting (CS-15: its group must be confirmed gone first).
   * `env` is the environment for this master only (R05 puts the freshly resolved SSH_AUTH_SOCK in it).
   */
  async startMaster(env: NodeJS.ProcessEnv = process.env): Promise<void> {
    if (this.state !== "none" || this.master) throw new SshError("busy", `The ssh master for ${this.alias} is ${this.state === "none" ? "still exiting" : this.state}.`);
    controlFolder(this.dataDir);
    const args = this.argv({ kind: "master" });
    let master: ManagedProcess;
    try {
      master = this.adapter.spawn(this.program, args, { env });
    } catch (error) {
      throw new SshError("spawn", `Could not start ${this.program}: ${oneLine((error as Error).message)}`);
    }
    this.master = master;
    this.state = "starting";
    this.log("master starting");
    let err = "";
    master.child.stderr.setEncoding("utf8");
    master.child.stderr.on("data", (chunk: string) => {
      if (err.length < STDERR_KEEP) err += chunk.slice(0, STDERR_KEEP - err.length);
    });
    master.child.stdout.resume();
    master.child.stdin.end();
    let exited = false;
    const closed = new Promise<void>((resolve) => master.child.on("close", () => { exited = true; resolve(); }));
    void closed.then(() => this.masterClosed(master));

    // Ready when ssh has bound the control socket and answers `-O check` on it; ask only once the socket is there.
    const { control } = socketPaths(this.dataDir, this.alias);
    const deadline = Date.now() + MASTER_READY_MS;
    while (!exited && Date.now() < deadline) {
      if (socketThere(control) && await this.check().catch(() => false)) {
        // CS-02: a stop() during the check made this master "retiring"; a passing check must not make it "live" again.
        if (this.master !== master || exited || this.state !== "starting") break;
        this.state = "live";
        this.log("master live");
        return;
      }
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 150))]);
    }
    const why = exited
      ? new SshError("exit", `ssh to ${this.alias} failed: ${oneLine(err) || `exit ${master.child.exitCode}`}`)
      : this.master !== master || this.state !== "starting"
        ? new SshError("exit", `The ssh master for ${this.alias} was stopped while it started.`)
        : new SshError("timeout", `ssh to ${this.alias} did not come up within ${MASTER_READY_MS / 1000} s.`);
    this.log(`master failed: ${why.message}`);
    await this.stop();
    throw why;
  }

  /** The master exited by itself (network, ServerAlive) or by stop(): free the slot only once its group is gone. */
  private masterClosed(master: ManagedProcess): void {
    // stop() already owns the retirement (and its grace); only an exit nobody asked for is retired here.
    if (this.master !== master || this.state === "retiring") return;
    this.state = "retiring";
    void this.retire(master);
  }

  private retire(master: ManagedProcess, graceMs = STOP_GRACE_MS): Promise<boolean> {
    this.retiring ??= (async () => {
      const gone = await endTree({ terminate: (grace) => master.terminate({ graceMs: grace }), gone: () => master.gone?.() }, graceMs);
      const released = gone && (await this.socketReleased(graceMs));
      this.retiring = undefined;
      if (!released) {
        this.log(gone ? "control socket still answers after the master's group exited" : "master group not confirmed gone");
        return false; // stays "retiring": the next stop() tries again, startMaster() stays refused
      }
      if (this.master === master) {
        this.master = undefined;
        this.state = "none";
        this.log("master gone");
        this.options.onMasterGone?.();
      }
      return true;
    })();
    return this.retiring;
  }

  /**
   * The second half of "confirmed gone" (docs/remote-server-ssh.md, CS-15): nothing answers `-O check` on our control
   * socket. A master that left its process group (ForkAfterAuthentication in the user's config daemonizes it) still
   * would, holding its TCP connection: it is told `-O exit` and asked again until `graceMs` runs out. A check that cannot
   * run counts as an answer (fail closed). No socket file, no spawn.
   */
  private async socketReleased(graceMs: number): Promise<boolean> {
    const { control } = socketPaths(this.dataDir, this.alias);
    const answers = async () => socketThere(control) && (await this.check().catch(() => true));
    if (!(await answers())) return true;
    this.log("a master outside its process group still answers; asking it to exit");
    const deadline = Date.now() + Math.max(graceMs, 1_000);
    do {
      await this.control("exit").catch(() => undefined);
      if (!(await answers())) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    return false;
  }

  /**
   * Ends the master: `-O exit`, then the whole process group (CS-15). True once the group is confirmed gone; false leaves
   * the transport "retiring" (startMaster refused) until a later stop() confirms it.
   */
  async stop(graceMs = STOP_GRACE_MS): Promise<boolean> {
    const master = this.master;
    if (!master) return true;
    if (this.state !== "retiring") {
      this.state = "retiring";
      await this.control("exit").catch(() => undefined);
    }
    return this.retiring ?? this.retire(master, graceMs);
  }

  /**
   * R-wire (CS-15 across a restart): true once no master answers on our control socket while this transport holds none
   * (one an earlier botlingd run left, whose group that run could not confirm gone, is told `-O exit` until `graceMs`
   * runs out). False while this transport holds a master of its own, or the old one still answers. No socket file, no
   * spawn: a clean start costs one stat.
   */
  async released(graceMs = STOP_GRACE_MS): Promise<boolean> {
    if (this.master || this.state !== "none") return false;
    return this.socketReleased(graceMs);
  }

  /** `ssh -O <op>` against our master. */
  private async control(op: "check" | "exit"): Promise<RunResult> {
    return this.run(this.argv({ kind: "control", op }), { timeoutMs: 10_000 });
  }

  /** Whether our master answers (`-O check`). Never opens a connection. */
  async check(): Promise<boolean> {
    return (await this.control("check")).code === 0;
  }

  private requireLive(): void {
    if (this.state !== "live") throw new SshError("no-master", `No live ssh master for ${this.alias} (${this.state}).`);
  }

  /**
   * Forwards the satellite's socket at `remoteSocket` to our 0600 socket in the 0700 control folder (`-O forward`) and
   * returns the local path. A socket that is not ours or not private is cancelled and refused.
   */
  async forward(remoteSocket: string): Promise<string> {
    if (!REMOTE_SOCKET_PATTERN.test(remoteSocket) || remoteSocket.split("/").includes("..")) {
      throw new SshError("path", `Not a usable remote socket path: ${oneLine(remoteSocket)}`);
    }
    this.requireLive();
    controlFolder(this.dataDir);
    const local = this.forwardSocket;
    const spec = `${local}:${remoteSocket}`;
    const result = await this.run(this.argv({ kind: "forward", op: "forward", spec }), { timeoutMs: 10_000 });
    if (result.code !== 0) throw new SshError("exit", `ssh -O forward for ${this.alias} failed (exit ${result.code}): ${oneLine(result.stderr)}`);
    let st: Stats | undefined;
    try { st = lstatSync(local); } catch { st = undefined; }
    if (!st || !st.isSocket() || !isOwnPrivate(st) || !isOwnPrivate(lstatSync(controlFolder(this.dataDir)))) {
      await this.cancelForward(remoteSocket).catch(() => undefined);
      throw new SshError("socket", `The forwarded socket for ${this.alias} is not a private (0600) socket of this user; forward cancelled.`);
    }
    this.log("forward on");
    return local;
  }

  /** `-O cancel` of a forward made by forward(). */
  async cancelForward(remoteSocket: string): Promise<void> {
    if (!REMOTE_SOCKET_PATTERN.test(remoteSocket)) throw new SshError("path", `Not a usable remote socket path: ${oneLine(remoteSocket)}`);
    const spec = `${this.forwardSocket}:${remoteSocket}`;
    const result = await this.run(this.argv({ kind: "forward", op: "cancel", spec }), { timeoutMs: 10_000 });
    if (result.code !== 0) throw new SshError("exit", `ssh -O cancel for ${this.alias} failed (exit ${result.code}): ${oneLine(result.stderr)}`);
    this.log("forward off");
  }

  /**
   * Runs `command` on the satellite over our master (never a connection of its own). Values go in through `sh` or on
   * `stdin`. A non-zero exit is returned, not thrown: the caller reads its own command's status.
   */
  async exec(command: RemoteCommand, opts: ExecOptions = {}): Promise<RunResult> {
    if (command?.brand !== "RemoteCommand") throw new SshError("output", "exec takes a command built with sh``.");
    this.requireLive();
    const result = await this.run(this.argv({ kind: "exec", command }), opts);
    this.log(opts.secret ? `exec (secret read) exit ${result.code}` : `exec exit ${result.code}${result.code ? `: ${oneLine(result.stderr)}` : ""}`);
    return result;
  }

  /**
   * Reads a small secret file on the satellite (`peer.token`) into memory with `cat`. The value is never in argv, a log
   * line or an error text; errors name the file only (L-015). Trailing line breaks are dropped; anything else that is
   * not printable ASCII is refused.
   */
  async readSecret(remotePath: string): Promise<string> {
    let result: RunResult;
    try {
      result = await this.exec(sh`cat -- ${remotePath}`, { secret: true, maxStdout: SECRET_MAX, timeoutMs: 10_000 });
    } catch (error) {
      const kind = error instanceof SshError ? error.kind : "exit";
      throw new SshError(kind, `Could not read ${oneLine(remotePath)} on ${this.alias} (${kind}).`);
    }
    const text = result.stdout.toString("latin1").replace(/[\r\n]+$/, "");
    result.stdout.fill(0);
    if (result.code !== 0) throw new SshError("exit", `Could not read ${oneLine(remotePath)} on ${this.alias} (exit ${result.code}).`);
    if (!/^[\x21-\x7e]{16,1024}$/.test(text)) throw new SshError("output", `${oneLine(remotePath)} on ${this.alias} does not hold a usable token.`);
    return text;
  }
}

/** `ssh -G` output ("key value" lines) as a map; a key that ssh prints several times (identityfile) keeps every value. */
export function parseSshG(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const line of text.split("\n")) {
    const match = /^(\S+)\s+(.*)$/.exec(line.trim());
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const list = out.get(key);
    if (list) list.push(match[2]!);
    else out.set(key, [match[2]!]);
  }
  return out;
}
