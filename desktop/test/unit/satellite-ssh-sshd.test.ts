// The SSH transport against the real OpenSSH client and a private sshd on 127.0.0.1 (L-032: the fake ssh only shows
// what our code asks for; this shows what ssh does with it). Linux test host only; it skips itself where /usr/sbin/sshd
// or ssh-keygen is missing or sshd will not start for an unprivileged user. Nothing outside its temp folder is touched:
// its own host key, user key, known_hosts and `-F` config, no ~/.ssh file and no agent.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SshTransport, sh, socketPaths } from "../../src/server/satellites/ssh";
import { processTreeAdapter, type ProcessTreeAdapter } from "../../src/core/process/tree";

const SSHD = "/usr/sbin/sshd";
const SSH = "/usr/bin/ssh";
const KEYGEN = "/usr/bin/ssh-keygen";
const usable = process.platform === "linux" && [SSHD, SSH, KEYGEN].every((p) => existsSync(p));

let dir: string;
let sshd: ChildProcess | undefined;
let sshdLog = "";
let skipWhy = "";
const env: NodeJS.ProcessEnv = { ...process.env };
delete env.SSH_AUTH_SOCK;

const freePort = () => new Promise<number>((resolve) => {
  const server = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as net.AddressInfo;
    server.close(() => resolve(port));
  });
});

beforeAll(async () => {
  if (!usable) return;
  dir = mkdtempSync("/tmp/r03-sshd-");
  const key = (name: string) => execFileSync(KEYGEN, ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, name)]);
  key("hostkey");
  key("otherkey");
  key("userkey");
  writeFileSync(join(dir, "authorized_keys"), readFileSync(join(dir, "userkey.pub")));
  const port = await freePort();
  const unusedPort = await freePort();
  const remoteForwardPort = await freePort();
  writeFileSync(join(dir, "sshd_config"), [
    `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${dir}/hostkey`, `AuthorizedKeysFile ${dir}/authorized_keys`,
    `PidFile ${dir}/sshd.pid`, "StrictModes no", "PasswordAuthentication no", "KbdInteractiveAuthentication no",
    "PubkeyAuthentication yes", "AllowStreamLocalForwarding yes", "AllowTcpForwarding yes", "LogLevel VERBOSE", "",
  ].join("\n"));
  const hostPub = readFileSync(join(dir, "hostkey.pub"), "utf8").trim().split(" ").slice(0, 2).join(" ");
  const otherPub = readFileSync(join(dir, "otherkey.pub"), "utf8").trim().split(" ").slice(0, 2).join(" ");
  writeFileSync(join(dir, "known_hosts"), `[127.0.0.1]:${port} ${hostPub}\n`);
  writeFileSync(join(dir, "known_hosts_wrong"), `[127.0.0.1]:${port} ${otherPub}\n`);
  const host = (alias: string, known: string) => [
    `Host ${alias}`, "  HostName 127.0.0.1", `  Port ${port}`, `  User ${userInfo().username}`,
    `  IdentityFile ${dir}/userkey`, "  IdentitiesOnly yes", `  UserKnownHostsFile ${dir}/${known}`,
    "  GlobalKnownHostsFile /dev/null", "  IdentityAgent none",
    // Our master must not set up forwardings from the user's config (ClearAllForwardings=yes).
    `  LocalForward 127.0.0.1:${unusedPort} 127.0.0.1:${port}`,
    `  RemoteForward 127.0.0.1:${remoteForwardPort} 127.0.0.1:${port}`,
  ].join("\n");
  writeFileSync(join(dir, "ssh_config"), `${host("satellite-e2e", "known_hosts")}\n${host("satellite-wrongkey", "known_hosts_wrong")}\n`);
  writeFileSync(join(dir, "ports.json"), JSON.stringify({ unusedPort, remoteForwardPort }));

  sshd = spawn(SSHD, ["-D", "-e", "-f", join(dir, "sshd_config")], { stdio: ["ignore", "ignore", "pipe"] });
  const up = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 10_000);
    sshd!.stderr!.on("data", (d: Buffer) => {
      sshdLog += d.toString();
      if (sshdLog.includes("Server listening on 127.0.0.1")) { clearTimeout(timer); resolve(true); }
    });
    sshd!.on("exit", () => { clearTimeout(timer); resolve(false); });
  });
  if (!up) skipWhy = `sshd did not start: ${sshdLog.slice(0, 300)}`;
}, 30_000);

