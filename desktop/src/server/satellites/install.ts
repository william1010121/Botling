// Installer, part I (card R07; docs/remote-server-ssh.md "Setup and version match", steps 1–3): platform check, the
// pinned Node, the satellite bundle, and the atomic `current` switch. Every remote step is one exec on the app's own
// master (ssh.ts); every value goes in through `sh` (one single-quoted word) or on stdin, never pasted into a command.
//
// Layout on the satellite, all under its own data folder (default `~/.botling`, created 0700):
//   node-<pinned version>/      the pinned Node, unpacked from the tarball whose SHA-256 the app carries (node-pin.json)
//   app-<bundle sha256>/        one unpacked bundle, its `version` file = `<package version>+<bundle sha256>`
//   current -> app-<sha256>     a relative symlink, replaced by one rename(2) done by the pinned Node
//   install.lock                flock(1) lock held by the one exec that changes any of the above
//   .stage-XXXXXX/              a run's staging folder, removed on exit; a stale one is removed under the lock
//
// Guards (each with a test in test/unit/satellite-install.test.ts):
// - Linux only, x86_64 or aarch64, glibc >= 2.28; musl and anything else are refused before anything is written.
// - No sudo anywhere: every command runs as the SSH user, inside the data folder.
// - Node: only a tarball whose SHA-256 equals the pinned one is unpacked (never a SHASUMS file from the same site);
//   an upload from the Mac is checked here first and again on the satellite. The unpacked `node --version` must be the
//   pinned version.
// - Bundle: skipped only when `current/version` equals the full `<package version>+<sha256>` (CS-19: a different hash with
//   the same package version uploads); the local tgz must hash to the version's hash; the upload is checked on the
//   satellite with `sha256sum -c` before it is unpacked; the new folder's `--version` try-run must print the package
//   version; only then `current` is switched. A cut upload, a wrong hash or a failing try-run leaves `current`, the
//   folder it points at and the running service untouched (the service is never touched here at all; R08 restarts it).
// - One install at a time per satellite: the changing exec holds `install.lock` (flock, released by the kernel when the
//   exec dies, so a killed run leaves no stale lock). The version comparison is made again under the lock (CS-02).
// - The previous app folder is deleted only by removePrevious(), which R08 calls after the new service reports healthy;
//   it re-checks under the lock that the folder is not what `current` points at. "Points at" is the same folder by
//   dev:ino (`test -ef`), not the same link text, so `./app-…`, an absolute target or a chain of links is still current;
//   installBundle never deletes an existing `app-<hash>` that `current` resolves to either (exit 68, conflict).
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { sh, type RemoteCommand, type RunResult, type ExecOptions } from "./ssh";
import pinnedNode from "./node-pin.json";

/** What the installer needs from the transport (SshTransport fits). */
export interface InstallHost {
  readonly alias: string;
  exec(command: RemoteCommand, opts?: ExecOptions): Promise<RunResult>;
}

export type SatelliteTarget = "linux-x64" | "linux-arm64";

export interface NodePin {
  version: string;
  targets: Record<SatelliteTarget, { file: string; sha256: string }>;
}

export interface SatellitePlatform {
  target: SatelliteTarget;
  glibc: string;
  home: string;
}

export interface SatelliteBundle {
  /** satellite.tgz from scripts/pack-satellite.mjs, packed once per build (never re-packed elsewhere to compare). */
  tgz: Buffer;
  /** `<package version>+<sha256 of tgz>`. */
  version: string;
}

export type InstallErrorKind = "platform" | "busy" | "hash" | "unpack" | "try-run" | "conflict" | "download" | "node" | "fs" | "bundle" | "exit";

export class InstallError extends Error {
  constructor(readonly kind: InstallErrorKind, message: string) {
    super(message);
    this.name = "InstallError";
  }
}

