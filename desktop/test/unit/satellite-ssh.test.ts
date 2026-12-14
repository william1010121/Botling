// The SSH transport to a satellite (card R03, docs/remote-server-ssh.md "SSH handling"), driven against a fake `ssh`
// (test/fixtures/satellite-ssh/fake-ssh.mjs) that logs every argv. Nothing here opens a network connection.
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CONTROL_SUFFIX_ROOM, FIXED_OPTIONS, SOCKET_PATH_MAX, SshError, SshTransport, checkAlias, parseSshG, sh, socketPaths, sshArgv,
} from "../../src/server/satellites/ssh";
import { processTreeAdapter, type ProcessTreeAdapter } from "../../src/core/process/tree";

const FAKE = resolve(__dirname, "../fixtures/satellite-ssh/fake-ssh.mjs");
const SECRET = "pt_9f8e7d6c5b4a39281706f5e4d3c2b1a0SECRET";

let root: string;
let dataDir: string;
let ssh: string;
let logFile: string;
let home: string;
const transports: SshTransport[] = [];
const saved = { ...process.env };

/** Short /tmp-based folders: a socket path must stay under 104 bytes (the default macOS temp folder is long). */
function shortTemp(prefix: string): string {
  return mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), prefix));
}

beforeEach(() => {
  root = shortTemp("r03-");
  dataDir = join(root, "d");
  home = join(root, "home");
  mkdirSync(dataDir);
  mkdirSync(join(home, ".botling"), { recursive: true });
  logFile = join(root, "argv.log");
  ssh = join(root, "ssh");
  writeFileSync(ssh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
  process.env.FAKE_SSH_LOG = logFile;
  process.env.FAKE_SSH_HOME = home;
});

afterEach(async () => {
  for (const t of transports.splice(0)) await t.stop(200).catch(() => undefined);
  for (const key of Object.keys(process.env)) if (key.startsWith("FAKE_SSH_")) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
});

const runs = (): string[][] => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);
const masters = () => runs().filter((argv) => argv.includes("-N"));

function make(alias = "buildbox", extra: Partial<ConstructorParameters<typeof SshTransport>[0]> = {}, lines?: string[]): SshTransport {
  const t = new SshTransport({ alias, dataDir, ssh, log: lines ? (l) => lines.push(l) : undefined, ...extra });
  transports.push(t);
  return t;
}

/** Waits for `test` to hold, checked on each turn of a short poll (the event is a file or a state the fake writes). */
async function until(test: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 20)); // CS-08: fixed delay kept — polling for a file the fake process writes
  }
}

describe("alias check", () => {
  const bad = ["a;b", "$(id)", "`id`", "-oProxyCommand=touch x", "-p", "%h", "a b", "a\nb", "", "a/b", "a@b", "a:b", "x".repeat(256), "ü"];

  it.each(bad)("refuses %j before anything is spawned", (alias) => {
    expect(() => checkAlias(alias)).toThrow(SshError);
    expect(() => make(alias)).toThrow(expect.objectContaining({ kind: "alias" }));
    expect(runs()).toEqual([]);
  });

  it("the argv builder checks the alias again and puts it right after --", () => {
    expect(() => sshArgv("-oProxyCommand=x", "/tmp/c", { kind: "master" })).toThrow(expect.objectContaining({ kind: "alias" }));
    const argv = sshArgv("buildbox", "/tmp/c", { kind: "exec", command: sh`true` });
    expect(argv.slice(-3)).toEqual(["--", "buildbox", "true"]);
  });

  it("refuses a value that is not a string", () => {
    for (const value of [undefined, null, 7, ["a"], { toString: () => "a" }]) expect(() => checkAlias(value)).toThrow(SshError);
  });

  it("accepts plain aliases", () => {
    for (const alias of ["buildbox", "gpu-01.lab", "a_b", "A.9"]) expect(checkAlias(alias)).toBe(alias);
  });
});

