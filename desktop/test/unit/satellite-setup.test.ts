// Installer II (card R08; docs/remote-server-ssh.md "Setup and version match", steps 4–9). The remote steps run for real
// as in satellite-install.test.ts: the fake ssh hands each exec's command string to /bin/sh. `systemctl`, `loginctl`,
// `sudo` and `curl` are fakes on PATH (they log their argv; systemctl keeps a pretend unit state in $R08_STATE), the
// login shell is a fake that prints a banner and runs its command with a PATH of its own, and the bundle's main.cjs is
// a stand-in that answers --version, `satellite setup` (stdin to satellite.json, a new random peer.token) and
// `status --json` (from the pretend unit state). Nothing real is started, enabled or run with sudo.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { peerTokenPath, readBundleVersion, readPeerToken, readSatelliteConfig, SatelliteConfigError, setUpSatellite } from "../../src/server/peer/config";
import { parseLoginPath, satelliteServiceSpec, ServiceError, systemdUnit } from "../../src/server/service";
import { checkPlatform, parseBundleVersion, REQUIRED_TOOLS, type InstallHost, type NodePin, type SatelliteBundle } from "../../src/server/satellites/install";
import { checkLinger, lingerCommand, posixCommand, writeSatelliteConfig, removeSatelliteInstall, setUpSatelliteHost, SetupError, unitPaths, type SetupOptions } from "../../src/server/satellites/setup";
import { sh, SshTransport, type ExecOptions, type RemoteCommand } from "../../src/server/satellites/ssh";
import pin from "../../src/server/satellites/node-pin.json";
import { PEER_FOLDERS_BYTES } from "../../src/contract/peer";

const FAKE = resolve(__dirname, "../fixtures/satellite-ssh/fake-ssh.mjs");
const have = (tool: string) => ["/usr/bin", "/bin"].some((dir) => existsSync(join(dir, tool)));
const remoteUsable = process.platform === "linux" && ["flock", "xz", "sha256sum", "tar", "env", "grep"].every(have);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const PRIMARY = "srv-11111111-2222-3333-4444-555555555555";
const LOGIN_PATH = "/opt/login-only/bin:/usr/bin:/bin";
const SESSION_ENV = { SSH_AUTH_SOCK: "/tmp/ssh-agent.sock", DISPLAY: ":0", SSH_CONNECTION: "10.0.0.1 5555 10.0.0.2 22", SSH_CLIENT: "10.0.0.1 5555 22", SSH_TTY: "/dev/pts/9", BOTLING_SERVER_SOCKET: "/tmp/elsewhere.sock" };

const WRAPPED = /^exec \/bin\/sh -c '[^'\n\\!]*' botling-sh ([A-Za-z0-9+/=]+)$/;

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "r08-"))); temps.push(dir); return dir; };

// ---------------------------------------------------------------- unit text (no remote)

describe("the satellite's systemd unit (service/index.ts, service/systemd.ts)", () => {
  const root = "/home/sat 'x' %h \"q\" $HOME/.botling";
  const nodeBin = `${root}/node-${pin.version}/bin/node`;

  it("has PATH from the login shell, the data folder and BOTLING_SERVICE, and nothing else; runs through current", () => {
    const spec = satelliteServiceSpec({ root, nodeBin, loginPath: LOGIN_PATH });
    expect(spec.env).toEqual({ BOTLING_SERVER_DATA_DIR: root, BOTLING_SERVICE: "1", PATH: LOGIN_PATH });
    expect(spec.args).toEqual([`${root}/current/server/main.cjs`, "start"]);
    const unit = systemdUnit(spec);
    expect(unit.split("\n").filter((line) => line.startsWith("Environment="))).toEqual([
      `Environment="BOTLING_SERVER_DATA_DIR=/home/sat 'x' %%h \\"q\\" $HOME/.botling"`,
      `Environment="BOTLING_SERVICE=1"`,
      `Environment="PATH=${LOGIN_PATH}"`,
    ]);
    // In ExecStart systemd expands `$NAME` and `%x`: both doubled (review R08); Environment= expands neither `$`.
    const exec = (path: string) => path.replace(/%/g, "%%").replace(/\$/g, "$$$$").replace(/"/g, '\\"');
    expect(unit).toContain(`ExecStart="${exec(nodeBin)}" "${exec(root)}/current/server/main.cjs" start`);
    expect(unit).toContain("$$HOME/.botling/current/server/main.cjs");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).not.toMatch(/SSH_|DISPLAY|app-/);
  });

  it("refuses a Node outside the data folder and a relative data folder", () => {
    expect(() => satelliteServiceSpec({ root, nodeBin: "/usr/bin/node", loginPath: LOGIN_PATH })).toThrow(ServiceError);
    expect(() => satelliteServiceSpec({ root: "home/.botling", nodeBin: "home/.botling/node", loginPath: LOGIN_PATH })).toThrow(ServiceError);
  });

  it("refuses a line break in the data folder or Node path (it would start a unit directive of its own)", () => {
    const evil = "/home/x\nExecStartPre=/bin/touch /tmp/pwned\n";
    expect(() => satelliteServiceSpec({ root: `${evil}/.botling`, nodeBin: `${evil}/.botling/node/bin/node`, loginPath: LOGIN_PATH })).toThrow(ServiceError);
    expect(() => satelliteServiceSpec({ root, nodeBin: `${root}/node\n[Service]\nExecStartPre=/bin/true/bin/node`, loginPath: LOGIN_PATH })).toThrow(ServiceError);
  });

  it("the login PATH is the last PATH= line; empty, relative, control characters or oversize are refused", () => {
    expect(parseLoginPath(`Welcome!\nPATH=/from/the/banner\nHOME=/h\nPATH=${LOGIN_PATH}\n`)).toBe(LOGIN_PATH);
    for (const bad of ["", "no path here\n", "PATH=\n", "PATH=/usr/bin:bin\n", "PATH=/usr/bin::/bin\n", "PATH=/usr/bin\u001b[0m\n", `PATH=/${"a".repeat(9000)}\n`]) {
      expect(() => parseLoginPath(bad)).toThrow(ServiceError);
    }
  });
});