export const MIN_GLIBC: readonly [number, number] = [2, 28];
/** Tools every remote step uses; a satellite without one is refused in the platform check (the probe names the same list). */
// `mv` counts only as GNU mv (the probe checks for --no-target-directory: the switch below uses `mv -T`, which BusyBox
// lacks); `base64` decodes every remote script (setup.ts posixShell) and `grep` reads the login shell's PATH (R08).
export const REQUIRED_TOOLS = ["flock", "tar", "xz", "sha256sum", "mktemp", "readlink", "mv", "base64", "grep"] as const;
const BUNDLE_VERSION = /^([0-9A-Za-z.-]{1,64})\+([0-9a-f]{64})$/;
const APP_DIR = /^app-[0-9a-f]{64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const NODE_VERSION = /^v\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const NODE_FILE = /^node-v\d{1,3}\.\d{1,3}\.\d{1,3}-linux-(x64|arm64)\.tar\.xz$/;
const BUNDLE_MAX = 256 << 20;
const NODE_TARBALL_MAX = 128 << 20;
const DEFAULT_LOCK_WAIT_S = 120;
const STEP_TIMEOUT_MS = 60_000;
const TRANSFER_TIMEOUT_MS = 15 * 60_000;

// Exit codes of the remote scripts below (64–79 are free in sh and in ssh's own 255).
const EXIT: Record<number, InstallErrorKind> = { 65: "hash", 66: "try-run", 67: "unpack", 68: "conflict", 69: "download", 70: "node", 72: "fs", 75: "busy" };
const EXIT_TEXT: Record<InstallErrorKind, string> = {
  platform: "the platform is not supported",
  busy: "another install on this satellite holds the install lock",
  hash: "the uploaded file does not match its SHA-256 (cut or changed upload)",
  unpack: "the archive could not be unpacked",
  "try-run": "the new bundle failed its --version try-run",
  conflict: "the bundle folder is in use by `current` but its version file differs",
  download: "the satellite could not download the pinned Node",
  node: "the unpacked Node does not report the pinned version",
  fs: "a file operation in the satellite's data folder failed",
  bundle: "the bundle is not usable",
  exit: "the remote step failed",
};

/** One clean line of remote text (L-004). */
function oneLine(text: string, max = 300): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function fail(host: InstallHost, step: string, result: RunResult): never {
  const kind = (result.code !== null && Object.hasOwn(EXIT, result.code) ? EXIT[result.code] : undefined) ?? "exit";
  const detail = oneLine(result.stderr);
  throw new InstallError(kind, `${step} on ${host.alias} failed: ${EXIT_TEXT[kind]} (exit ${result.code})${detail ? `: ${detail}` : ""}`);
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// ---------------------------------------------------------------- step 1: platform

/** Parses the platform probe's `key=value` lines. Throws InstallError("platform") with the reason when refused. */
export function parsePlatform(text: string): SatellitePlatform {
  const values = new Map<string, string[]>();
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at);
    values.set(key, [...(values.get(key) ?? []), line.slice(at + 1)]);
  }
  const one = (key: string) => values.get(key)?.[0]?.trim() ?? "";
  const uname = one("uname");
  const [system, machine] = uname.split(/\s+/);
  if (system !== "Linux") throw new InstallError("platform", `Satellites must run Linux; this host reports "${oneLine(uname) || "nothing"}".`);
  const target: SatelliteTarget | undefined = machine === "x86_64" ? "linux-x64" : machine === "aarch64" || machine === "arm64" ? "linux-arm64" : undefined;
  if (!target) throw new InstallError("platform", `Satellites must be x86_64 or aarch64; this host is ${oneLine(machine ?? "unknown")}.`);
  const ldd = one("ldd");
  if (/musl/i.test(ldd)) throw new InstallError("platform", "This host uses musl libc; the pinned Node needs glibc 2.28 or newer.");
  const glibc = /^glibc (\d+)\.(\d+)/.exec(one("glibc"));
  if (!glibc) throw new InstallError("platform", "This host has no GNU libc (getconf GNU_LIBC_VERSION); the pinned Node needs glibc 2.28 or newer.");
  const [major, minor] = [Number(glibc[1]), Number(glibc[2])];
  if (major < MIN_GLIBC[0] || (major === MIN_GLIBC[0] && minor < MIN_GLIBC[1])) {
    throw new InstallError("platform", `This host has glibc ${major}.${minor}; the pinned Node needs ${MIN_GLIBC.join(".")} or newer.`);
  }
  const has = new Set(values.get("has") ?? []);
  const missing = REQUIRED_TOOLS.filter((tool) => !has.has(tool));
  if (missing.length) throw new InstallError("platform", `This host lacks ${missing.map((tool) => (tool === "mv" ? "mv (GNU, with -T)" : tool)).join(", ")}, which setup needs.`);
  const home = one("home");
  if (!home.startsWith("/") || home.split("/").includes("..") || home.length > 1024) throw new InstallError("platform", "This host's $HOME is not an absolute path.");
  return { target, glibc: `${major}.${minor}`, home: home.replace(/\/+$/, "") || "/" };
}

