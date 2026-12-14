// A stand-in for OpenSSH's client, for test/unit/satellite-ssh.test.ts. It keeps ssh's shape where the transport
// depends on it: a master (-N, ControlMaster=yes) listens on the -S control socket; `-O check|forward|cancel|exit`
// talk to that master and fail with exit 255 when it is not there; an exec runs its one command string with /bin/sh
// (standing in for the remote login shell) only while the master answers; `-G` prints "key value" lines.
// Every run appends its argv as one JSON line to $FAKE_SSH_LOG.
//
// Like OpenSSH, ClearAllForwardings=yes also clears a `-L` on the same command line (so such a `-O forward` forwards
// nothing), and a master, an exec or a `-O forward` that reads the user's config without it would carry the config's
// forwardings along: the fake then writes `<control>.config-forwards` (the user's config here always has a RemoteForward).
//
// Knobs (environment): FAKE_SSH_MASTER=hostkey (the master fails like a changed host key), FAKE_SSH_WIDE=1 (a forwarded
// socket is left 0666), FAKE_SSH_CHILD_PIDFILE=<file> (the master starts a child in its group that ignores SIGTERM and
// writes its pid there), FAKE_SSH_FORK=1 (ForkAfterAuthentication: the master goes on in a new session, outside its
// process group, once its control socket is up, and the first process exits 0; FAKE_SSH_FORK_PIDFILE gets its pid).
// For the supervisor (R05, test/unit/satellite-supervisor.test.ts): FAKE_SSH_MASTER_STDERR=<text> (the master fails
// with that message, as ssh would), FAKE_SSH_ENV_LOG=<file> (a master appends its SSH_AUTH_SOCK, or "-" when it has
// none), FAKE_SSH_NO_IDENTITY_AGENT=1 (`-G` prints no IdentityAgent line).
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (process.env.FAKE_SSH_LOG) appendFileSync(process.env.FAKE_SSH_LOG, `${JSON.stringify(args)}\n`);
if (process.env.FAKE_SSH_ENV_LOG && args.includes("-N")) appendFileSync(process.env.FAKE_SSH_ENV_LOG, `${process.env.SSH_AUTH_SOCK ?? "-"}\n`);

const opt = (name) => {
  for (let i = 0; i < args.length - 1; i++) if (args[i] === "-o" && args[i + 1].startsWith(`${name}=`)) return args[i + 1].slice(name.length + 1);
  return undefined;
};
const dash = args.indexOf("--");
const alias = dash >= 0 ? args[dash + 1] : undefined;
const rest = dash >= 0 ? args.slice(dash + 2) : [];
const control = args[args.indexOf("-S") + 1];

const cleared = opt("ClearAllForwardings") === "yes";
const noConfig = args[args.indexOf("-F") + 1] === "/dev/null" && args.includes("-F");
const configForwards = () => { if (!cleared && !noConfig) writeFileSync(`${control}.config-forwards`, JSON.stringify(args)); };

const fail = (text) => { process.stderr.write(`${text}\n`); process.exit(255); };

function ask(message) {
  return new Promise((resolve) => {
    const socket = net.connect(control);
    let answer = "";
    socket.on("error", () => resolve(null));
    socket.on("data", (d) => { answer += d; });
    socket.on("end", () => resolve(answer));
    socket.on("connect", () => socket.end(JSON.stringify(message)));
  });
}