// ---------------------------------------------------------------- allowed folders on the satellite (no remote)

describe("the satellite refuses allowed folders that are, hold or lie inside its data folder or ~/.ssh", () => {
  function home(): { home: string; dataDir: string; work: string } {
    const dir = tempDir();
    for (const sub of [".botling/sub", ".ssh/x", "work", "keys/x"]) mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, "afile"), "");
    return { home: dir, dataDir: join(dir, ".botling"), work: join(dir, "work") };
  }
  const config = (...paths: string[]) => ({ version: 1, primary: PRIMARY, folders: paths.map((path, i) => ({ id: `f${i}`, label: `f${i}`, path })) });

  it.each([
    ["~", (h: string) => h],
    ["~/.botling", (h: string) => join(h, ".botling")],
    ["~/.botling/sub", (h: string) => join(h, ".botling", "sub")],
    ["~/.ssh", (h: string) => join(h, ".ssh")],
    ["~/.ssh/x", (h: string) => join(h, ".ssh", "x")],
  ])("refuses %s, and writes nothing", (_name, path) => {
    const h = home();
    expect(() => setUpSatellite(h.dataDir, config(h.work, path(h.home)), { home: h.home })).toThrow(/is, holds or lies inside/);
    expect(readPeerToken(h.dataDir)).toBeNull();
    expect(readSatelliteConfig(h.dataDir)).toBeNull();
  });

  it("compares real paths: a link into ~/.ssh is not a real path, and ~/.ssh as a link guards its target", () => {
    const h = home();
    symlinkSync(join(h.home, ".ssh", "x"), join(h.home, "link"));
    expect(() => setUpSatellite(h.dataDir, config(join(h.home, "link")), { home: h.home })).toThrow(/not an existing folder given as its real path/);
    const other = tempDir();
    mkdirSync(join(other, "home"));
    symlinkSync(join(h.home, "keys"), join(other, "home", ".ssh"));
    expect(() => setUpSatellite(h.dataDir, config(join(h.home, "keys", "x")), { home: join(other, "home") })).toThrow(/is, holds or lies inside/);
  });

  it("refuses a folder that does not exist or is a file; accepts a folder beside them and mints a new token each run", () => {
    const h = home();
    expect(() => setUpSatellite(h.dataDir, config(join(h.home, "missing")), { home: h.home })).toThrow(SatelliteConfigError);
    expect(() => setUpSatellite(h.dataDir, config(join(h.home, "afile")), { home: h.home })).toThrow(/not an existing folder/);
    // The root identity (R17's `root`) is read here; one the primary sent is replaced.
    const sent = { ...config(h.work), folders: [{ id: "f0", label: "f0", path: h.work, root: { dev: "1", ino: "2" } }] };
    const written = setUpSatellite(h.dataDir, sent, { home: h.home });
    const stat = statSync(h.work, { bigint: true });
    expect(written.folders[0]!.root).toEqual({ dev: String(stat.dev), ino: String(stat.ino) });
    expect(readSatelliteConfig(h.dataDir)!.folders[0]!.root).toEqual({ dev: String(stat.dev), ino: String(stat.ino) });
    const first = readPeerToken(h.dataDir);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    // Re-running setup makes the old peer.token fail (the hello check compares with the file at each hello, R06).
    setUpSatellite(h.dataDir, config(h.work), { home: h.home });
    expect(readPeerToken(h.dataDir)).not.toBe(first);
    expect(statSync(peerTokenPath(h.dataDir)).mode & 0o777).toBe(0o600);
  });
});