describe("argv", () => {
  it("every ssh run carries the fixed options, our own control socket, and the alias right after --", async () => {
    mkdirSync(join(home, "run"));
    const remoteSock = join(home, "run", "botlingd.sock");
    const remote = net.createServer((s) => s.end("hello")).listen(remoteSock);
    writeFileSync(join(home, ".botling", "peer.token"), `${SECRET}\n`);
    try {
      const t = make();
      await t.resolve();
      await t.startMaster();
      expect(await t.check()).toBe(true);
      await t.forward(remoteSock);
      await t.exec(sh`true`);
      await t.readSecret(".botling/peer.token");
      await t.cancelForward(remoteSock);
      expect(await t.stop()).toBe(true);
    } finally {
      remote.close();
    }
    const all = runs();
    const { control } = socketPaths(dataDir, "buildbox");
    expect(all.length).toBeGreaterThanOrEqual(8);
    const kinds = new Set<string>();
    for (const argv of all) {
      const dash = argv.indexOf("--");
      expect(dash).toBeGreaterThan(0);
      expect(argv[dash + 1]).toBe("buildbox");
      expect(argv.length - dash - 2).toBeLessThanOrEqual(1); // at most the one remote command string
      const before = argv.slice(0, dash);
      const forwardRun = argv.includes("-O") && ["forward", "cancel"].includes(argv[argv.indexOf("-O") + 1]!);
      for (let i = 0; i < FIXED_OPTIONS.length; i += 2) {
        if (forwardRun && FIXED_OPTIONS[i + 1] === "ClearAllForwardings=yes") continue;
        const at = before.findIndex((a, j) => a === "-o" && before[j + 1] === FIXED_OPTIONS[i + 1]);
        expect(at, `${FIXED_OPTIONS[i + 1]} in ${JSON.stringify(argv)}`).toBeGreaterThanOrEqual(0);
      }
      for (const must of [
        "BatchMode=yes", "StrictHostKeyChecking=yes", "ForwardAgent=no", "RemoteCommand=none", "RequestTTY=no", "UpdateHostKeys=no", "GatewayPorts=no",
        "Tunnel=no", "StreamLocalBindMask=0177", "StreamLocalBindUnlink=yes", "VerifyHostKeyDNS=no", "PermitLocalCommand=no", "ForwardX11=no",
      ]) expect(before).toContain(must);
      expect(before).not.toContain("-R");
      expect(before[before.indexOf("-S") + 1]).toBe(control);
      if (forwardRun) {
        // ClearAllForwardings would clear this run's own -L; it reads no user config instead.
        expect(before[before.indexOf("-F") + 1]).toBe("/dev/null");
        expect(before).not.toContain("ClearAllForwardings=yes");
      } else expect(before).toContain("ClearAllForwardings=yes");
      if (argv.includes("-N")) {
        kinds.add("master");
        expect(before.slice(0, 2)).toEqual(["-M", "-N"]);
        expect(before).toContain("ControlMaster=yes");
        expect(before).toContain("ControlPersist=no");
        expect(before).not.toContain("ControlMaster=no");
      } else if (argv[0] === "-G") kinds.add("resolve");
      else {
        kinds.add(argv.includes("-O") ? `-O ${argv[argv.indexOf("-O") + 1]}` : "exec");
        expect(before).toContain("ControlMaster=no");
        expect(before).toContain("ProxyCommand=false");
      }
    }
    expect([...kinds].sort()).toEqual(["-O cancel", "-O check", "-O exit", "-O forward", "exec", "master", "resolve"]);
    // No run carried the user's config forwardings to the master.
    expect(existsSync(`${control}.config-forwards`)).toBe(false);
  });

  it("ssh -G is parsed into lower-case keys, keeping repeated keys", async () => {
    const config = await make().resolve();
    expect(config.get("hostname")).toEqual(["buildbox.example"]);
    expect(config.get("identityfile")).toEqual(["~/.ssh/id_ed25519", "~/.ssh/id_rsa"]);
    expect(config.get("identityagent")).toEqual(["/tmp/agent.sock"]);
    expect(config.get("batchmode")).toEqual(["yes"]);
    expect(parseSshG("Port 22\n\nbad\n").get("port")).toEqual(["22"]);
  });

  it("an exec with no live master is refused, and a client never falls back to its own connection", async () => {
    const t = make();
    await expect(t.exec(sh`true`)).rejects.toMatchObject({ kind: "no-master" });
    await t.startMaster();
    await t.stop();
    await expect(t.exec(sh`true`)).rejects.toMatchObject({ kind: "no-master" });
    expect(await t.check()).toBe(false);
  });

  it("a client whose master's socket vanished fails instead of opening its own connection", async () => {
    const t = make();
    await t.startMaster();
    const { control } = socketPaths(dataDir, "buildbox");
    rmSync(control); // the transport still thinks the master is live
    const result = await t.exec(sh`true`);
    expect(result.code).toBe(255);
    expect(existsSync(`${control}.direct-connection`)).toBe(false);
  });

  it("a master that fails (changed host key) rejects with ssh's message on one line and leaves the transport free", async () => {
    process.env.FAKE_SSH_MASTER = "hostkey";
    const t = make();
    await expect(t.startMaster()).rejects.toMatchObject({ kind: "exit", message: expect.stringContaining("Host key verification failed.") });
    await until(() => t.masterState === "none");
    delete process.env.FAKE_SSH_MASTER;
    await t.startMaster();
    expect(t.masterState).toBe("live");
  });
});

