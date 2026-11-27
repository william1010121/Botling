// Shared pieces of the M1 latency acceptance run (test/acceptance/latency.test.ts): botlingd as a child process (plain
// Node, or Electron's Node with ELECTRON_RUN_AS_NODE=1), the JSON report, percentile and load summaries. No window.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { botlingdEnv, botlingdScript } from "../botlingd-harness";
import { until } from "../helpers";

export { MAIN, ScriptClient, testRoot } from "../botlingd-harness";

/** Where the JSON reports go (V3_ACCEPT_REPORT_DIR, else the OS temp folder). */
export function reportDir(): string {
  const dir = process.env.V3_ACCEPT_REPORT_DIR || join(tmpdir(), "botling-v3-accept");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeReport(name: string, data: unknown): string {
  const file = join(reportDir(), `${name}.json`);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  return file;
}

export type Runtime = "node" | "electron";
export function runtimeOf(): Runtime { return process.env.V3_ACCEPT_RUNTIME === "electron" ? "electron" : "node"; }

/** The binary that runs botlingd: this Node, or Electron's binary as Node (no window: ELECTRON_RUN_AS_NODE=1). */
export function runtimeCommand(runtime: Runtime): { bin: string; env: Record<string, string> } {
  if (runtime === "node") return { bin: process.execPath, env: {} };
  const bin = createRequire(import.meta.url)("electron") as unknown as string;
  return { bin, env: { ELECTRON_RUN_AS_NODE: "1" } };
}

/** botlingd started with `start`, like the harness's BotlingdProcess, with a choice of runtime. */
export class Daemon {
  readonly child: ChildProcessWithoutNullStreams;
  stdout = "";
  stderr = "";
  readonly startedAt = Date.now();
  readyAt = 0;
  private readonly closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(readonly dataDir: string, extra: Record<string, string> = {}, readonly runtime: Runtime = runtimeOf()) {
    const { bin, env } = runtimeCommand(runtime);
    this.child = spawn(bin, ["--no-warnings", botlingdScript, "start"], { env: { ...botlingdEnv(dataDir, extra), ...env }, stdio: "pipe" });
    this.closed = new Promise((resolve) => this.child.once("close", (code, signal) => resolve({ code, signal })));
    createInterface({ input: this.child.stdout }).on("line", (line) => { this.stdout += `${line}\n`; if (line.startsWith("ready ") && !this.readyAt) this.readyAt = Date.now(); });
    this.child.stderr.on("data", (chunk) => { this.stderr = (this.stderr + chunk).slice(-65_536); });
  }

  get pid(): number { return this.child.pid!; }
  get socket(): string { return join(this.dataDir, "botlingd.sock"); }
  get token(): string { return readFileSync(join(this.dataDir, "botlingd.token"), "utf8").trim(); }
  get log(): string { try { return readFileSync(join(this.dataDir, "botlingd.log"), "utf8"); } catch { return ""; } }
  get alive(): boolean { return this.child.exitCode === null && this.child.signalCode === null; }

  async ready(timeout = 90_000): Promise<number> {
    await until(() => {
      if (!this.alive) throw new Error(`botlingd exited ${this.child.exitCode ?? this.child.signalCode}\n${this.stderr}\n${this.log.slice(-4_000)}`);
      return this.readyAt > 0;
    }, { timeout, every: 10, what: "botlingd ready" });
    return this.readyAt - this.startedAt;
  }

  kill(): void { if (this.alive) this.child.kill("SIGKILL"); }

  async stop(signal: NodeJS.Signals = "SIGTERM"): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (this.alive) this.child.kill(signal);
    return this.closed;
  }

  exited(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> { return this.closed; }
}

export function summarizeLoad(samples: number[]): { min: number; max: number; mean: number; n: number } {
  if (!samples.length) return { min: 0, max: 0, mean: 0, n: 0 };
  const round = (x: number) => Math.round(x * 100) / 100;
  return { min: round(Math.min(...samples)), max: round(Math.max(...samples)), mean: round(samples.reduce((a, b) => a + b, 0) / samples.length), n: samples.length };
}

export function percentiles(values: number[], ps = [50, 95, 99]): Record<string, number> {
  const sorted = [...values].sort((a, b) => a - b);
  const out: Record<string, number> = { n: sorted.length };
  if (!sorted.length) return out;
  for (const p of ps) out[`p${p}`] = round3(sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]);
  out.max = round3(sorted[sorted.length - 1]);
  out.mean = round3(sorted.reduce((a, b) => a + b, 0) / sorted.length);
  return out;
}
const round3 = (x: number) => Math.round(x * 1000) / 1000;

export function removeTree(path: string): void { rmSync(path, { recursive: true, force: true }); }

/** "w0001 w0002 …": a scripted reply whose prefix shows how far it got. */
export function scriptedWords(n: number, tag = "w"): string {
  return Array.from({ length: n }, (_, i) => `${tag}${String(i + 1).padStart(4, "0")}`).join(" ");
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