afterAll(() => {
  sshd?.kill("SIGTERM");
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe.runIf(usable)("real OpenSSH against a private sshd", () => {
  it("master, check, exec, secret read, 0600 forward, cancel, no config forwardings, a killed master: one TCP connection", async (ctx) => {
    if (skipWhy) { console.warn(`satellite-ssh-sshd skipped: ${skipWhy}`); ctx.skip(); }
    const dataDir = join(dir, "data");
    mkdirSync(dataDir);
    const real = processTreeAdapter();
    const masterPids: number[] = [];
    const adapter: ProcessTreeAdapter = {
      platform: real.platform,
      verified: real.verified,
      spawn(command, args, options) {
        const proc = real.spawn(command, args, options);
        if (args.includes("-N")) masterPids.push(proc.pid);
        return proc;
      },
    };
    const t = new SshTransport({ alias: "satellite-e2e", dataDir, ssh: SSH, configFile: join(dir, "ssh_config"), adapter });
    const closed = (port: number) => new Promise<boolean>((resolve) => {
      net.connect(port, "127.0.0.1").on("connect", function (this: net.Socket) { this.destroy(); resolve(false); }).on("error", () => resolve(true));
    });
    try {
      const config = await t.resolve();
      expect(config.get("hostname")).toEqual(["127.0.0.1"]);
      expect(config.get("batchmode")).toEqual(["yes"]);
      expect(config.get("stricthostkeychecking")).toEqual(["true"]);
      expect(config.get("controlpath")).toEqual([socketPaths(dataDir, "satellite-e2e").control]);

      await t.startMaster(env);
      expect(await t.check()).toBe(true);
      const { unusedPort, remoteForwardPort } = JSON.parse(readFileSync(join(dir, "ports.json"), "utf8")) as Record<string, number>;

      const evil = "it's $(touch PWNED) `id`; \n done";
      const echoed = await t.exec(sh`cd ${dir} && printf %s ${evil}`);
      expect(echoed.stdout.toString()).toBe(evil);
      expect(existsSync(join(dir, "PWNED"))).toBe(false);
      expect((await t.exec(sh`cat`, { stdin: "on stdin" })).stdout.toString()).toBe("on stdin");

      const token = "pt_0123456789abcdef0123456789abcdef";
      writeFileSync(join(dir, "peer.token"), `${token}\n`, { mode: 0o600 });
      expect(await t.readSecret(join(dir, "peer.token"))).toBe(token);

      mkdirSync(join(dir, "r"));
      const remoteSock = join(dir, "r", "botlingd.sock");
      const remote = net.createServer((s) => s.end("through ssh")).listen(remoteSock);
      try {
        const local = await t.forward(remoteSock);
        expect(lstatSync(local).mode & 0o777).toBe(0o600);
        expect(lstatSync(join(dataDir, "ssh")).mode & 0o777).toBe(0o700);
        const reply = await new Promise<string>((resolve, reject) => {
          let text = "";
          net.connect(local).on("data", (d) => { text += d; }).on("end", () => resolve(text)).on("error", reject);
        });
        expect(reply).toBe("through ssh");
        await t.cancelForward(remoteSock);
      } finally {
        remote.close();
      }
      // Neither the master nor an exec nor a forward request set up the config's LocalForward or RemoteForward.
      expect(await closed(unusedPort!)).toBe(true);
      expect(await closed(remoteForwardPort!)).toBe(true);
      expect(sshdLog).not.toMatch(/tcpip-forward|server_input_global_request: rtype tcpip/);

      // The master is killed. Before this process hears of it (the event loop is held until the master is a zombie), an
      // exec still goes out through the real client: it must fail without a TCP connection of its own.
      const pid = masterPids[0]!;
      process.kill(pid, "SIGKILL");
      const until = Date.now() + 5_000;
      while (!/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8")) && Date.now() < until) { /* wait for the kernel */ }
      const afterKill = await t.exec(sh`true`);
      expect(afterKill.code).not.toBe(0);
    } finally {
      expect(await t.stop()).toBe(true);
    }
    expect(t.masterState).toBe("none");
    // One login and one TCP connection in all: the master's. (Read after the stop, so a late log line would be in.)
    expect(sshdLog.match(/Accepted publickey/g) ?? []).toHaveLength(1);
    expect(sshdLog.match(/Connection from /g) ?? []).toHaveLength(1);
    const version = execFileSync(SSH, ["-V"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) || "";
    console.log(`satellite-ssh-sshd: real ${version.trim() || execFileSync("sh", ["-c", `${SSH} -V 2>&1`], { encoding: "utf8" }).trim()}; logins ${(sshdLog.match(/Accepted publickey/g) ?? []).length}, TCP connections ${(sshdLog.match(/Connection from /g) ?? []).length}`);
  }, 60_000);

  it("a host key that does not match known_hosts is refused (StrictHostKeyChecking=yes)", async (ctx) => {
    if (skipWhy) ctx.skip();
    const dataDir = join(dir, "data2");
    mkdirSync(dataDir);
    const t = new SshTransport({ alias: "satellite-wrongkey", dataDir, ssh: SSH, configFile: join(dir, "ssh_config") });
    await expect(t.startMaster(env)).rejects.toMatchObject({ kind: "exit", message: expect.stringMatching(/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/) });
    expect(t.masterState).toBe("none");
  }, 60_000);
});