describe("control folder and sockets", () => {
  it("the control folder is made 0700 and the forwarded socket is 0600 and reaches the satellite's socket", async () => {
    mkdirSync(join(dataDir, "ssh"), { mode: 0o755 });
    chmodSync(join(dataDir, "ssh"), 0o755);
    const remoteSock = join(home, "botlingd.sock");
    const remote = net.createServer((s) => s.end("from satellite")).listen(remoteSock);
    try {
      const t = make();
      await t.startMaster();
      expect(lstatSync(join(dataDir, "ssh")).mode & 0o777).toBe(0o700);
      const local = await t.forward(remoteSock);
      expect(local).toBe(socketPaths(dataDir, "buildbox").forward);
      const st = lstatSync(local);
      expect(st.isSocket()).toBe(true);
      expect(st.mode & 0o777).toBe(0o600);
      const reply = await new Promise<string>((res, rej) => {
        let text = "";
        net.connect(local).on("data", (d) => { text += d; }).on("end", () => res(text)).on("error", rej);
      });
      expect(reply).toBe("from satellite");
    } finally {
      remote.close();
    }
  });

  it("a forwarded socket other users could open is cancelled and refused", async () => {
    process.env.FAKE_SSH_WIDE = "1";
    const t = make();
    await t.startMaster();
    await expect(t.forward("/run/user/1000/botlingd.sock")).rejects.toMatchObject({ kind: "socket" });
    expect(runs().some((argv) => argv.includes("-O") && argv[argv.indexOf("-O") + 1] === "cancel")).toBe(true);
  });

  it.each(["relative.sock", "/a/../b.sock", "/a b.sock", "/a:b.sock", "/a\nb", "/a;rm.sock", "/$(id)"])("refuses the remote socket path %j", async (path) => {
    const t = make();
    await t.startMaster();
    await expect(t.forward(path)).rejects.toMatchObject({ kind: "path" });
    expect(runs().some((argv) => argv.includes("forward"))).toBe(false);
  });

  it("a control folder that is a link is refused before ssh starts", async () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    chmodSync(elsewhere, 0o755);
    symlinkSync(elsewhere, join(dataDir, "ssh"));
    const t = make();
    await expect(t.startMaster()).rejects.toMatchObject({ kind: "path" });
    expect(masters()).toEqual([]);
    expect(lstatSync(elsewhere).mode & 0o777).toBe(0o755); // the link's target is not touched
  });

  it("names stay short and the control path leaves room for ssh's temporary suffix", () => {
    const { control, forward } = socketPaths(dataDir, "a".repeat(255));
    expect(control.endsWith(".cm")).toBe(true);
    expect(control.slice(join(dataDir, "ssh").length + 1)).toMatch(/^[0-9a-f]{16}\.cm$/);
    expect(forward.slice(join(dataDir, "ssh").length + 1)).toMatch(/^[0-9a-f]{16}\.sock$/);
    expect(socketPaths(dataDir, "other").control).not.toBe(control);
    // The longest data folder that fits, and one byte more.
    const fixed = "/ssh/0123456789abcdef.cm".length;
    const fits = `/${"d".repeat(SOCKET_PATH_MAX - CONTROL_SUFFIX_ROOM - fixed - 1)}`;
    expect(Buffer.byteLength(socketPaths(fits, "x").control)).toBe(SOCKET_PATH_MAX - CONTROL_SUFFIX_ROOM);
    expect(() => socketPaths(`${fits}d`, "x")).toThrow(expect.objectContaining({ kind: "path" }));
  });

  it.each(["/tmp/%d", "/tmp/${HOME}", "/tmp/$HOME", "relative/data"])("a data folder ssh would expand (%j) is refused before anything is spawned", (dir) => {
    expect(() => make("buildbox", { dataDir: dir })).toThrow(expect.objectContaining({ kind: "path" }));
    expect(runs()).toEqual([]);
  });

  it("a data folder too long for a socket path is refused before anything is spawned", () => {
    expect(() => make("buildbox", { dataDir: `/tmp/${"long-folder-name/".repeat(6)}` })).toThrow(expect.objectContaining({ kind: "path" }));
    expect(runs()).toEqual([]);
  });
});