// ---------------------------------------------------------------- any login shell (posixCommand)

describe("every remote script runs under /bin/sh whatever the login shell is", () => {
  const script = sh`set -u
x=${"it's a \"value\" with $(x) and \\ and !"}
printf '%s|' "$x"
cat
printf '\n%s\n' 'line two'`;

  it("the command line is one line with no newline, backslash or ! outside the base64 word", () => {
    const { text } = posixCommand(script);
    expect(text).toMatch(WRAPPED);
    expect(text).not.toMatch(/[\n\\!]/);
  });

  const shells = ["/bin/sh", "/bin/bash", "/usr/bin/fish", "/bin/csh", "/usr/bin/tcsh", "/bin/zsh"].filter((path) => existsSync(path));
  it.each(shells)("%s as the login shell runs the script as /bin/sh would, stdin passed through", (shell) => {
    const expected = execFileSync("/bin/sh", ["-c", script.text], { input: "IN" }).toString("utf8");
    expect(expected).toBe("it's a \"value\" with $(x) and \\ and !|IN\nline two\n");
    expect(execFileSync(shell, ["-c", posixCommand(script).text], { input: "IN" }).toString("utf8")).toBe(expected);
  });
});

// ---------------------------------------------------------------- linger answers (fake host)

describe("linger check", () => {
  const answering = (code: number, stdout: string) => {
    const commands: string[] = [];
    const host: InstallHost = { alias: "box", exec: async (command) => { commands.push(command.text); return { code, stdout: Buffer.from(stdout), stderr: "" }; } };
    return { host, commands };
  };

  it("passes only on Linger=yes; no, no answer and an odd user name refuse; never runs sudo", async () => {
    await expect(checkLinger(answering(0, "user=sat\nLinger=yes\n").host)).resolves.toEqual({ user: "sat" });
    for (const out of ["user=sat\nLinger=no\n", "user=sat\n", "user=sat\nLinger=yes-ish\n"]) {
      const { host, commands } = answering(0, out);
      const error = await checkLinger(host).catch((e: unknown) => e) as SetupError;
      expect(error).toBeInstanceOf(SetupError);
      expect(error.kind).toBe("linger");
      expect(error.command).toBe("sudo loginctl enable-linger sat");
      expect(error.message).toContain("sudo loginctl enable-linger sat");
      for (const text of commands) expect(text).not.toMatch(/\bsudo\b/);
    }
    await expect(checkLinger(answering(0, "user=$(id)\nLinger=no\n").host)).rejects.toThrow(expect.objectContaining({ kind: "linger", command: undefined }));
    await expect(checkLinger(answering(80, "").host)).rejects.toThrow(expect.objectContaining({ kind: "systemd" }));
    expect(lingerCommand("sat")).toBe("sudo loginctl enable-linger sat");
  });
});

describe("checks made before anything runs on the satellite", () => {
  it("a configuration that is not a satellite configuration (a folder list over PEER_FOLDERS_BYTES of UTF-8, an unknown key, not JSON) is refused before any exec; a Node outside the data folder too", async () => {
    const commands: string[] = [];
    const host: InstallHost = { alias: "box", exec: async (command) => { commands.push(command.text); return { code: 0, stdout: Buffer.alloc(0), stderr: "" }; } };
    const r = "/home/sat/.botling";
    const nodeBin = `${r}/node-${pin.version}/bin/node`;
    // 64 folders of 1 600 two-byte characters: about 102 K of UTF-16 length but over PEER_FOLDERS_BYTES (192 KiB) of UTF-8.
    const folders = Array.from({ length: 64 }, (_, i) => ({ id: `f${i}`, label: `f${i}`, path: `/${"\u00e9".repeat(1600)}${i}` }));
    expect(Buffer.byteLength(JSON.stringify(folders))).toBeGreaterThan(PEER_FOLDERS_BYTES);
    expect(JSON.stringify(folders).length).toBeLessThan(PEER_FOLDERS_BYTES);
    await expect(writeSatelliteConfig(host, { root: r, nodeBin, config: { version: 1, primary: PRIMARY, folders } })).rejects.toThrow(expect.objectContaining({ kind: "config", message: expect.stringContaining("folders") }));
    await expect(writeSatelliteConfig(host, { root: r, nodeBin, config: { version: 1, primary: PRIMARY, folders: [], pad: "x" } })).rejects.toThrow(expect.objectContaining({ kind: "config" }));
    await expect(writeSatelliteConfig(host, { root: r, nodeBin, config: undefined })).rejects.toThrow(expect.objectContaining({ kind: "config" }));
    await expect(writeSatelliteConfig(host, { root: r, nodeBin: "/usr/bin/node", config: {} })).rejects.toThrow(expect.objectContaining({ kind: "config" }));
    expect(commands).toEqual([]);
    await writeSatelliteConfig(host, { root: r, nodeBin, config: { version: 1, primary: PRIMARY, folders: folders.slice(0, 50) } });
    expect(commands).toHaveLength(1);
  });

  it.runIf(remoteUsable)("the platform probe (run by a real sh) counts mv only when it is GNU mv with -T", async () => {
    const bin = tempDir();
    const local = (path: string): InstallHost => ({
      alias: "local",
      exec: async (command) => {
        const stdout = execFileSync("/bin/sh", ["-c", command.text], { env: { ...process.env, PATH: path } });
        return { code: 0, stdout, stderr: "" };
      },
    });
    const gnu = await checkPlatform(local(process.env.PATH ?? "/usr/bin:/bin"));
    expect(gnu.target).toMatch(/^linux-/);
    writeFileSync(join(bin, "mv"), "#!/bin/sh\necho 'BusyBox v1.36 multi-call binary. Usage: mv [-fin] SOURCE DEST'\n", { mode: 0o755 });
    await expect(checkPlatform(local(`${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`))).rejects.toThrow(/lacks mv \(GNU, with -T\)/);
  });
});