if (args[0] === "-G") {
  process.stdout.write(`user tester\nhostname ${alias}.example\nport 22\nidentityfile ~/.ssh/id_ed25519\nidentityfile ~/.ssh/id_rsa\n${process.env.FAKE_SSH_NO_IDENTITY_AGENT === "1" ? "" : "IdentityAgent /tmp/agent.sock\n"}batchmode ${opt("BatchMode")}\n`);
  process.exit(0);
} else if (args.includes("-N")) {
  if (process.env.FAKE_SSH_MASTER === "hostkey") fail("Host key verification failed.");
  if (process.env.FAKE_SSH_MASTER_STDERR) fail(process.env.FAKE_SSH_MASTER_STDERR);
  if (process.env.FAKE_SSH_FORK === "1" && !process.env.FAKE_SSH_FORKED) {
    const forked = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], { detached: true, stdio: "ignore", env: { ...process.env, FAKE_SSH_FORKED: "1" } });
    forked.unref();
    if (process.env.FAKE_SSH_FORK_PIDFILE) writeFileSync(process.env.FAKE_SSH_FORK_PIDFILE, String(forked.pid));
    const end = Date.now() + 10_000;
    // CS-08: fixed delay kept — polling for the socket file the forked process binds
    while (!existsSync(control) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
    process.exit(0);
  }
  configForwards();
  const mask = parseInt(opt("StreamLocalBindMask") ?? "0", 8);
  const forwards = new Map();
  if (process.env.FAKE_SSH_CHILD_PIDFILE) {
    const child = spawn(process.execPath, ["-e", `process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(process.env.FAKE_SSH_CHILD_PIDFILE)}, String(process.pid)); setInterval(() => {}, 1000);`], { stdio: "ignore" });
    child.unref();
  }
  const server = net.createServer((socket) => {
    let text = "";
    socket.on("data", (d) => { text += d; });
    socket.on("end", () => {
      const message = JSON.parse(text);
      if (message.op === "check" || message.op === "ping") socket.end("ok");
      else if (message.op === "forward") {
        const [local, remote] = message.spec.split(":");
        const old = process.umask(mask);
        const fwd = net.createServer((client) => {
          const upstream = net.connect(remote);
          client.pipe(upstream).pipe(client);
          upstream.on("error", () => client.destroy());
          client.on("error", () => upstream.destroy());
        });
        if (opt("StreamLocalBindUnlink") === "yes") rmSync(local, { force: true });
        fwd.listen(local, () => {
          process.umask(old);
          if (process.env.FAKE_SSH_WIDE === "1") chmodSync(local, 0o666);
          forwards.set(message.spec, fwd);
          socket.end("ok");
        });
        fwd.on("error", () => socket.end("no"));
      } else if (message.op === "cancel") {
        const fwd = forwards.get(message.spec);
        forwards.delete(message.spec);
        if (fwd) fwd.close();
        socket.end(fwd ? "ok" : "no");
      } else if (message.op === "exit") {
        socket.end("ok", () => {
          for (const fwd of forwards.values()) fwd.close();
          server.close();
          rmSync(control, { force: true });
          process.exit(0);
        });
      } else socket.end("no");
    });
  });
  // Like ssh: bind under a temporary name beside the ControlPath, then rename it into place.
  const temp = `${control}.0123456789abcdef`;
  rmSync(temp, { force: true });
  server.listen(temp, () => renameSync(temp, control));
  process.on("SIGTERM", () => { rmSync(control, { force: true }); process.exit(143); });
} else if (args.includes("-O")) {
  const op = args[args.indexOf("-O") + 1];
  const spec = args.includes("-L") && !cleared ? args[args.indexOf("-L") + 1] : undefined;
  if (op === "forward") configForwards();
  // A forward request with nothing to forward (its -L was cleared) is a no-op that still succeeds, as in ssh.
  const answer = op === "forward" && !spec ? (await ask({ op: "ping" })) : await ask({ op, spec });
  if (answer === null) fail(`Control socket connect(${control}): No such file or directory`);
  if (op === "check") process.stderr.write(`Master running (pid=1)\n`);
  process.exit(answer === "ok" ? 0 : 1);
} else {
  // An exec. With the master gone, a real client would fall back to its own connection; ProxyCommand=false ends that.
  const answer = await ask({ op: "ping" });
  configForwards();
  if (answer === null) {
    if (opt("ProxyCommand") === "false") fail("kex_exchange_identification: Connection closed by remote host");
    writeFileSync(`${control}.direct-connection`, "opened");
    fail("ssh: connect to host: opened a direct connection");
  }
  if (rest.length !== 1) fail(`fake ssh: expected one command string, got ${rest.length}`);
  const child = spawn("/bin/sh", ["-c", rest[0]], { stdio: "inherit", cwd: process.env.FAKE_SSH_HOME ?? process.cwd() });
  child.on("close", (code) => process.exit(code ?? 1));
}
