// Installer I (card R07; docs/remote-server-ssh.md "Setup and version match", steps 1–3). The remote steps run for real:
// the fake ssh (test/fixtures/satellite-ssh/fake-ssh.mjs) hands each exec's one command string to /bin/sh, so the
// shell scripts, flock, sha256sum, tar and the rename run as they would on a satellite, inside a temp folder. The Node
// "tarball" is a tiny fake with its own pin (a shell script that answers --version and hands anything else to this
// Node), and `curl` is a fake on PATH: nothing is downloaded. Linux test host only for the remote part.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SshTransport, type ExecOptions, type RemoteCommand } from "../../src/server/satellites/ssh";
import {
  InstallError, REQUIRED_TOOLS, checkPlatform, ensureNode, installBundle, installSatellite, installedVersion, nodePaths, parseBundleVersion,
  parsePlatform, readBundle, removePrevious, type InstallHost, type NodePin, type SatelliteBundle, type SatellitePlatform,
} from "../../src/server/satellites/install";
import pin from "../../src/server/satellites/node-pin.json";

const FAKE = resolve(__dirname, "../fixtures/satellite-ssh/fake-ssh.mjs");
const have = (tool: string) => ["/usr/bin", "/bin"].some((dir) => existsSync(join(dir, tool)));
const remoteUsable = process.platform === "linux" && ["flock", "xz", "sha256sum", "tar"].every(have);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const PROBE_OK = ["uname=Linux x86_64", "glibc=glibc 2.31", "ldd=ldd (Ubuntu GLIBC 2.31-0ubuntu9) 2.31", "home=/home/sat", ...REQUIRED_TOOLS.map((t) => `has=${t}`)].join("\n");
const LINUX_X64: SatellitePlatform = { target: "linux-x64", glibc: "2.31", home: "/home/sat" };

describe("platform check (step 1)", () => {
  const probe = (patch: Record<string, string | null>) => PROBE_OK.split("\n").map((line) => {
    const key = line.slice(0, line.indexOf("="));
    return Object.hasOwn(patch, key) && !line.startsWith("has=") ? (patch[key] === null ? "" : `${key}=${patch[key]}`) : line;
  }).join("\n");

  it("accepts Linux x86_64 and aarch64 with glibc >= 2.28", () => {
    expect(parsePlatform(PROBE_OK)).toEqual(LINUX_X64);
    expect(parsePlatform(probe({ uname: "Linux aarch64", glibc: "glibc 2.28" }))).toEqual({ target: "linux-arm64", glibc: "2.28", home: "/home/sat" });
  });

  it.each([
    ["macOS", { uname: "Darwin arm64" }, /must run Linux/],
    ["another CPU", { uname: "Linux riscv64" }, /x86_64 or aarch64/],
    ["musl", { glibc: null, ldd: "musl libc (x86_64)" }, /musl/],
    ["musl that answers getconf", { ldd: "musl libc (x86_64)" }, /musl/],
    ["no GNU libc", { glibc: null }, /no GNU libc/],
    ["glibc 2.27", { glibc: "glibc 2.27" }, /glibc 2\.27/],
    ["glibc 1.99", { glibc: "glibc 1.99" }, /glibc 1\.99/],
    ["a relative home", { home: "sat" }, /HOME/],
  ])("refuses %s", (_name, patch, message) => {
    expect(() => parsePlatform(probe(patch))).toThrow(message);
    expect(() => parsePlatform(probe(patch))).toThrow(expect.objectContaining({ kind: "platform" }));
  });

  it.each(REQUIRED_TOOLS)("refuses a host without %s", (tool) => {
    expect(() => parsePlatform(PROBE_OK.replace(`has=${tool}\n`, "").replace(new RegExp(`has=${tool}$`), ""))).toThrow(new RegExp(`lacks ${tool}`));
  });

  it("a refused platform stops setup after the one probe: nothing is written, no Node, no upload, never sudo", async () => {
    const commands: string[] = [];
    const host: InstallHost = {
      alias: "musl-box",
      async exec(command) {
        commands.push(command.text);
        return { code: 0, stdout: Buffer.from(probe({ glibc: null, ldd: "musl libc (x86_64)" })), stderr: "" };
      },
    };
    const bundle = fakeBundle();
    await expect(installSatellite(host, { bundle })).rejects.toThrow(expect.objectContaining({ kind: "platform" }));
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatch(/uname -sm/);
    expect(commands[0]).not.toMatch(/sudo|mkdir|rm |mv /);
    // The probe lists every tool parsePlatform requires.
    for (const tool of REQUIRED_TOOLS) expect(commands[0]).toMatch(new RegExp(`\\b${tool}\\b`));
    await expect(checkPlatform({ alias: "x", exec: async () => ({ code: 0, stdout: Buffer.from(PROBE_OK), stderr: "" }) })).resolves.toEqual(LINUX_X64);
  });
});

