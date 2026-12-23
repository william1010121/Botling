// From desktop/ on the Linux test host: npm run build && node scripts/measure-startup.mjs --runs 10
// Compare C24c flag off/on with --flag BOTLING_<NAME>=1. Every invocation starts with the same synthetic history.
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const entry = join(desktop, "out/server/main.cjs");
const fixture = join(desktop, "test/fixtures");
const limitMs = 30_000;
const stages = ["open the store", "identity", "core", "runtime and recovery", "content recovery", "sessions", "listen", "plugin rows and exports"];
const moduleMarker = "b10:module ";

function fixtureEnv(root, dataDir, socket) {
  return {
    HOME: root,
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "share"),
    XDG_STATE_HOME: join(root, "state"),
    TMPDIR: root,
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    BOTLING_SERVER_DATA_DIR: dataDir,
    BOTLING_SERVER_SOCKET: socket,
    BOTLING_AGENT: "fake",
    BOTLING_FAKE_CLI: join(fixture, "fake-claude.mjs"),
    BOTLING_FAKE_CODEX: join(fixture, "fake-codex.mjs"),
  };
}

/** Keep the original entry filename so the CLI uses its own built-in plugins, host, and common skills. */
function loadProbe(probeFile) {
  const entryUrl = pathToFileURL(entry).href;
  registerHooks({
    load(url, context, nextLoad) {
      if (url !== entryUrl) return nextLoad(url, context);
      return { format: "commonjs", source: readFileSync(probeFile), shortCircuit: true };
    },
  });
}

