// Reading a live source's tail (contract/live-source.ts): a local file through one opened descriptor, or a remote file
// with the system OpenSSH (`tail -c` on the host). Nothing here decides when or whether to read: service.ts does, and it
// checks the user allowed the host right before it calls `sshTail`.
//
// ssh rules (as the satellites' transport, server/satellites/ssh.ts): argv only, never a local shell; the host was checked
// by parseLiveSource and comes right after "--"; the one remote command is built here with every value single-quoted;
// FIXED_OPTIONS (BatchMode, strict host keys, no forwarding …) on every run; a time limit and an output cap, and the
// whole process group ended on either.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { LIVE_TAIL_BYTES } from "../../contract/live-source";
import { processTreeAdapter, type ProcessTreeAdapter } from "../process/tree";
import { shellQuote } from "../shot-command";
import { FIXED_OPTIONS, SYSTEM_SSH } from "../../server/satellites/ssh";
import { masterEnv, systemAgentSources } from "../../server/satellites/supervisor";
import { cleanLine } from "./progress";
import type { LiveSource } from "../../contract/live-source";

/** Where a local source is: absolute, `~/…` (this user's home) or relative to the bot's folder. */
export function localPath(path: string, folder: string): string {
  if (path === "~" || path.startsWith("~/")) return join(homedir(), path.slice(1));
  return isAbsolute(path) ? path : join(folder, path);
}

/** A tail read from the middle of a file starts on its next whole line. */
function fromLineStart(text: string, cut: boolean): string {
  if (!cut) return text;
  const at = text.search(/\r\n|\r|\n/);
  return at < 0 ? text : text.slice(at + 1);
}

/**
 * The last `bytes` of a regular file, through the one descriptor it was opened with (CS-17): a folder or a FIFO is
 * refused without blocking (O_NONBLOCK, fstat). A symlink is followed: a source is any file the user's own runs write
 * (`latest.log -> run-3537.log` is common), with no folder it must stay inside, so there is nothing for a link to escape.
 */
export function readFileTail(path: string, bytes = LIVE_TAIL_BYTES): string {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(code === "ENOENT" ? "The file is not there (yet)." : `The file could not be opened (${code ?? "error"}).`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Not a regular file.");
    const start = Math.max(0, stat.size - bytes);
    const buffer = Buffer.alloc(Math.min(bytes, stat.size));
    let used = 0;
    while (used < buffer.length) {
      const count = readSync(fd, buffer, used, buffer.length - used, start + used);
      if (!count) break;
      used += count;
    }
    return fromLineStart(buffer.subarray(0, used).toString("utf8"), start > 0);
  } finally { closeSync(fd); }
}

/** The remote command: `tail -c N -- '<path>'`; a `~/` path is the remote `$HOME`, the rest still one quoted word. */
export function remoteTailCommand(path: string, bytes = LIVE_TAIL_BYTES): string {
  if (path.includes("\0")) throw new Error("A path with a NUL byte cannot be read.");
  const word = path.startsWith("~/") ? `"$HOME"/${shellQuote(path.slice(2))}` : shellQuote(path);
  return `tail -c ${bytes} -- ${word}`;
}

/** The ssh argv for one read: fixed options, then "--", the checked host, and the one remote command. */
export function sshTailArgv(host: string, path: string, bytes = LIVE_TAIL_BYTES): string[] {
  return [...FIXED_OPTIONS, "-o", "ConnectTimeout=8", "-T", "--", host, remoteTailCommand(path, bytes)];
}

export interface SshTailOptions {
  /** The ssh program (tests: a fake one); default the system OpenSSH. */
  ssh?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  adapter?: ProcessTreeAdapter;
  /** Aborting ends the run (its whole process group) and rejects: the service's dispose, so shutdown leaves no ssh. */
  signal?: AbortSignal;
}

const SSH_TIMEOUT_MS = 15_000;
const STDERR_KEEP = 2048;

/** The tail of `path` on `host` (already checked by parseLiveSource), or an error whose message is one clean line. */
export function sshTail(host: string, path: string, options: SshTailOptions = {}): Promise<string> {
  const { ssh = SYSTEM_SSH, timeoutMs = SSH_TIMEOUT_MS, adapter = processTreeAdapter() } = options;
  const args = sshTailArgv(host, path);
  const cap = LIVE_TAIL_BYTES + 4096;
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) { reject(new Error("Live sources have stopped.")); return; }
    let child: ReturnType<ProcessTreeAdapter["spawn"]>;
    try { child = adapter.spawn(ssh, args, { env: options.env ?? process.env }); }
    catch (error) { reject(new Error(`Could not start ssh: ${cleanLine((error as Error).message)}`)); return; }
    const out: Buffer[] = [];
    let size = 0, err = "";
    let failure: Error | undefined;
    const end = (why: Error) => { failure ??= why; void child.terminate({ graceMs: 500 }).catch(() => {}); };
    const timer = setTimeout(() => end(new Error(`ssh ${host} did not answer within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
    const abort = () => end(new Error("Live sources have stopped."));
    options.signal?.addEventListener("abort", abort, { once: true });
    child.child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > cap) end(new Error(`ssh ${host} sent more than ${cap} bytes.`));
      else out.push(chunk);
    });
    child.child.stderr.setEncoding("utf8");
    child.child.stderr.on("data", (chunk: string) => { if (err.length < STDERR_KEEP) err += chunk.slice(0, STDERR_KEEP - err.length); });
    child.child.on("error", (error) => end(new Error(`Could not start ssh: ${cleanLine(error.message)}`)));
    child.child.stdin.on("error", () => {});
    child.child.stdin.end();
    child.child.on("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      if (failure) { reject(failure); return; }
      if (code !== 0) {
        const said = err.split(/\r?\n/).map((line) => cleanLine(line)).filter(Boolean).at(-1);
        reject(new Error(`ssh ${host} failed (exit ${code})${said ? `: ${said}` : "."}`));
        return;
      }
      const text = Buffer.concat(out).toString("utf8");
      resolve(fromLineStart(text, size >= LIVE_TAIL_BYTES));
    });
  });
}

/** The env for one ssh read: our SSH_AUTH_SOCK if that socket is there now, else launchd's; never kept. */
export async function agentEnv(): Promise<NodeJS.ProcessEnv> {
  return (await masterEnv(new Map(), systemAgentSources)).env;
}

/** The ssh program and agent env a remote read uses (tests: a fake ssh). */
export interface ReadSsh { program?: string; env?: () => Promise<NodeJS.ProcessEnv> }

/**
 * Reads one source. A remote one first looks up the ssh agent (the only await), then asks `allowed` (the user's
 * approval of the host, and that a view still watches) right before the spawn: false refuses it, nothing runs.
 * `signal` ends a remote run under way.
 */
export async function readSource(source: LiveSource, folder: string, allowed: () => boolean, ssh: ReadSsh = {}, signal?: AbortSignal): Promise<string> {
  if (source.kind === "file") return readFileTail(localPath(source.path, folder));
  const env = await (ssh.env ?? agentEnv)();
  if (!allowed()) throw new Error(`Reading over ssh ${source.host} is not allowed now.`);
  return sshTail(source.host, source.path, { env, ...(ssh.program ? { ssh: ssh.program } : {}), ...(signal ? { signal } : {}) });
}