/** A bundle whose content is just bytes (for checks that never reach the satellite). */
function fakeBundle(seed = "a"): SatelliteBundle {
  const tgz = Buffer.from(`not really a tgz ${seed}`);
  return { tgz, version: `4.0.0+${sha(tgz)}` };
}

describe("bundle version and local checks", () => {
  it("parses <package version>+<sha256> and refuses anything else", () => {
    const hash = "a".repeat(64);
    expect(parseBundleVersion(`4.0.0+${hash}`)).toEqual({ pkg: "4.0.0", hash });
    for (const bad of ["4.0.0", `4.0.0+${hash.slice(1)}`, `4.0.0+${hash.toUpperCase()}`, `4.0 0+${hash}`, `+${hash}`, `4.0.0+${hash}\n`, `$(id)+${hash}`]) {
      expect(() => parseBundleVersion(bad)).toThrow(expect.objectContaining({ kind: "bundle" }));
    }
  });

  it("readBundle refuses a tgz that does not hash to its version, and a folder in place of a file", () => {
    const dir = mkdtempSync("/tmp/r07-read-");
    try {
      const good = fakeBundle();
      writeFileSync(join(dir, "satellite.tgz"), good.tgz);
      writeFileSync(join(dir, "version"), `${good.version}\n`);
      expect(readBundle(dir)).toEqual(good);
      writeFileSync(join(dir, "version"), `${fakeBundle("other").version}\n`);
      expect(() => readBundle(dir)).toThrow(expect.objectContaining({ kind: "bundle" }));
      rmSync(join(dir, "satellite.tgz"));
      mkdirSync(join(dir, "satellite.tgz"));
      expect(() => readBundle(dir)).toThrow(expect.objectContaining({ kind: "bundle", message: expect.stringMatching(/not a regular file/) }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("readBundle refuses a symlinked file and a FIFO, without blocking on the FIFO (CS-17)", () => {
    const dir = mkdtempSync("/tmp/r07-read-");
    const tgz = join(dir, "satellite.tgz");
    let writer: ReturnType<typeof spawn> | undefined;
    try {
      const good = fakeBundle();
      writeFileSync(join(dir, "real.tgz"), good.tgz);
      writeFileSync(join(dir, "version"), `${good.version}\n`);
      symlinkSync(join(dir, "real.tgz"), tgz); // points at the right bytes: only the link itself is refused
      expect(() => readBundle(dir)).toThrow(expect.objectContaining({ kind: "bundle" }));
      rmSync(tgz);
      execFileSync("mkfifo", [tgz]);
      // CS-08: fixed delay kept — a late writer is the safety net that ends an open that blocks (the bug this test
      // catches); a non-blocking open is refused in milliseconds, long before it arrives.
      writer = spawn("/bin/sh", ["-c", 'sleep 5; exec 3>"$1"', "sh", tgz], { stdio: "ignore" });
      const started = Date.now();
      expect(() => readBundle(dir)).toThrow(expect.objectContaining({ kind: "bundle" }));
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      writer?.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a Node download address that is not https is refused before anything runs on the satellite", async () => {
    const commands: string[] = [];
    const host: InstallHost = { alias: "x", exec: async (c) => { commands.push(c.text); return { code: 0, stdout: Buffer.alloc(0), stderr: "" }; } };
    for (const baseUrl of ["http://nodejs.org/dist", "https://nodejs.org/dist?x=$(id)", "file:///etc"]) {
      await expect(ensureNode(host, { root: "/home/sat/.botling", platform: LINUX_X64, baseUrl })).rejects.toThrow(expect.objectContaining({ kind: "download" }));
    }
    expect(commands).toEqual([]);
  });

  it("a bundle whose bytes do not hash to its version is refused before anything runs on the satellite", async () => {
    const commands: string[] = [];
    const host: InstallHost = { alias: "x", exec: async (c) => { commands.push(c.text); return { code: 0, stdout: Buffer.alloc(0), stderr: "" }; } };
    const bundle = { tgz: Buffer.from("changed"), version: fakeBundle().version };
    await expect(installBundle(host, { root: "/home/sat/.botling", nodeBin: "/home/sat/.botling/node-v24.24.0/bin/node", bundle })).rejects.toThrow(expect.objectContaining({ kind: "bundle" }));
    await expect(installSatellite(host, { bundle })).rejects.toThrow(expect.objectContaining({ kind: "bundle" }));
    expect(commands).toEqual([]);
  });

  it("refuses a Node outside the data folder, a bad data folder, and a bad previous-folder name without running anything", async () => {
    const commands: string[] = [];
    const host: InstallHost = { alias: "x", exec: async (c) => { commands.push(c.text); return { code: 0, stdout: Buffer.alloc(0), stderr: "" }; } };
    const bundle = fakeBundle();
    await expect(installBundle(host, { root: "/home/sat/.botling", nodeBin: "/usr/bin/node", bundle })).rejects.toThrow(expect.objectContaining({ kind: "fs" }));
    await expect(installBundle(host, { root: "/home/sat/../etc", nodeBin: "/home/sat/../etc/node", bundle })).rejects.toThrow(expect.objectContaining({ kind: "fs" }));
    for (const previous of ["current", "app-x", "../app", `app-${"a".repeat(64)}/..`, "node-v24.24.0"]) {
      await expect(removePrevious(host, { root: "/home/sat/.botling", previous })).rejects.toThrow(expect.objectContaining({ kind: "fs" }));
    }
    expect(commands).toEqual([]);
    expect(nodePaths("/home/sat/.botling").bin).toBe(`/home/sat/.botling/node-${pin.version}/bin/node`);
  });
});

// ---------------------------------------------------------------- remote steps through the fake ssh and a real sh

let root: string;
let satHome: string;
let dataDir: string;
let gate: string;
let fakeBin: string;
let transport: SshTransport;
const saved = { ...process.env };

/** Waits for a file the remote side writes, checked on each turn of a short poll. */
async function until(test: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 20)); // CS-08: fixed delay kept — polling for a gate file the remote try-run writes
  }
}

type Mode = "ok" | "fail" | "slow" | "wrong";

/** A real satellite tgz: server/main.cjs answers --version according to `mode`; `salt` changes the hash only. */
function makeBundle(mode: Mode, salt: string, pkg = "4.0.0"): SatelliteBundle {
  const dir = mkdtempSync(join(root, "bundle-"));
  mkdirSync(join(dir, "server"));
  writeFileSync(join(dir, "server", "main.cjs"), [
    "const fs = require('fs');",
    `const mode = ${JSON.stringify(mode)};`,
    "if (process.argv[2] === '--version') {",
    "  if (mode === 'slow') {",
    "    const g = process.env.R07_GATE; fs.writeFileSync(g + '/entered-' + process.pid, '');",
    "    const w = new Int32Array(new SharedArrayBuffer(4));",
    "    while (!fs.existsSync(g + '/release')) Atomics.wait(w, 0, 0, 20);",
    "  }",
    "  if (mode === 'fail') { console.error('boom: cannot load'); process.exit(1); }",
    `  console.log(mode === 'wrong' ? '9.9.9' : ${JSON.stringify(pkg)});`,
    "}",
  ].join("\n"));
  writeFileSync(join(dir, "salt.txt"), salt);
  const file = join(dir, "satellite.tgz");
  execFileSync("tar", ["-czf", file, "-C", dir, "server", "salt.txt"]);
  const tgz = readFileSync(file);
  return { tgz, version: `${pkg}+${sha(tgz)}` };
}

/** A fake Node tarball (node-<v>-linux-x64/bin/node) and the pin that names it. */
function makeNode(says = pin.version): { pin: NodePin; file: string; bytes: Buffer } {
  const dir = mkdtempSync(join(root, "node-"));
  const top = `node-${pin.version}-linux-x64`;
  mkdirSync(join(dir, top, "bin"), { recursive: true });
  writeFileSync(join(dir, top, "bin", "node"), `#!/bin/sh\nif [ "$1" = --version ]; then echo ${says}; exit 0; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
  const file = join(dir, `${top}.tar.xz`);
  execFileSync("tar", ["-cJf", file, "-C", dir, top]);
  const bytes = readFileSync(file);
  const entry = { file: `${top}.tar.xz`, sha256: sha(bytes) };
  return { pin: { version: pin.version, targets: { "linux-x64": entry, "linux-arm64": entry } }, file, bytes };
}

interface Recorded { text: string; stdinBytes: number }

/** The transport, recording each command and its stdin size; `cut` changes the stdin of the next bundle upload. */
function recorder(cut?: (stdin: Buffer) => Buffer): { host: InstallHost; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const host: InstallHost = {
    alias: transport.alias,
    exec(command: RemoteCommand, opts: ExecOptions = {}) {
      // The platform probe answers for a fixed satellite, whatever the test host is.
      if (/uname -sm/.test(command.text)) {
        calls.push({ text: command.text, stdinBytes: 0 });
        return Promise.resolve({ code: 0, stdout: Buffer.from(PROBE_OK.replace("home=/home/sat", `home=${satHome}`)), stderr: "" });
      }
      let stdin = opts.stdin;
      if (cut && Buffer.isBuffer(stdin) && /upload\.tgz/.test(command.text)) stdin = cut(stdin);
      calls.push({ text: command.text, stdinBytes: stdin ? Buffer.byteLength(stdin) : 0 });
      return transport.exec(command, { ...opts, stdin });
    },
  };
  return { host, calls };
}

const botling = () => join(satHome, ".botling");
/** Every item under `dir` (install.lock aside, its open-for-append changes nothing): kind, content hash, link target. */
function tree(dir: string, prefix = ""): string[] {
  return readdirSync(dir).sort().flatMap((name) => {
    if (!prefix && name === "install.lock") return [];
    const path = join(dir, name);
    const rel = `${prefix}${name}`;
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return [`${rel} -> ${readlinkSync(path)}`];
    if (st.isDirectory()) return [`${rel}/ ${(st.mode & 0o777).toString(8)}`, ...tree(path, `${rel}/`)];
    return [`${rel} ${(st.mode & 0o777).toString(8)} ${sha(readFileSync(path))}`];
  });
}
const current = () => readlinkSync(join(botling(), "current"));
const appDirs = () => readdirSync(botling()).filter((n) => n.startsWith("app-")).sort();
const stages = () => readdirSync(botling()).filter((n) => n.startsWith(".stage-") || n.startsWith(".current-"));

describe.runIf(remoteUsable)("remote steps (real sh through the fake ssh)", () => {
  beforeEach(async () => {
    root = mkdtempSync("/tmp/r07-");
    satHome = join(root, "sat home's $(x)"); // a home with a space, a quote and $( ): every value goes in through sh``
    dataDir = join(root, "d");
    gate = join(root, "gate");
    fakeBin = join(root, "bin");
    for (const dir of [satHome, dataDir, gate, fakeBin]) mkdirSync(dir, { recursive: true });
    const ssh = join(root, "ssh");
    writeFileSync(ssh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
    writeFileSync(join(fakeBin, "curl"), [
      "#!/bin/sh",
      "# fake curl: logs its argv, fails like an offline host when R07_CURL_FAIL=1, else copies $R07_CURL_FILE to -o",
      'printf "%s\\n" "$*" >> "$R07_CURL_LOG"',
      '[ "$R07_CURL_FAIL" = 1 ] && exit 6',
      'out=""; while [ $# -gt 0 ]; do [ "$1" = -o ] && { out=$2; shift; }; shift; done',
      'cp "$R07_CURL_FILE" "$out"',
      "",
    ].join("\n"), { mode: 0o755 });
    process.env.FAKE_SSH_LOG = join(root, "argv.log");
    process.env.FAKE_SSH_HOME = satHome;
    process.env.R07_GATE = gate;
    process.env.R07_CURL_LOG = join(root, "curl.log");
    process.env.R07_CURL_FAIL = "0";
    process.env.PATH = `${fakeBin}:${saved.PATH ?? "/usr/bin:/bin"}`;
    transport = new SshTransport({ alias: "satellite", dataDir, ssh });
    await transport.startMaster();
  });

  afterEach(async () => {
    writeFileSync(join(gate, "release"), "");
    await transport.stop(200).catch(() => undefined);
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(saved, key)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });

  const sshCommands = () => readFileSync(join(root, "argv.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]).map((argv) => argv.at(-1) ?? "");

  it("installs Node and the bundle, switches current, then a matching version uploads nothing; never sudo or the service", async () => {
    const node = makeNode();
    process.env.R07_CURL_FILE = node.file;
    const bundle = makeBundle("ok", "one");
    const { host, calls } = recorder();
    const first = await installSatellite(host, { bundle, pin: node.pin });
    expect(first).toMatchObject({ root: botling(), node: "downloaded", bundle: "installed", current: `app-${parseBundleVersion(bundle.version).hash}` });
    expect(first.kept).toBeUndefined();
    expect(current()).toBe(`app-${parseBundleVersion(bundle.version).hash}`);
    expect(lstatSync(join(botling(), "current")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(botling(), "current", "version"), "utf8").trim()).toBe(bundle.version);
    expect(lstatSync(botling()).mode & 0o777).toBe(0o700);
    expect(existsSync(join(botling(), `node-${pin.version}`, "bin", "node"))).toBe(true);
    expect(readFileSync(join(root, "curl.log"), "utf8")).toContain(`https://nodejs.org/dist/${pin.version}/${node.pin.targets["linux-x64"].file}`);
    expect(readFileSync(join(root, "curl.log"), "utf8")).toContain("--proto =https"); // no redirect to plain http
    expect(calls.filter((c) => c.stdinBytes === bundle.tgz.length)).toHaveLength(1);
    expect(stages()).toEqual([]);

    calls.length = 0;
    const again = await installSatellite(host, { bundle, pin: node.pin });
    expect(again).toMatchObject({ node: "present", bundle: "unchanged" });
    expect(calls.every((c) => c.stdinBytes === 0)).toBe(true);
    for (const text of sshCommands()) expect(text).not.toMatch(/\bsudo\b|systemctl|loginctl/);
  });

  it("CS-19: the same package version with another bundle hash uploads and switches; the previous folder stays until healthy", async () => {
    const node = makeNode();
    process.env.R07_CURL_FILE = node.file;
    const { host, calls } = recorder();
    const a = makeBundle("ok", "one");
    const b = makeBundle("ok", "two");
    const c = makeBundle("ok", "three");
    expect(parseBundleVersion(a.version).pkg).toBe(parseBundleVersion(b.version).pkg);
    await installSatellite(host, { bundle: a, pin: node.pin });
    const appA = current();

    calls.length = 0;
    mkdirSync(join(botling(), ".stage-killedrun", "app"), { recursive: true }); // left by a run killed mid-way
    const second = await installSatellite(host, { bundle: b, pin: node.pin });
    expect(stages()).toEqual([]); // removed under the lock
    expect(second.bundle).toBe("installed");
    expect(calls.filter((x) => x.stdinBytes === b.tgz.length)).toHaveLength(1);
    expect(second.kept).toBe(appA); // no health hook: kept
    expect(appDirs()).toEqual([appA, current()].sort());

    const unhealthy = await installSatellite(host, { bundle: c, pin: node.pin, healthy: async () => false });
    expect(unhealthy.kept).toBe(second.current);
    expect(existsSync(join(botling(), second.current!))).toBe(true);

    await removePrevious(host, { root: botling(), previous: appA });
    await expect(removePrevious(host, { root: botling(), previous: current() })).rejects.toThrow(expect.objectContaining({ kind: "conflict" }));
    expect(existsSync(join(botling(), current(), "version"))).toBe(true);
    // `current` that reaches the same folder by another link text is still current (same folder by dev:ino).
    const live = current();
    for (const spelling of [`./${live}`, join(botling(), live)]) {
      rmSync(join(botling(), "current"));
      symlinkSync(spelling, join(botling(), "current"));
      await expect(removePrevious(host, { root: botling(), previous: live })).rejects.toThrow(expect.objectContaining({ kind: "conflict" }));
      expect(existsSync(join(botling(), live, "version"))).toBe(true);
    }
    rmSync(join(botling(), "current"));
    symlinkSync(live, join(botling(), "current"));

    const healthy = await installSatellite(host, { bundle: b, pin: node.pin, healthy: async () => true });
    expect(healthy.kept).toBeUndefined();
    expect(current()).toBe(`app-${parseBundleVersion(b.version).hash}`);
    expect(appDirs()).toEqual([current()]); // c's folder (the previous one) went after health; a's by removePrevious
  });

  it("CS-02: current switched back to the previous folder during the healthy() await keeps that folder; the finished install still resolves", async () => {
    const node = makeNode();
    process.env.R07_CURL_FILE = node.file;
    const { host } = recorder();
    await installSatellite(host, { bundle: makeBundle("ok", "one"), pin: node.pin });
    const appA = current();
    const result = await installSatellite(host, {
      bundle: makeBundle("ok", "two"), pin: node.pin,
      healthy: async () => { // e.g. a rollback while the health wait ran: `current` is the previous folder again
        rmSync(join(botling(), "current"));
        symlinkSync(appA, join(botling(), "current"));
        return true;
      },
    });
    expect(result).toMatchObject({ bundle: "installed", kept: appA });
    expect(result.keptError).toMatch(/that folder is current/);
    expect(current()).toBe(appA);
    expect(existsSync(join(botling(), appA, "version"))).toBe(true);
  });

  describe("a failed install leaves current, its folder and the service untouched", () => {
    const setUp = async () => {
      const node = makeNode();
      process.env.R07_CURL_FILE = node.file;
      const old = makeBundle("ok", "old");
      await installSatellite(recorder().host, { bundle: old, pin: node.pin });
      const before = { current: current(), apps: appDirs(), version: readFileSync(join(botling(), "current", "version"), "utf8"), tree: tree(botling()) };
      const nodeBin = nodePaths(botling(), node.pin).bin;
      const unchanged = () => {
        expect(current()).toBe(before.current);
        expect(appDirs()).toEqual(before.apps);
        expect(readFileSync(join(botling(), "current", "version"), "utf8")).toBe(before.version);
        expect(tree(botling())).toEqual(before.tree); // L-016: every item's kind, content hash and link target
        expect(stages()).toEqual([]);
        for (const text of sshCommands()) expect(text).not.toMatch(/\bsudo\b|systemctl/);
      };
      return { nodeBin, unchanged };
    };

    it("a cut upload", async () => {
      const { nodeBin, unchanged } = await setUp();
      const { host } = recorder((stdin) => stdin.subarray(0, Math.floor(stdin.length / 2)));
      await expect(installBundle(host, { root: botling(), nodeBin, bundle: makeBundle("ok", "new") })).rejects.toThrow(expect.objectContaining({ kind: "hash" }));
      unchanged();
    });

    it("a changed byte (wrong hash)", async () => {
      const { nodeBin, unchanged } = await setUp();
      const { host } = recorder((stdin) => { const copy = Buffer.from(stdin); copy[copy.length - 1] ^= 0xff; return copy; });
      await expect(installBundle(host, { root: botling(), nodeBin, bundle: makeBundle("ok", "new") })).rejects.toThrow(expect.objectContaining({ kind: "hash" }));
      unchanged();
    });

    it.each(["fail", "wrong"] as const)("a try-run that %s", async (mode) => {
      const { nodeBin, unchanged } = await setUp();
      const error = await installBundle(recorder().host, { root: botling(), nodeBin, bundle: makeBundle(mode, "new") }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InstallError);
      expect(error).toMatchObject({ kind: "try-run" });
      if (mode === "fail") expect((error as Error).message).toContain("boom: cannot load");
      unchanged();
    });
  });

  it.each(["plain", "absolute"] as const)("a current/version that disagrees with its folder is a conflict, not an overwrite of the live folder (%s link)", async (spelling) => {
    const node = makeNode();
    process.env.R07_CURL_FILE = node.file;
    const bundle = makeBundle("ok", "live");
    await installSatellite(recorder().host, { bundle, pin: node.pin });
    const live = current();
    if (spelling === "absolute") { // the same folder by another link text is still the live folder
      rmSync(join(botling(), "current"));
      symlinkSync(join(botling(), live), join(botling(), "current"));
    }
    const inode = lstatSync(join(botling(), live)).ino;
    writeFileSync(join(botling(), live, "version"), "4.0.0+something-else\n");
    const nodeBin = nodePaths(botling(), node.pin).bin;
    await expect(installBundle(recorder().host, { root: botling(), nodeBin, bundle })).rejects.toThrow(expect.objectContaining({ kind: "conflict" }));
    expect(lstatSync(join(botling(), live)).ino).toBe(inode); // not deleted and unpacked again
    expect(readlinkSync(join(botling(), "current"))).toBe(spelling === "absolute" ? join(botling(), live) : live);
    expect(readFileSync(join(botling(), live, "salt.txt"), "utf8")).toBe("live");
    expect(stages()).toEqual([]);
  });

  it("a data folder that is a symlink is refused", async () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, botling());
    const bundle = makeBundle("ok", "x");
    await expect(installBundle(recorder().host, { root: botling(), nodeBin: nodePaths(botling()).bin, bundle })).rejects.toThrow(expect.objectContaining({ kind: "fs" }));
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("two concurrent installs never interleave: one fails on the lock at once, one waits and then finds its work done (CS-02)", async () => {
    const node = makeNode();
    process.env.R07_CURL_FILE = node.file;
    await installSatellite(recorder().host, { bundle: makeBundle("ok", "base"), pin: node.pin });
    const nodeBin = nodePaths(botling(), node.pin).bin;
    const base = current();
    const slow = makeBundle("slow", "slow");
    const entered = () => readdirSync(gate).filter((n) => n.startsWith("entered-")).length;

    const uploads = () => readFileSync(process.env.FAKE_SSH_LOG!, "utf8").split("\n").filter((l) => l.includes("upload.tgz")).length;
    const before = uploads();
    const a = installBundle(recorder().host, { root: botling(), nodeBin, bundle: slow });
    await until(() => entered() === 1); // A holds the lock, inside its try-run

    // B: no wait → refused at once; nothing of B's is left behind.
    await expect(installBundle(recorder().host, { root: botling(), nodeBin, bundle: makeBundle("ok", "b"), lockWaitSec: 0 }))
      .rejects.toThrow(expect.objectContaining({ kind: "busy" }));
    expect(current()).toBe(base);

    // C: the same bundle as A, waiting. It read the old version before the lock; under the lock it finds A's install.
    const c = installBundle(recorder().host, { root: botling(), nodeBin, bundle: slow });
    await until(() => uploads() === before + 3); // A, B and now C's install exec are running: C read the old version first
    expect(current()).toBe(base);
    writeFileSync(join(gate, "release"), "");
    await expect(a).resolves.toMatchObject({ outcome: "installed", previous: base });
    await expect(c).resolves.toEqual({ outcome: "unchanged" });
    expect(entered()).toBe(1); // C never unpacked or try-ran
    expect(current()).toBe(`app-${parseBundleVersion(slow.version).hash}`);
    expect(stages()).toEqual([]);
  });

  it("ensureNode and removePrevious wait for the install lock too: a held lock with no wait refuses, nothing changes", async () => {
    const node = makeNode();
    process.env.R07_CURL_FILE = node.file;
    const { host } = recorder();
    await installSatellite(host, { bundle: makeBundle("ok", "one"), pin: node.pin });
    const appA = current();
    await installSatellite(host, { bundle: makeBundle("ok", "two"), pin: node.pin });
    rmSync(join(botling(), `node-${pin.version}`), { recursive: true }); // so ensureNode has work to do
    const held = join(gate, "held");
    const holder = spawn("flock", ["-x", join(botling(), "install.lock"), "/bin/sh", "-c", ': > "$1"; while [ ! -e "$2" ]; do sleep 0.05; done', "sh", held, join(gate, "release")], { stdio: "ignore", detached: true });
    try {
      await until(() => existsSync(held));
      await expect(ensureNode(host, { root: botling(), platform: { ...LINUX_X64, home: satHome }, pin: node.pin, lockWaitSec: 0 })).rejects.toThrow(expect.objectContaining({ kind: "busy" }));
      expect(existsSync(join(botling(), `node-${pin.version}`))).toBe(false);
      await expect(removePrevious(host, { root: botling(), previous: appA, lockWaitSec: 0 })).rejects.toThrow(expect.objectContaining({ kind: "busy" }));
      expect(existsSync(join(botling(), appA, "version"))).toBe(true);
    } finally {
      writeFileSync(join(gate, "release"), "");
      try { process.kill(-holder.pid!, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  describe("Node (step 2)", () => {
    const platform = () => ({ ...LINUX_X64, home: satHome });

    it("a downloaded tarball that does not match the pin is not unpacked", async () => {
      const real = makeNode();
      const other = makeNode("v0.0.1");
      process.env.R07_CURL_FILE = other.file; // the site serves other bytes than the pinned ones
      await expect(ensureNode(recorder().host, { root: botling(), platform: platform(), pin: real.pin })).rejects.toThrow(expect.objectContaining({ kind: "hash" }));
      expect(existsSync(join(botling(), `node-${pin.version}`))).toBe(false);
      expect(stages()).toEqual([]);
    });

    it("an unpacked Node that reports another version is refused", async () => {
      const wrong = makeNode("v1.2.3");
      process.env.R07_CURL_FILE = wrong.file;
      await expect(ensureNode(recorder().host, { root: botling(), platform: platform(), pin: wrong.pin })).rejects.toThrow(expect.objectContaining({ kind: "node" }));
      expect(existsSync(join(botling(), `node-${pin.version}`))).toBe(false);
    });

    it("an offline satellite gets the tarball uploaded, checked here first and there again", async () => {
      const node = makeNode();
      process.env.R07_CURL_FAIL = "1";
      await expect(ensureNode(recorder().host, { root: botling(), platform: platform(), pin: node.pin })).rejects.toThrow(expect.objectContaining({ kind: "download" }));

      const { host, calls } = recorder();
      const wrongBytes = Buffer.concat([node.bytes, Buffer.from("x")]);
      await expect(ensureNode(host, { root: botling(), platform: platform(), pin: node.pin, nodeTarball: async () => wrongBytes })).rejects.toThrow(expect.objectContaining({ kind: "hash" }));
      expect(calls.every((c) => c.stdinBytes === 0)).toBe(true); // nothing uploaded

      calls.length = 0;
      let asked = "";
      await expect(ensureNode(host, { root: botling(), platform: platform(), pin: node.pin, nodeTarball: async (target, file) => { asked = `${target} ${file}`; return node.bytes; } })).resolves.toBe("uploaded");
      expect(asked).toBe(`linux-x64 ${node.pin.targets["linux-x64"].file}`);
      expect(calls.filter((c) => c.stdinBytes === node.bytes.length)).toHaveLength(1);
      await expect(ensureNode(host, { root: botling(), platform: platform(), pin: node.pin })).resolves.toBe("present");
    });

    it("the satellite-side check refuses an upload cut on the way", async () => {
      const node = makeNode();
      process.env.R07_CURL_FAIL = "1";
      const calls: Recorded[] = [];
      const host: InstallHost = {
        alias: transport.alias,
        exec: (command, opts = {}) => {
          const stdin = Buffer.isBuffer(opts.stdin) ? opts.stdin.subarray(0, 100) : opts.stdin;
          calls.push({ text: command.text, stdinBytes: stdin ? Buffer.byteLength(stdin) : 0 });
          return transport.exec(command, { ...opts, stdin });
        },
      };
      await expect(ensureNode(host, { root: botling(), platform: platform(), pin: node.pin, nodeTarball: async () => node.bytes })).rejects.toThrow(expect.objectContaining({ kind: "hash" }));
      expect(calls.some((c) => c.stdinBytes === 100)).toBe(true);
      expect(existsSync(join(botling(), `node-${pin.version}`))).toBe(false);
    });
  });

  it("installedVersion is empty before the first install", async () => {
    const { host } = recorder();
    expect(await installedVersion(host, botling())).toBe("");
  });
});

describe.runIf(existsSync(resolve(__dirname, "../../out/server/main.cjs")))("the built server's try-run", () => {
  it("out/server/main.cjs --version prints the package version and needs no data folder", () => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: mkdtempSync("/tmp/r07-home-") };
    try {
      const said = execFileSync(process.execPath, [resolve(__dirname, "../../out/server/main.cjs"), "--version"], { env, encoding: "utf8", timeout: 20_000 });
      expect(said.trim()).toBe(JSON.parse(readFileSync(resolve(__dirname, "../../package.json"), "utf8")).version);
      expect(readdirSync(env.HOME!)).toEqual([]);
    } finally {
      rmSync(env.HOME!, { recursive: true, force: true });
    }
  });
});
