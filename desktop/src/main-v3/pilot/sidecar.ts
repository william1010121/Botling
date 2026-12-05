import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

export function sidecarSpec(
  env: NodeJS.ProcessEnv, coreRoot: string, dirs: { state: string; workspace: string },
) {
  const program = env.BOTLING_CORE_V5_NODE || "node";
  const script = resolve(env.BOTLING_CORE_V5_ROOT || coreRoot, "src", "daemon.ts");
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/^(BOTLING_|ELECTRON_|NODE_OPTIONS$|NODE_PATH$)/i.test(name)));
  return {
    program, args: [script, "--desktop"],
    cwd: dirs.workspace,
    env: {
      ...childEnv, BOTLING_STATE_DIR: dirs.state, BOTLING_WORKSPACE: dirs.workspace,
      ...(env.BOTLING_CORE_V5_ENGINE && { BOTLING_COORDINATOR_ENGINE: env.BOTLING_CORE_V5_ENGINE }),
    },
  };
}

export function startSidecar(spec: ReturnType<typeof sidecarSpec>) {
  const child = spawn(spec.program, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.on("error", () => child.stdin.destroy());
  const ready = new Promise<boolean>((done) => {
    child.once("error", () => done(false));
    child.once("close", () => done(false));
    const output = createInterface({ input: child.stdout });
    output.once("close", () => done(false));
    output.on("line", (line) => {
      if (line !== "Botling core listening on Unix socket") return;
      done(true);
      output.close();
      child.stdout.resume();
    });
  });
  return { child, ready };
}

export function stopSidecar(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); resolve(); };
    // Opening a native session can take 30 s, followed by interrupt and process-group exit.
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 45_000);
    child.once("exit", done);
    child.stdin?.end();
  });
}