describe("remote commands and secrets", () => {
  const evil = [`'; touch PWNED; echo '`, "$(touch PWNED)", "`touch PWNED`", "a\nb; touch PWNED", "\\'\"$HOME", "-n", "*"];

  it.each(evil)("a value %j reaches the remote shell as one literal word", async (value) => {
    const t = make();
    await t.startMaster();
    const result = await t.exec(sh`printf '%s|' ${value} ${"second"}`);
    expect(result.code).toBe(0);
    expect(result.stdout.toString()).toBe(`${value}|second|`);
    expect(existsSync(join(home, "PWNED"))).toBe(false);
  });

  it("a value with a NUL byte is refused; stdin carries values that should not be on the command line", async () => {
    expect(() => sh`echo ${"a\0b"}`).toThrow(SshError);
    const t = make();
    await t.startMaster();
    const result = await t.exec(sh`cat`, { stdin: "from stdin 秘密" });
    expect(result.stdout.toString()).toBe("from stdin 秘密");
    await expect(t.exec({ text: "id", brand: "x" } as never)).rejects.toMatchObject({ kind: "output" });
  });

  it("peer.token is read into memory: never in argv, the log, or an error", async () => {
    writeFileSync(join(home, ".botling", "peer.token"), `${SECRET}\n`);
    const lines: string[] = [];
    const t = make("buildbox", {}, lines);
    await t.startMaster();
    expect(await t.readSecret(".botling/peer.token")).toBe(SECRET);
    expect(lines.length).toBeGreaterThan(0);

    const errors: string[] = [];
    const fail = async (content: string | null) => {
      if (content === null) rmSync(join(home, ".botling", "peer.token"), { force: true });
      else writeFileSync(join(home, ".botling", "peer.token"), content);
      const error = await t.readSecret(".botling/peer.token").then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(SshError);
      errors.push((error as Error).message, String((error as Error).stack));
    };
    await fail(`${SECRET}\u0007`); // a control character
    await fail(`${SECRET} ${SECRET}`); // a space
    await fail(SECRET.repeat(200)); // over the size cap
    await fail("short"); // too short
    await fail(null); // missing file
    expect(errors.join("\n")).toContain(".botling/peer.token");

    const everything = [JSON.stringify(runs()), lines.join("\n"), errors.join("\n")].join("\n");
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(SECRET.slice(0, 16));
  });
});