/** Step 1: `uname -sm`, glibc, musl, the tools the later steps need, and $HOME. Writes nothing. */
export async function checkPlatform(host: InstallHost): Promise<SatellitePlatform> {
  const result = await host.exec(sh`printf 'uname=%s\\n' "$(uname -sm 2>/dev/null)"
printf 'glibc=%s\\n' "$(getconf GNU_LIBC_VERSION 2>/dev/null)"
printf 'ldd=%s\\n' "$(ldd --version 2>&1 | head -n 1)"
printf 'home=%s\\n' "$HOME"
for tool in flock tar xz sha256sum mktemp readlink base64 grep; do command -v "$tool" >/dev/null 2>&1 && printf 'has=%s\\n' "$tool"; done
for tool in mv; do "$tool" --help 2>&1 | grep -q -e --no-target-directory && printf 'has=%s\\n' "$tool"; done
exit 0`, { timeoutMs: STEP_TIMEOUT_MS, maxStdout: 16 << 10 });
  if (result.code !== 0) fail(host, "The platform check", result);
  return parsePlatform(result.stdout.toString("utf8"));
}

// ---------------------------------------------------------------- shared remote pieces

/** A data folder path for sh: absolute, no "..", no control characters. */
function checkRoot(root: string): string {
  // eslint-disable-next-line no-control-regex
  if (!root.startsWith("/") || root.split("/").includes("..") || /[\u0000-\u001f\u007f]/.test(root) || root.length > 1024) {
    throw new InstallError("fs", `Not a usable satellite data folder: ${oneLine(root)}`);
  }
  return root.replace(/\/+$/, "");
}

function lockWait(seconds: number | undefined): number {
  const wait = seconds ?? DEFAULT_LOCK_WAIT_S;
  if (!Number.isInteger(wait) || wait < 0 || wait > 3600) throw new InstallError("busy", "The install lock wait must be 0–3600 s.");
  return wait;
}

/** The pinned Node's folder and program under `root`. */
export function nodePaths(root: string, pin: NodePin = pinnedNode as NodePin): { dir: string; bin: string } {
  if (!NODE_VERSION.test(pin.version)) throw new InstallError("node", "The Node pin has no usable version.");
  const dir = `${checkRoot(root)}/node-${pin.version}`;
  return { dir, bin: `${dir}/bin/node` };
}

// ---------------------------------------------------------------- step 2: Node

export interface NodeOptions {
  root: string;
  platform: SatellitePlatform;
  pin?: NodePin;
  /** Where the satellite downloads the tarball from; the file name is appended. */
  baseUrl?: string;
  /**
   * When the satellite cannot download: gives the tarball bytes to upload (the caller fetches it on the Mac). Checked
   * against the pin here before it is sent. Absent: setup stops with the download error.
   */
  nodeTarball?: (target: SatelliteTarget, file: string) => Promise<Buffer>;
  lockWaitSec?: number;
}