// ---------------------------------------------------------------- remote steps through the fake ssh and a real sh

let root: string;
let satHome: string;
let state: string;
let fakeBin: string;
let transport: SshTransport;
const saved = { ...process.env };

type Mode = "ok";

/** A satellite bundle whose server/main.cjs stands in for botlingd: --version, satellite setup, status --json. */
function makeBundle(salt: string, _mode: Mode = "ok"): SatelliteBundle {
  const dir = mkdtempSync(join(root, "bundle-"));
  mkdirSync(join(dir, "server"));
  writeFileSync(join(dir, "server", "main.cjs"), [
    "const fs = require('fs'), path = require('path'), crypto = require('crypto');",
    "const [cmd, sub] = process.argv.slice(2);",
    "const data = process.env.BOTLING_SERVER_DATA_DIR, st = process.env.R08_STATE;",
    "fs.appendFileSync(st + '/main.log', JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env).filter((k) => k.startsWith('BOTLING_')) }) + '\\n');",
    "if (cmd === '--version') { console.log('4.0.0'); process.exit(0); }",
    "if (cmd === 'satellite' && sub === 'setup') {",
    "  const text = fs.readFileSync(0, 'utf8'); JSON.parse(text);",
    "  if (process.env.R08_CONFIG_REFUSE === '1') { console.error('the allowed folder \"f0\" is, holds or lies inside this machine\\'s Botling data folder or ~/.ssh'); process.exit(2); }",
    "  fs.writeFileSync(path.join(data, 'satellite.json'), text, { mode: 0o600 });",
    "  fs.writeFileSync(path.join(data, 'peer.token'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });",
    "  console.log('satellite set up'); process.exit(0);",
    "}",
    "if (cmd === 'status' && sub === '--json') {",
    "  const stray = process.env.R08_STRAY_PID ? Number(process.env.R08_STRAY_PID) : null;",
    "  const active = stray !== null || fs.existsSync(st + '/active');",
    "  const pid = stray ?? (active ? Number(fs.readFileSync(st + '/pid', 'utf8')) : null);",
    "  console.log(JSON.stringify({ version: '4.0.0', dataDir: data, running: active, pid, socket: path.join(data, 'botlingd.sock'), answers: active && process.env.R08_UNHEALTHY !== '1', bots: 0, turns: [], backup: null, notes: [] }));",
    "  process.exit(0);",
    "}",
    "process.exit(9);",
  ].join("\n"));
  writeFileSync(join(dir, "salt.txt"), salt);
  const file = join(dir, "satellite.tgz");
  execFileSync("tar", ["-czf", file, "-C", dir, "server", "salt.txt"]);
  const tgz = readFileSync(file);
  return { tgz, version: `4.0.0+${sha(tgz)}` };
}