function probeSource(traceModules) {
  const source = readFileSync(entry, "utf8");
  // Surface PhaseClock's existing events for every C15 stage, including faster ones. Only changes this test bundle.
  const threshold = /^(\s*START_PHASE_LOG_MS = )\d+;$/gm;
  if ([...source.matchAll(threshold)].length !== 1) throw new Error("B10 could not locate the built startup phase log threshold");
  const timed = source.replace(threshold, (_line, prefix) => `${prefix}0;`);
  if (!traceModules) return timed;
  // CJS load hooks cannot see modules initialized inside the esbuild bundle. Trace its actual initializer calls.
  const initializer = /(__esm|__commonJS)\(\{\n  ("[^"\n]+")\([^\n]*\) \{/g;
  return timed.replace(initializer, (header, _wrapper, name) =>
    `${header}\n    process.stdout.write(${JSON.stringify(moduleMarker)} + ${name} + "\\n");`);
}

async function startOnce(env, probeFile) {
  const began = performance.now();
  const child = spawn(process.execPath, ["--import", fileURLToPath(import.meta.url), entry, "start"], {
    cwd: env.HOME,
    env: { ...env, B10_PROBE_FILE: probeFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
  const exited = new Promise((done) => child.once("close", (code, signal) => done({ code, signal })));
  const lines = createInterface({ input: child.stdout });
  const loaded = new Set();
  let alarm;
  try {
    const totalMs = await new Promise((done, fail) => {
      alarm = setTimeout(() => fail(new Error("botlingd did not emit ready within 30 s")), limitMs);
      child.once("error", fail);
      exited.then(({ code, signal }) => fail(new Error(`botlingd exited before ready (${code ?? signal})`)));
      lines.on("line", (line) => {
        if (line === `ready ${env.BOTLING_SERVER_SOCKET}`) {
          lines.removeAllListeners("line");
          done(performance.now() - began);
        }
        if (line.startsWith(moduleMarker)) loaded.add(line.slice(moduleMarker.length));
      });
    });
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), limitMs);
    try {
      const { code, signal } = await exited;
      if (code !== 0) throw new Error(`botlingd did not stop cleanly (${code ?? signal})`);
    } finally {
      clearTimeout(kill);
    }
    return { totalMs, loaded: [...loaded].sort() };
  } catch (error) {
    child.kill("SIGKILL");
    await exited;
    throw new Error(`${error.message}${stderr ? `\n${stderr}` : ""}`, { cause: error });
  } finally {
    clearTimeout(alarm);
    lines.close();
  }
}

/** Measure full CLI starts after one untimed boot of the synthetic fixture. Fixture setup and shutdown are excluded. */
export async function measureStartup({ runs = 10, flags = {}, traceModules = false } = {}) {
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 50) throw new Error("--runs expects 1–50");
  for (const [key, value] of Object.entries(flags)) {
    if (!/^BOTLING_[A-Z0-9_]+$/.test(key) || !/^[01]$/.test(value)) throw new Error("--flag expects BOTLING_<NAME>=0 or =1");
  }
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "b10-"));
  // Sessions enforce the macOS socket limit even on Linux. Keep the socket separate on long TMPDIR paths.
  let socketDir = root;
  try {
    if (Buffer.byteLength(join(root, "s")) > 103) socketDir = mkdtempSync(join(realpathSync.native("/tmp"), "b10-"));
    const dataDir = join(root, "d");
    const env = fixtureEnv(root, dataDir, join(socketDir, "s"));
    const seed = join(root, "seed.cjs");
    const probe = join(root, "probe.cjs");
    const { build } = await import("esbuild");
    await build({
      entryPoints: [join(fixture, "startup-budget.ts")], outfile: seed, bundle: true,
      platform: "node", format: "cjs", target: "node24",
    });
    const { stdout } = await promisify(execFile)(process.execPath, [seed, dataDir], { env, cwd: root, timeout: 120_000 });
    const size = JSON.parse(stdout);
    writeFileSync(probe, probeSource(false), { flag: "wx" });
    await startOnce(env, probe);

    const logFile = join(dataDir, "botlingd.log");
    const samples = [];
    // The fixture owns its data directory, socket and fake engine even when a caller passes --flag.
    const runEnv = { ...flags, ...env };
    for (let index = 0; index < runs; index++) {
      rmSync(logFile);
      const { totalMs } = await startOnce(runEnv, probe);
      const log = readFileSync(logFile, "utf8");
      const botCount = log.match(/ started: .*?, (\d+) bots, pid /)?.[1];
      if (Number(botCount) !== size.bots) throw new Error(`B10 expected ${size.bots} loaded bots, got ${botCount ?? "no count"}`);
      const times = new Map([...log.matchAll(/ start: (.+) took (\d+) ms$/gm)].map(([, stage, ms]) => [stage, Number(ms)]));
      for (const stage of stages) if (!times.has(stage)) throw new Error(`B10 is missing startup stage: ${stage}`);
      samples.push({ totalMs, stages: Object.fromEntries(times) });
    }
    let loaded = [];
    if (traceModules) {
      const traced = join(root, "trace.cjs");
      writeFileSync(traced, probeSource(true), { flag: "wx" });
      ({ loaded } = await startOnce(runEnv, traced));
    }
    return { fixture: size, samples, loaded };
  } finally {
    if (socketDir !== root) rmSync(socketDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return { medianMs: Math.round(median), maxMs: Math.round(sorted.at(-1)) };
}

async function main(args) {
  const options = { flags: Object.create(null) };
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--runs") options.runs = Number(args[++index]);
    else if (args[index] === "--trace-modules") options.traceModules = true;
    else if (args[index] === "--flag") {
      const flag = args[++index] ?? "";
      const equals = flag.indexOf("=");
      if (equals < 0) throw new Error("--flag expects BOTLING_<NAME>=0 or =1");
      options.flags[flag.slice(0, equals)] = flag.slice(equals + 1);
    } else throw new Error("usage: node scripts/measure-startup.mjs [--runs N] [--trace-modules] [--flag BOTLING_<NAME>=0|1]");
  }
  const result = await measureStartup(options);
  const report = { total: summarize(result.samples.map(({ totalMs }) => totalMs)) };
  const names = new Set(result.samples.flatMap(({ stages }) => Object.keys(stages)));
  for (const name of names) {
    const values = result.samples.map(({ stages }) => stages[name]).filter((ms) => ms !== undefined);
    report[name] = { ...summarize(values), samples: values.length };
  }
  console.log(JSON.stringify({ ...result, flags: options.flags, report }, null, 2));
}

if (process.env.B10_PROBE_FILE && process.argv[1] && entry === resolve(process.argv[1])) {
  loadProbe(process.env.B10_PROBE_FILE);
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