export type NodeOutcome = "present" | "downloaded" | "uploaded";

/** Step 2: the pinned Node in `<root>/node-<version>/`, downloaded on the satellite, else uploaded; hash-checked. */
export async function ensureNode(host: InstallHost, options: NodeOptions): Promise<NodeOutcome> {
  const pin = options.pin ?? (pinnedNode as NodePin);
  const entry = Object.hasOwn(pin.targets, options.platform.target) ? pin.targets[options.platform.target] : undefined;
  if (!entry || !SHA256.test(entry.sha256) || !NODE_FILE.test(entry.file)) throw new InstallError("node", `The Node pin has no usable entry for ${options.platform.target}.`);
  const root = checkRoot(options.root);
  const { dir } = nodePaths(root, pin);
  const wait = lockWait(options.lockWaitSec);
  const url = `${(options.baseUrl ?? "https://nodejs.org/dist").replace(/\/+$/, "")}/${pin.version}/${entry.file}`;
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._/-]+$/.test(url)) throw new InstallError("download", "The Node download address is not an https URL.");

  const run = (mode: "download" | "upload", stdin?: Buffer) => host.exec(sh`set -u
umask 077
root=${root}; dir=${dir}; pin=${pin.version}; sha=${entry.sha256}; url=${url}; wait=${wait}; mode=${mode}
mkdir -p -m 700 -- "$root" && [ -d "$root" ] && [ ! -L "$root" ] && cd -- "$root" || exit 72
exec 9>>install.lock || exit 72
if [ "$wait" = 0 ]; then flock -n 9; else flock -w "$wait" 9; fi || { echo 'install lock busy' >&2; exit 75; }
if [ -x "$dir/bin/node" ] && [ ! -L "$dir" ] && [ "$("$dir/bin/node" --version 2>/dev/null)" = "$pin" ]; then echo present; exit 0; fi
for old in .stage-*; do [ -d "$old" ] && rm -rf -- "$old"; done
stage=$(mktemp -d "$root/.stage-XXXXXX") || exit 72
trap 'rm -rf -- "$stage"' EXIT
if [ "$mode" = upload ]; then
  cat > "$stage/node.tar.xz" || exit 65
elif command -v curl >/dev/null 2>&1; then
  curl -fsSL --proto =https --max-time 900 -o "$stage/node.tar.xz" "$url" || exit 69
elif command -v wget >/dev/null 2>&1; then
  wget -q --https-only -T 900 -O "$stage/node.tar.xz" "$url" || exit 69
else
  echo 'neither curl nor wget' >&2; exit 69
fi
printf '%s  %s\\n' "$sha" "$stage/node.tar.xz" | sha256sum -c --status - || { echo 'Node tarball hash differs from the pin' >&2; exit 65; }
mkdir "$stage/node" && tar -xJf "$stage/node.tar.xz" -C "$stage/node" --strip-components=1 --no-same-owner || exit 67
[ "$("$stage/node/bin/node" --version 2>/dev/null)" = "$pin" ] || { echo 'unpacked Node reports another version' >&2; exit 70; }
if [ -e "$dir" ] || [ -L "$dir" ]; then rm -rf -- "$dir" || exit 72; fi
mv -T -- "$stage/node" "$dir" || exit 72
echo "$mode"`, { stdin, timeoutMs: TRANSFER_TIMEOUT_MS, maxStdout: 4096 });

  const first = await run("download");
  if (first.code === 0) return first.stdout.toString("utf8").trim() === "present" ? "present" : "downloaded";
  if (first.code !== 69 || !options.nodeTarball) fail(host, "Installing the pinned Node", first);
  const bytes = await options.nodeTarball(options.platform.target, entry.file);
  if (!Buffer.isBuffer(bytes) || bytes.length > NODE_TARBALL_MAX || sha256(bytes) !== entry.sha256) {
    throw new InstallError("hash", `The Node tarball for ${host.alias} does not match the pinned SHA-256; nothing was uploaded.`);
  }
  const second = await run("upload", bytes);
  if (second.code !== 0) fail(host, "Uploading the pinned Node", second);
  return second.stdout.toString("utf8").trim() === "present" ? "present" : "uploaded";
}

