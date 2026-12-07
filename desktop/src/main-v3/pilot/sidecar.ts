import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { CORE_STARTUP_FAILED } from "../../contract/pilot";
import { executableEnvironment } from "../../core/process/executable";
import { groupAlive, signalGroup } from "../../core/process/kill-tree";
import { pilotCoreOverride } from "./overrides";

export function pilotRuntime(out: string, resources?: string) {
  if (resources === undefined) return { root: resolve(out, "..", "..", "core-v5") };
  const root = join(resources, "core-runtime");
  return { root, node: join(root, "bin", "node") };
}

export function sidecarSpec(
  env: NodeJS.ProcessEnv, coreRoot: string, dirs: { state: string; workspace: string; profile?: string; adapter?: true }, bundledNode?: string,
) {
  const program = bundledNode ?? (env.BOTLING_CORE_V5_NODE || "node");
  const entry = dirs.profile && pilotCoreOverride(dirs.profile);
  const script = entry || resolve(bundledNode ? coreRoot : (env.BOTLING_CORE_V5_ROOT || coreRoot), "src", "daemon.ts");
  const childEnv = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] =>
    entry[1] !== undefined && !/^(BOTLING_|ELECTRON_|NODE_OPTIONS$|NODE_PATH$)/i.test(entry[0])));
  const watchProjects = env.BOTLING_WATCH_PROJECTS_JSON;
  const managedWatch = dirs.adapter && env.BOTLING_ENABLE_WATCH === "1" && watchProjects;
  return {
    program, args: [script, "--desktop"],
    cwd: dirs.workspace,
    env: {
      ...executableEnvironment(childEnv), BOTLING_STATE_DIR: dirs.state, BOTLING_WORKSPACE: dirs.workspace, BOTLING_ENABLE_SURFACES: "1",
      ...(env.BOTLING_HTML_CHROMIUM && { BOTLING_HTML_CHROMIUM: env.BOTLING_HTML_CHROMIUM }),
      ...(managedWatch && {
        BOTLING_ENABLE_WATCH: "1", BOTLING_WATCH_PROJECTS_JSON: watchProjects, BOTLING_WATCH_REQUIRE_PROJECT_CWD: "1",
      }),
      ...(dirs.adapter && env.BOTLING_PAUSE_ROUTINES_ON_START === "1" && { BOTLING_PAUSE_ROUTINES_ON_START: "1" }),
      ...(env.BOTLING_CORE_V5_ENGINE && { BOTLING_COORDINATOR_ENGINE: env.BOTLING_CORE_V5_ENGINE }),
    },
  };
}

const STARTUP_REASONS = new Set([
  "Cannot pause routines at startup while routine delivery is unresolved",
  "Invalid BOTLING_WATCH_PROJECTS_JSON configuration",
  "Unknown desktop coordinator engine",
  "State directory must be private and owned by the daemon user",
  "State socket must be private and owned by the daemon user",
  "State socket path is occupied by a non-socket file",
  "State socket is already in use",
  "MCP listener unavailable",
]);

const WATCH_SKIP_REASONS = new Set([
  "expected an absolute workspace path", "workspace is unavailable or not a directory", "workspace path is not canonical",
]);

// Core stderr may contain arbitrary exception text. Keep only the diagnostics safe to display.
function collectStartupMessages(stderr: NodeJS.ReadableStream, audit: (message: string) => void) {
  const prefix = "Botling core command failed: ";
  const failures: string[] = [];
  let tail = "";
  const take = (line: string) => {
    const watchWarning = /^Core v5 watch skipped for [A-Za-z0-9_-]{1,64}: (.+)$/.exec(line);
    if (watchWarning && WATCH_SKIP_REASONS.has(watchWarning[1])) {
      audit(line);
    } else if (line.startsWith(prefix)) {
      const reason = line.slice(prefix.length + 1, -1);
      if (line === prefix + JSON.stringify(reason) && STARTUP_REASONS.has(reason)) {
        failures.push(reason);
        if (failures.length > 4) failures.shift();
      }
    }
  };
  stderr.setEncoding("utf8");
  stderr.on("data", (chunk: string) => {
    const lines = (tail + chunk).split("\n");
    tail = lines.pop()?.slice(0, 512) ?? "";
    for (const line of lines) take(line.trimEnd());
  });
  stderr.once("end", () => take(tail.trimEnd()));
  return failures;
}

export function startSidecar(spec: ReturnType<typeof sidecarSpec>, diagnostics: boolean | ((message: string) => void) = false) {
  const audit = typeof diagnostics === "function" ? diagnostics : undefined;
  const options = { cwd: spec.cwd, env: spec.env, detached: true };
  const child = audit ? spawn(spec.program, spec.args, { ...options, stdio: ["pipe", "pipe", "pipe"] })
    : spawn(spec.program, spec.args, { ...options, stdio: ["pipe", "pipe", diagnostics ? "inherit" : "ignore"] });
  const failures = audit && child.stderr ? collectStartupMessages(child.stderr, audit) : [];
  let startupFailure: string | undefined;
  const pid = child.pid;
  let exited = !pid;
  let groupExited = false;
  let started = false;
  child.once("exit", () => { exited = true; });
  child.stdin.on("error", () => child.stdin.destroy());
  const listening = new Promise<boolean>((done) => {
    const output = createInterface({ input: child.stdout });
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      if (!ready && audit) {
        const reason = failures.at(-1);
        startupFailure = CORE_STARTUP_FAILED + (reason ?? "stopped before it was ready.");
        audit(startupFailure);
      }
      done(ready);
      output.close();
      child.stdout.resume();
    };
    child.once("error", () => finish(false));
    // 'close' follows stderr drain, whereas 'exit' can arrive before the final error line.
    child.once(audit ? "close" : "exit", () => finish(false));
    if (!audit) output.once("close", () => finish(false));
    output.on("line", (line) => {
      if (line !== "Botling core listening on Unix socket") return;
      started = true;
      finish(true);
    });
  });
  // The smoke and restart commands have a wait budget. A live child can still
  // announce its socket later, which the managed connection and stop() both need.
  const ready = new Promise<boolean>((done) => {
    const timer = setTimeout(() => done(false), 15_000);
    void listening.then((value) => { clearTimeout(timer); done(value); });
  });
  return { ready, listening, stop, ...(audit && { failure: () => startupFailure }) };

  async function stop() {
    if (!pid || groupExited) return;
    child.stdin.end();
    // Let the daemon drain separately managed engine groups before forcing its own process group.
    const forceAt = performance.now() + 45_000;
    const deadline = forceAt + 5_000;
    let forced = false;
    while (!groupExited && (!exited || groupAlive(pid))) {
      const now = performance.now();
      if (now >= deadline) throw new Error("Pilot core process group exit was not confirmed.");
      if (!forced && now >= forceAt) {
        forced = true;
        signalGroup(pid, "SIGKILL");
      }
      await new Promise<void>((next) => setTimeout(next, 20));
    }
    if (groupExited) return;
    // Record the confirmed exit before reporting unclean shutdown so a retry can proceed.
    groupExited = true;
    if (started && child.exitCode !== 0) throw new Error("Pilot core shutdown did not confirm worker cleanup.");
  }
}