/** A fake Node tarball and the pin that names it (as in satellite-install.test.ts). */
function makeNode(): { pin: NodePin; file: string } {
  const dir = mkdtempSync(join(root, "node-"));
  const top = `node-${pin.version}-linux-x64`;
  mkdirSync(join(dir, top, "bin"), { recursive: true });
  writeFileSync(join(dir, top, "bin", "node"), `#!/bin/sh\nif [ "$1" = --version ]; then echo ${pin.version}; exit 0; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
  const file = join(dir, `${top}.tar.xz`);
  execFileSync("tar", ["-cJf", file, "-C", dir, top]);
  const entry = { file: `${top}.tar.xz`, sha256: sha(readFileSync(file)) };
  return { pin: { version: pin.version, targets: { "linux-x64": entry, "linux-arm64": entry } }, file };
}

const PROBE_OK = () => ["uname=Linux x86_64", "glibc=glibc 2.31", "ldd=ldd (GNU libc) 2.31", `home=${satHome}`, ...REQUIRED_TOOLS.map((t) => `has=${t}`)].join("\n");

/**
 * The transport, recording each script (decoded from posixCommand's wrapper, which every command must carry);
 * `during` runs while a command matching it is under way.
 */
function recorder(during?: { match: RegExp; run: () => void }): { host: InstallHost; texts: string[] } {
  const texts: string[] = [];
  const host: InstallHost = {
    alias: transport.alias,
    exec(command: RemoteCommand, opts: ExecOptions = {}) {
      const wrapped = WRAPPED.exec(command.text);
      if (!wrapped) throw new Error(`a command without the /bin/sh wrapper: ${command.text.slice(0, 80)}`);
      const text = Buffer.from(wrapped[1]!, "base64").toString("utf8");
      texts.push(text);
      if (/uname -sm/.test(text)) return Promise.resolve({ code: 0, stdout: Buffer.from(PROBE_OK()), stderr: "" });
      if (during && during.match.test(text)) during.run();
      return transport.exec(command, opts);
    },
  };
  return { host, texts };
}

const botling = () => join(satHome, ".botling");
const unitFile = () => unitPaths(satHome).file;
const current = () => readlinkSync(join(botling(), "current"));
const appDirs = () => readdirSync(botling()).filter((n) => n.startsWith("app-")).sort();
const systemctlLog = () => (existsSync(join(state, "systemctl.log")) ? readFileSync(join(state, "systemctl.log"), "utf8") : "");
const pidNow = () => Number(readFileSync(join(state, "pid"), "utf8"));
const fast = { sleep: () => new Promise<void>((r) => setImmediate(r)), timeoutMs: 5_000 };

describe.runIf(remoteUsable)("setup, upgrade and remove (real sh through the fake ssh)", () => {
  let nodePin: NodePin;
  let work: string;
  const options = (bundle: SatelliteBundle, extra: Partial<SetupOptions> = {}): SetupOptions => ({
    bundle, pin: nodePin, config: { version: 1, primary: PRIMARY, folders: [{ id: "work", label: "work", path: work }] }, health: fast, ...extra,
  });

  beforeEach(async () => {
    root = mkdtempSync("/tmp/r08-");
    satHome = join(root, "sat home's $(x)");
    state = join(root, "state");
    fakeBin = join(root, "bin");
    work = join(satHome, "work");
    const dataDir = join(root, "d");
    for (const dir of [satHome, state, fakeBin, dataDir, work]) mkdirSync(dir, { recursive: true });
    const ssh = join(root, "ssh");
    writeFileSync(ssh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
    const script = (name: string, lines: string[]) => writeFileSync(join(fakeBin, name), ["#!/bin/sh", ...lines, ""].join("\n"), { mode: 0o755 });
    script("curl", ['out=""; while [ $# -gt 0 ]; do [ "$1" = -o ] && { out=$2; shift; }; shift; done', 'cp "$R07_CURL_FILE" "$out"']);
    script("sudo", ['printf "%s\\n" "$*" >> "$R08_STATE/sudo.log"', "exit 1"]);
    script("loginctl", [
      'printf "%s\\n" "$*" >> "$R08_STATE/loginctl.log"',
      '[ "$R08_LINGER" = none ] && exit 1',
      'printf "Linger=%s\\n" "$R08_LINGER"',
    ]);
    script("systemctl", [
      "# fake systemctl --user: a pretend unit state in $R08_STATE (active, enabled, pid)",
      'printf "%s\\n" "$*" >> "$R08_STATE/systemctl.log"',
      '[ "$1" = --user ] || exit 64',
      "shift",
      'case "$1" in',
      "  daemon-reload) exit 0;;",
      '  enable) touch "$R08_STATE/enabled"; exit 0;;',
      '  is-active) [ "$2" = --quiet ] && q=1 || q=0',
      '    if [ -f "$R08_STATE/active" ]; then [ $q = 1 ] || echo active; exit 0; fi',
      '    [ $q = 1 ] || echo inactive; exit 3;;',
      '  start|restart) n=$(cat "$R08_STATE/pid" 2>/dev/null || echo 100)',
      '    [ "$R08_SAME_PID" = 1 ] && [ -f "$R08_STATE/active" ] || n=$((n + 1))',
      '    echo $n > "$R08_STATE/pid"; touch "$R08_STATE/active"; exit 0;;',
      '  disable) rm -f "$R08_STATE/enabled"; [ "$R08_STUCK" = 1 ] || rm -f "$R08_STATE/active"; exit 0;;',
      '  show) [ "$2 $3 $4" = "-p MainPID --value" ] || exit 1',
      '    if [ -f "$R08_STATE/active" ]; then cat "$R08_STATE/pid"; else echo 0; fi; exit 0;;',
      "  *) exit 1;;",
      "esac",
    ]);
    const shell = join(root, "login-shell");
    writeFileSync(shell, [
      "#!/bin/sh",
      "# a fake login shell: the profile prints a banner (with a PATH= line of its own), then the command runs with the login PATH",
      'echo "Welcome to the satellite"',
      'echo "PATH=/from/the/banner"',
      '[ "$1" = -lc ] && shift',
      `PATH=${LOGIN_PATH}; export PATH`,
      'exec /bin/sh -c "$1"',
      "",
    ].join("\n"), { mode: 0o755 });
    const node = makeNode();
    nodePin = node.pin;
    Object.assign(process.env, SESSION_ENV, {
      FAKE_SSH_LOG: join(root, "argv.log"), FAKE_SSH_HOME: satHome, R07_CURL_FILE: node.file, R08_STATE: state, R08_LINGER: "yes",
      SHELL: shell, PATH: `${fakeBin}:${saved.PATH ?? "/usr/bin:/bin"}`,
    });
    transport = new SshTransport({ alias: "satellite", dataDir, ssh });
    await transport.startMaster();
  });

  afterEach(async () => {
    await transport.stop(200).catch(() => undefined);
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(saved, key)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });

  const sshArgv = () => readFileSync(join(root, "argv.log"), "utf8");
  const noSudo = (texts: string[]) => {
    expect(existsSync(join(state, "sudo.log"))).toBe(false);
    for (const text of texts) expect(text).not.toMatch(/\bsudo\b/);
  };

  it("first setup: config on stdin, a unit with the login PATH and no SSH session variables, started and healthy", async () => {
    const bundle = makeBundle("one");
    const { host, texts } = recorder();
    const result = await setUpSatelliteHost(host, options(bundle));
    expect(result).toMatchObject({ outcome: "ready", restarted: false, pid: 101, socket: join(botling(), "botlingd.sock"), bundle: "installed" });

    const unit = readFileSync(unitFile(), "utf8");
    // The SSH session had SSH_AUTH_SOCK, DISPLAY and SSH_* set (SESSION_ENV): none of it is in the unit.
    for (const key of Object.keys(SESSION_ENV)) expect(unit).not.toContain(key);
    expect(unit).not.toContain(fakeBin);
    expect(unit).not.toContain("/from/the/banner");
    expect(unit.split("\n").filter((line) => line.startsWith("Environment="))).toEqual([
      expect.stringMatching(/^Environment="BOTLING_SERVER_DATA_DIR=/), 'Environment="BOTLING_SERVICE=1"', `Environment="PATH=${LOGIN_PATH}"`,
    ]);
    expect(unit).toMatch(/ExecStart=.*\/current\/server\/main\.cjs" start/);
    expect(statSync(unitFile()).mode & 0o777).toBe(0o644);
    // The unit runs current/server/main.cjs, so botlingd's outDir is current/ (or the app folder it names), where the
    // installer wrote `version`: the peer welcome has a bundle version (R06 readBundleVersion).
    expect(readBundleVersion(join(botling(), "current"))).toBe(bundle.version);
    expect(readBundleVersion(join(botling(), current()))).toBe(bundle.version);
    expect(readdirSync(unitPaths(satHome).dir)).toEqual(["botlingd.service"]);

    expect(JSON.parse(readFileSync(join(botling(), "satellite.json"), "utf8"))).toEqual(options(bundle).config);
    const token = readFileSync(join(botling(), "peer.token"), "utf8");
    expect(sshArgv()).not.toContain(token);
    expect(sshArgv()).not.toContain(PRIMARY); // the configuration went on stdin, not on a command line
    expect(JSON.stringify(result)).not.toContain(token);
    expect(systemctlLog()).toMatch(/--user daemon-reload\n--user enable botlingd\.service\n--user is-active --quiet botlingd\.service\n--user start botlingd\.service\n/);
    // The bundle's CLI ran with the data folder set by setup, and without the session's socket override.
    // (R07's --version try-run sets no data folder and is not one of these.)
    const runs = readFileSync(join(state, "main.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { argv: string[]; env: string[] })
      .filter((run) => run.argv[0] === "satellite" || run.argv[0] === "status");
    expect(runs.map((run) => run.argv[0])).toEqual(expect.arrayContaining(["satellite", "status"]));
    for (const run of runs) expect(run.env).not.toContain("BOTLING_SERVER_SOCKET");
    noSudo(texts);
  });

  it("Linger=no (or no answer) stops setup before anything is written, with the exact command; sudo never runs", async () => {
    for (const linger of ["no", "none"]) {
      process.env.R08_LINGER = linger;
      const { host, texts } = recorder();
      const error = await setUpSatelliteHost(host, options(makeBundle("one"))).catch((e: unknown) => e) as SetupError;
      expect(error).toBeInstanceOf(SetupError);
      expect(error.kind).toBe("linger");
      const command = `sudo loginctl enable-linger ${userInfo().username}`;
      expect(error.command).toBe(command);
      expect(error.message).toContain(command);
      expect(existsSync(botling())).toBe(false);
      expect(existsSync(unitFile())).toBe(false);
      expect(systemctlLog()).toBe("");
      expect(texts).toHaveLength(2); // the platform probe and the linger check
      noSudo(texts);
    }
  });

  it("a configuration the satellite refuses stops setup before the service is installed", async () => {
    process.env.R08_CONFIG_REFUSE = "1";
    const { host } = recorder();
    await expect(setUpSatelliteHost(host, options(makeBundle("one")))).rejects.toThrow(expect.objectContaining({ kind: "config", message: expect.stringContaining("lies inside") }));
    expect(existsSync(unitFile())).toBe(false);
    expect(systemctlLog()).toBe("");
  });

  it("an upgrade with a running worker (or an unknown count) stages but does not restart; with none it restarts, then deletes the old folder", async () => {
    const a = makeBundle("one");
    const b = makeBundle("two");
    await setUpSatelliteHost(recorder().host, options(a));
    const appA = current();
    expect(pidNow()).toBe(101);

    const running = await setUpSatelliteHost(recorder().host, options(b, { workersRunning: async () => 1 }));
    expect(running).toMatchObject({ outcome: "waiting", workers: 1, bundle: "installed" });
    const appB = `app-${parseBundleVersion(b.version).hash}`;
    expect(current()).toBe(appB); // staged
    expect(appDirs()).toEqual([appA, appB].sort());
    expect(pidNow()).toBe(101);
    expect(systemctlLog()).not.toMatch(/restart/);

    // A bundle staged earlier is still pending on the next run (unchanged bundle), and unknown counts keep waiting.
    for (const workersRunning of [undefined, async () => { throw new Error("no link"); }, async () => Number.NaN, async () => -1, async () => 0.5]) {
      const again = await setUpSatelliteHost(recorder().host, options(b, workersRunning ? { workersRunning } : {}));
      expect(again).toMatchObject({ outcome: "waiting", workers: null, bundle: "unchanged" });
    }
    expect(systemctlLog()).not.toMatch(/restart/);
    expect(pidNow()).toBe(101);

    const done = await setUpSatelliteHost(recorder().host, options(b, { workersRunning: async () => 0 }));
    expect(done).toMatchObject({ outcome: "ready", restarted: true, pid: 102, removed: [appA] });
    expect(systemctlLog()).toMatch(/--user restart botlingd\.service/);
    expect(appDirs()).toEqual([appB]);

    // Nothing pending and the service running: no restart.
    const idle = await setUpSatelliteHost(recorder().host, options(b, { workersRunning: async () => 0 }));
    expect(idle).toMatchObject({ outcome: "ready", restarted: false, pid: 102, removed: [] });
  });

  it("CS-02: the worker count is asked after the bundle is staged; a worker that starts during the upload stops the restart", async () => {
    await setUpSatelliteHost(recorder().host, options(makeBundle("one")));
    let workers = 0;
    const { host } = recorder({ match: /upload\.tgz/, run: () => { workers = 1; } });
    const result = await setUpSatelliteHost(host, options(makeBundle("two"), { workersRunning: async () => workers }));
    expect(result).toMatchObject({ outcome: "waiting", workers: 1 });
    expect(systemctlLog()).not.toMatch(/restart/);
  });

  it("health: a restart that keeps the old pid, or a service that never answers, fails and keeps the previous folder", async () => {
    await setUpSatelliteHost(recorder().host, options(makeBundle("one")));
    const appA = current();
    process.env.R08_SAME_PID = "1";
    await expect(setUpSatelliteHost(recorder().host, options(makeBundle("two"), { workersRunning: async () => 0, health: { ...fast, timeoutMs: 0 } })))
      .rejects.toThrow(expect.objectContaining({ kind: "health" }));
    expect(appDirs()).toContain(appA);
    delete process.env.R08_SAME_PID;
    process.env.R08_UNHEALTHY = "1";
    await expect(setUpSatelliteHost(recorder().host, options(makeBundle("three"), { workersRunning: async () => 0, health: { ...fast, timeoutMs: 0 } })))
      .rejects.toThrow(expect.objectContaining({ kind: "health" }));
    expect(appDirs()).toContain(appA);
  });

  it("health: a botlingd that answers for the data folder but is not the unit's MainPID (started some other way) is not the service", async () => {
    const bundle = makeBundle("one");
    process.env.R08_STRAY_PID = "555";
    await expect(setUpSatelliteHost(recorder().host, options(bundle, { health: { ...fast, timeoutMs: 0 } })))
      .rejects.toThrow(expect.objectContaining({ kind: "health" }));
    delete process.env.R08_STRAY_PID;
    // The same bundle again (nothing pending): the unit's own process answers.
    await expect(setUpSatelliteHost(recorder().host, options(bundle))).resolves.toMatchObject({ outcome: "ready", restarted: false, pid: pidNow() });
  });

  it("remove: stops and disables the unit, leaves no unit and no token; keeps sign-ins, user folders and server.db", async () => {
    await setUpSatelliteHost(recorder().host, options(makeBundle("one")));
    mkdirSync(join(satHome, ".claude"));
    writeFileSync(join(satHome, ".claude", ".credentials.json"), "{}");
    writeFileSync(join(work, "notes.txt"), "mine");
    writeFileSync(join(botling(), "server.db"), "db");
    writeFileSync(join(botling(), "botlingd.token"), "t".repeat(64));
    // Names that only look like the installer's are not its own: kept.
    const lookalikes = ["app-notes", `app-${"a".repeat(63)}`, `app-${"A".repeat(64)}`, "node-modules", "node-v24-old notes", ".stage-a b", ".current-x"];
    for (const name of lookalikes) mkdirSync(join(botling(), name));
    writeFileSync(join(botling(), ".stage-abc123"), "");
    writeFileSync(join(botling(), ".current-4242"), "");
    const { host, texts } = recorder();
    await removeSatelliteInstall(host);
    expect(readdirSync(botling()).filter((n) => lookalikes.includes(n)).sort()).toEqual([...lookalikes].sort());
    for (const name of [".stage-abc123", ".current-4242"]) expect(existsSync(join(botling(), name))).toBe(false);
    expect(existsSync(unitFile())).toBe(false);
    expect(systemctlLog()).toMatch(/--user disable --now botlingd\.service/);
    expect(existsSync(join(state, "active"))).toBe(false);
    for (const name of ["peer.token", "botlingd.token", "satellite.json", "current"]) expect(existsSync(join(botling(), name))).toBe(false);
    expect(readdirSync(botling()).filter((n) => (n.startsWith("app-") || n.startsWith("node-")) && !lookalikes.includes(n))).toEqual([]);
    expect(readFileSync(join(satHome, ".claude", ".credentials.json"), "utf8")).toBe("{}");
    expect(readFileSync(join(work, "notes.txt"), "utf8")).toBe("mine");
    expect(readFileSync(join(botling(), "server.db"), "utf8")).toBe("db");
    noSudo(texts);
    await expect(removeSatelliteInstall(recorder().host)).resolves.toBeUndefined(); // again: nothing left, no error
    // The home folder (or /) is never taken for the data folder: refused before the remove script runs.
    mkdirSync(join(satHome, `app-${"b".repeat(64)}`));
    for (const wrong of [satHome, `${satHome}/`, "/"]) {
      const rec = recorder();
      await expect(removeSatelliteInstall(rec.host, { root: wrong })).rejects.toThrow(expect.objectContaining({ kind: "remove" }));
      expect(rec.texts.some((text) => /rm -rf/.test(text))).toBe(false);
    }
    expect(existsSync(join(satHome, `app-${"b".repeat(64)}`))).toBe(true);
  });

  it("CS-15: remove refuses and deletes nothing while the service is still running after the stop", async () => {
    await setUpSatelliteHost(recorder().host, options(makeBundle("one")));
    process.env.R08_STUCK = "1";
    await expect(removeSatelliteInstall(recorder().host)).rejects.toThrow(expect.objectContaining({ kind: "remove" }));
    expect(existsSync(unitFile())).toBe(true);
    expect(existsSync(join(botling(), "peer.token"))).toBe(true);
    expect(lstatSync(join(botling(), "current")).isSymbolicLink()).toBe(true);
  });

  it("re-running setup mints a new peer.token (the old one stops opening links)", async () => {
    await setUpSatelliteHost(recorder().host, options(makeBundle("one")));
    const first = readFileSync(join(botling(), "peer.token"), "utf8");
    await setUpSatelliteHost(recorder().host, options(makeBundle("one")));
    expect(readFileSync(join(botling(), "peer.token"), "utf8")).not.toBe(first);
  });
});