// ---------------------------------------------------------------- step 3: bundle

/** The bundle version's parts; throws InstallError("bundle") for anything else. */
export function parseBundleVersion(version: string): { pkg: string; hash: string } {
  const match = BUNDLE_VERSION.exec(version);
  if (!match) throw new InstallError("bundle", `Not a satellite bundle version: ${oneLine(version)}`);
  return { pkg: match[1]!, hash: match[2]! };
}

/**
 * Reads pack-satellite.mjs's output folder (`satellite.tgz` + `version`), each through one descriptor checked to be a
 * regular file under the size cap (CS-17), and checks that the tgz hashes to the version's hash.
 */
export function readBundle(dir: string): SatelliteBundle {
  const read = (name: string, max: number) => {
    // CS-17: O_NOFOLLOW refuses a symlink, O_NONBLOCK keeps a FIFO from blocking the open (fstat then refuses it).
    let fd: number;
    try {
      fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      throw new InstallError("bundle", `${join(dir, name)} cannot be opened as a regular file (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > max) throw new InstallError("bundle", `${join(dir, name)} is not a regular file under ${max} bytes.`);
      const bytes = Buffer.alloc(st.size);
      let at = 0;
      while (at < bytes.length) {
        const n = readSync(fd, bytes, at, bytes.length - at, at);
        if (n === 0) break;
        at += n;
      }
      if (at !== st.size) throw new InstallError("bundle", `${join(dir, name)} changed while it was read.`);
      return bytes;
    } finally {
      closeSync(fd);
    }
  };
  const bundle = { tgz: read("satellite.tgz", BUNDLE_MAX), version: read("version", 4096).toString("utf8").trim() };
  checkBundle(bundle);
  return bundle;
}

function checkBundle(bundle: SatelliteBundle): { pkg: string; hash: string } {
  const parts = parseBundleVersion(bundle.version);
  if (!Buffer.isBuffer(bundle.tgz) || bundle.tgz.length === 0 || bundle.tgz.length > BUNDLE_MAX || sha256(bundle.tgz) !== parts.hash) {
    throw new InstallError("bundle", "satellite.tgz does not hash to its version; pack it again (do not mix files of two packs).");
  }
  return parts;
}

/** `<root>/current/version` on the satellite, or "" when there is none. */
export async function installedVersion(host: InstallHost, root: string): Promise<string> {
  const result = await host.exec(sh`cat -- ${`${checkRoot(root)}/current/version`} 2>/dev/null; exit 0`, { timeoutMs: STEP_TIMEOUT_MS, maxStdout: 4096 });
  if (result.code !== 0) fail(host, "Reading the installed version", result);
  return result.stdout.toString("utf8").trim();
}

export interface BundleOptions {
  root: string;
  /** The pinned Node on the satellite (nodePaths().bin): runs the try-run and the rename. */
  nodeBin: string;
  bundle: SatelliteBundle;
  lockWaitSec?: number;
}

export type BundleOutcome =
  | { outcome: "unchanged" }
  | { outcome: "installed"; current: string; previous?: string };

/** The rename(2) of a fresh relative symlink over `current`, run by the pinned Node: one atomic switch. */
const SWITCH_JS = [
  "const fs = require('fs'), path = require('path');",
  "const [root, name] = process.argv.slice(1);",
  "const tmp = path.join(root, '.current-' + process.pid);",
  "try { fs.unlinkSync(tmp); } catch {}",
  "fs.symlinkSync(name, tmp);",
  "fs.renameSync(tmp, path.join(root, 'current'));",
].join(" ");

/**
 * Step 3: upload the bundle on stdin of one exec unless `current/version` already equals its version, verify it with
 * `sha256sum -c`, unpack it into a staging folder, try-run `--version`, move it to `app-<hash>/`, and switch `current`.
 */
export async function installBundle(host: InstallHost, options: BundleOptions): Promise<BundleOutcome> {
  const { pkg, hash } = checkBundle(options.bundle);
  const root = checkRoot(options.root);
  if (!options.nodeBin.startsWith(`${root}/`)) throw new InstallError("fs", "The satellite's Node must be the pinned one under its data folder.");
  const wait = lockWait(options.lockWaitSec);
  // CS-19: only the full version (package version AND bundle hash) skips the upload.
  if (await installedVersion(host, root) === options.bundle.version) return { outcome: "unchanged" };

  const result = await host.exec(sh`set -u
umask 077
root=${root}; node=${options.nodeBin}; version=${options.bundle.version}; pkg=${pkg}; hash=${hash}; name=${`app-${hash}`}; wait=${wait}
mkdir -p -m 700 -- "$root" && [ -d "$root" ] && [ ! -L "$root" ] && cd -- "$root" || exit 72
exec 9>>install.lock || exit 72
if [ "$wait" = 0 ]; then flock -n 9; else flock -w "$wait" 9; fi || { echo 'install lock busy' >&2; exit 75; }
if [ -f current/version ] && [ "$(cat current/version)" = "$version" ]; then echo unchanged; exit 0; fi
for old in .stage-*; do [ -d "$old" ] && rm -rf -- "$old"; done
stage=$(mktemp -d "$root/.stage-XXXXXX") || exit 72
trap 'rm -rf -- "$stage"' EXIT
cat > "$stage/upload.tgz" || exit 65
printf '%s  %s\\n' "$hash" "$stage/upload.tgz" | sha256sum -c --status - || { echo 'bundle hash differs' >&2; exit 65; }
mkdir "$stage/app" && tar -xzf "$stage/upload.tgz" -C "$stage/app" --no-same-owner || exit 67
printf '%s\\n' "$version" > "$stage/app/version" || exit 72
said=$("$node" "$stage/app/server/main.cjs" --version 2>&1) || { printf '%s\\n' "$said" | tail -n 3 >&2; exit 66; }
[ "$said" = "$pkg" ] || { echo 'try-run printed another version' >&2; exit 66; }
previous=$(readlink current 2>/dev/null || true)
if [ -e "$name" ] || [ -L "$name" ]; then
  [ current -ef "$name" ] && exit 68
  rm -rf -- "$name" || exit 72
fi
mv -T -- "$stage/app" "$name" || exit 72
"$node" -e ${SWITCH_JS} "$root" "$name" || exit 72
printf 'installed %s %s\\n' "$name" "$previous"`, { stdin: options.bundle.tgz, timeoutMs: TRANSFER_TIMEOUT_MS, maxStdout: 4096 });
  if (result.code !== 0) fail(host, "Installing the bundle", result);
  const [word, current, previous] = result.stdout.toString("utf8").trim().split(/\s+/);
  if (word === "unchanged") return { outcome: "unchanged" };
  if (word !== "installed" || current !== `app-${hash}`) throw new InstallError("exit", `Installing the bundle on ${host.alias} gave no usable answer.`);
  return { outcome: "installed", current, ...(previous && APP_DIR.test(previous) && previous !== current ? { previous } : {}) };
}

/**
 * Deletes the previous app folder. R08 calls this only after the new service reports healthy. Under the lock it checks
 * again that `current` does not point at the folder (CS-02); a name that is not `app-<sha256>` is refused.
 */
export async function removePrevious(host: InstallHost, options: { root: string; previous: string; lockWaitSec?: number }): Promise<void> {
  const root = checkRoot(options.root);
  if (!APP_DIR.test(options.previous)) throw new InstallError("fs", `Not an app folder name: ${oneLine(options.previous)}`);
  const wait = lockWait(options.lockWaitSec);
  const result = await host.exec(sh`set -u
root=${root}; previous=${options.previous}; wait=${wait}
[ -d "$root" ] && [ ! -L "$root" ] && cd -- "$root" || exit 72
exec 9>>install.lock || exit 72
if [ "$wait" = 0 ]; then flock -n 9; else flock -w "$wait" 9; fi || { echo 'install lock busy' >&2; exit 75; }
[ current -ef "$previous" ] && { echo 'that folder is current' >&2; exit 68; }
if [ -d "$previous" ] && [ ! -L "$previous" ]; then rm -rf -- "$previous" || exit 72; fi
exit 0`, { timeoutMs: STEP_TIMEOUT_MS, maxStdout: 4096 });
  if (result.code !== 0) fail(host, "Removing the previous bundle", result);
}

// ---------------------------------------------------------------- steps 1–3 together

export interface InstallOptions {
  bundle: SatelliteBundle;
  /** The satellite's data folder; default `<$HOME>/.botling`. */
  root?: string;
  pin?: NodePin;
  nodeBaseUrl?: string;
  nodeTarball?: NodeOptions["nodeTarball"];
  lockWaitSec?: number;
  /**
   * The health hook (R08): resolves true once the service runs on the new `current` and answers. Only then is the
   * previous folder deleted; without it (or on false or a throw) the previous folder is kept and returned.
   */
  healthy?: () => Promise<boolean>;
}

export interface InstallResult {
  platform: SatellitePlatform;
  root: string;
  nodeBin: string;
  node: NodeOutcome;
  bundle: BundleOutcome["outcome"];
  current?: string;
  /**
   * The previous app folder, still on disk (no health hook, not healthy, or removePrevious() refused or failed, e.g.
   * `current` points at it again or the lock is busy): pass it to removePrevious() later.
   */
  kept?: string;
  /** Why removePrevious() did not delete `kept` after a healthy report (its error text); absent otherwise. */
  keptError?: string;
}

/** Steps 1–3 of setup. Never touches the running service; R08 restarts it and supplies `healthy`. */
export async function installSatellite(host: InstallHost, options: InstallOptions): Promise<InstallResult> {
  checkBundle(options.bundle);
  const platform = await checkPlatform(host);
  const root = checkRoot(options.root ?? `${platform.home === "/" ? "" : platform.home}/.botling`);
  const node = await ensureNode(host, { root, platform, pin: options.pin, baseUrl: options.nodeBaseUrl, nodeTarball: options.nodeTarball, lockWaitSec: options.lockWaitSec });
  const nodeBin = nodePaths(root, options.pin).bin;
  const bundle = await installBundle(host, { root, nodeBin, bundle: options.bundle, lockWaitSec: options.lockWaitSec });
  const result: InstallResult = { platform, root, nodeBin, node, bundle: bundle.outcome };
  if (bundle.outcome !== "installed") return result;
  result.current = bundle.current;
  if (!bundle.previous) return result;
  const ok = options.healthy ? await options.healthy().catch(() => false) : false;
  if (ok !== true) { result.kept = bundle.previous; return result; }
  // The install itself is done: a refused or failed removal (CS-02: `current` may point at the folder again after the
  // healthy() await) keeps the folder and says why, instead of turning a finished install into a thrown error.
  try {
    await removePrevious(host, { root, previous: bundle.previous, lockWaitSec: options.lockWaitSec });
  } catch (error) {
    result.kept = bundle.previous;
    result.keptError = oneLine(error instanceof Error ? error.message : String(error));
  }
  return result;
}