describe("process group exit (CS-15)", () => {
  it("a replacement master starts only after the old master's whole group has exited", async () => {
    const pidFile = join(root, "child.pid");
    process.env.FAKE_SSH_CHILD_PIDFILE = pidFile;
    const t = make();
    await t.startMaster();
    await until(() => existsSync(pidFile));
    const childPid = Number(readFileSync(pidFile, "utf8"));
    delete process.env.FAKE_SSH_CHILD_PIDFILE;

    // The leader exits on `-O exit`; its child ignores SIGTERM and keeps the group alive through a long grace.
    const stopping = t.stop(30_000);
    let settled = false;
    void stopping.then(() => { settled = true; });
    await until(() => runs().some((argv) => argv.includes("exit")));
    await until(() => { try { process.kill(childPid, 0); return true; } catch { return false; } });
    await expect(t.startMaster()).rejects.toMatchObject({ kind: "busy" });
    expect(t.masterState).toBe("retiring");
    expect(settled).toBe(false);
    expect(masters()).toHaveLength(1);

    process.kill(childPid, "SIGKILL");
    expect(await stopping).toBe(true);
    expect(t.masterState).toBe("none");
    await t.startMaster();
    expect(masters()).toHaveLength(2);
  });

  it("a group that cannot be confirmed gone keeps the transport refusing new masters until a later stop confirms it", async () => {
    const real = processTreeAdapter();
    let stuck = true;
    const adapter: ProcessTreeAdapter = {
      platform: real.platform,
      verified: real.verified,
      spawn(command, args, options) {
        const proc = real.spawn(command, args, options);
        if (!args.includes("-N")) return proc;
        return { ...proc, pid: proc.pid, child: proc.child, gone: () => !stuck && (proc.gone?.() ?? false), terminate: (o) => proc.terminate(o).then((r) => (stuck ? { ...r, alive: true } : r)) };
      },
    };
    const gone: number[] = [];
    const t = make("buildbox", { adapter, onMasterGone: () => gone.push(1) });
    await t.startMaster();
    expect(await t.stop(100)).toBe(false);
    expect(t.masterState).toBe("retiring");
    await expect(t.startMaster()).rejects.toMatchObject({ kind: "busy" });
    expect(gone).toEqual([]);
    stuck = false;
    expect(await t.stop(100)).toBe(true);
    expect(gone).toEqual([1]);
    await t.startMaster();
    expect(masters()).toHaveLength(2);
  });

  it("a master that left its process group (ForkAfterAuthentication) is told to exit before the transport is free", async () => {
    const pidFile = join(root, "fork.pid");
    process.env.FAKE_SSH_FORK = "1";
    process.env.FAKE_SSH_FORK_PIDFILE = pidFile;
    const t = make();
    try {
      await t.startMaster().catch(() => undefined); // the first ssh exits 0 at once, before or after `-O check` answers
      delete process.env.FAKE_SSH_FORK;
      await until(() => t.masterState === "none");
      // Free only once nothing answers on our control socket: the forked master was told `-O exit`.
      expect(await t.check()).toBe(false);
      expect(runs().some((argv) => argv.includes("-O") && argv[argv.indexOf("-O") + 1] === "exit")).toBe(true);
      await t.startMaster();
      expect(t.masterState).toBe("live");
    } finally {
      try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* already gone */ }
    }
  });

  it("a stale control socket whose check cannot run keeps the transport refusing new masters (fail closed)", async () => {
    const real = processTreeAdapter();
    const pids: number[] = [];
    let checksFail = false;
    const adapter: ProcessTreeAdapter = {
      platform: real.platform,
      verified: real.verified,
      spawn(command, args, options) {
        if (checksFail && args.includes("check")) throw new Error("spawn failed");
        const proc = real.spawn(command, args, options);
        if (args.includes("-N")) pids.push(proc.pid);
        return proc;
      },
    };
    const t = make("buildbox", { adapter });
    await t.startMaster();
    checksFail = true;
    process.kill(pids[0]!, "SIGKILL"); // leaves the control socket file behind
    expect(await t.stop(100)).toBe(false);
    expect(t.masterState).toBe("retiring");
    await expect(t.startMaster()).rejects.toMatchObject({ kind: "busy" });
    checksFail = false;
    expect(await t.stop(100)).toBe(true); // the check runs now: nothing answers on the stale socket
    expect(t.masterState).toBe("none");
  });

  it("released(): no socket costs no ssh; a master an earlier run left is told -O exit first; a transport's own master is never released", async () => {
    const next = make();
    expect(await next.released(1_000)).toBe(true);
    expect(runs()).toEqual([]); // a clean start: one stat, no spawn

    const earlier = make(); // the earlier botlingd run, same data folder and alias, whose stop was not confirmed
    await earlier.startMaster();
    expect(await earlier.released(1_000)).toBe(false); // its own master: never told to exit from here
    expect(await earlier.check()).toBe(true);

    expect(await next.released(1_000)).toBe(true);
    expect(runs().some((argv) => argv.includes("-O") && argv[argv.indexOf("-O") + 1] === "exit")).toBe(true);
    expect(await next.check()).toBe(false);
    await until(() => earlier.masterState === "none"); // the earlier transport saw its master exit (its own retire ends first)
    await next.startMaster();
    expect(next.masterState).toBe("live");
    expect(await next.released(1_000)).toBe(false);
  });

  it("a master that dies by itself frees the transport once its group is gone, and says so", async () => {
    const real = processTreeAdapter();
    const pids: number[] = [];
    const adapter: ProcessTreeAdapter = {
      platform: real.platform,
      verified: real.verified,
      spawn(command, args, options) {
        const proc = real.spawn(command, args, options);
        if (args.includes("-N")) pids.push(proc.pid);
        return proc;
      },
    };
    const gone: number[] = [];
    const t = make("buildbox", { adapter, onMasterGone: () => gone.push(1) });
    await t.startMaster();
    process.kill(pids[0]!, "SIGTERM"); // a dropped network ends the master the same way, unasked
    await until(() => gone.length === 1);
    expect(t.masterState).toBe("none");
    await t.startMaster();
    expect(t.masterState).toBe("live");
    expect(pids).toHaveLength(2);
  });
});
