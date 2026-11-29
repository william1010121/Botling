// The shipped parser and its matching override retain their single-process CLI contract.
// Once the shipped entry retires, only the fixed operation on this app's local server is available.
import { writeSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { appCommandScript } from "../core/plugins/app-command";
import { coldReport, ReportRecoveryRequired } from "./cold-report";
import { electronUtilityOf, loadElectron } from "../server/packaged-electron";
import { createUtilityHostLauncher } from "../server/utility-process";
import { AdminClient } from "../server/admin-client";
import { readToken } from "../server/session/paths";
import { serverPaths } from "./server-client";

const reply = z.strictObject({ code: z.union([z.literal(0), z.literal(1)]), stdout: z.string(), stderr: z.string() });

export function runBuildReportCommand(args: string[], builtIns: string, env: NodeJS.ProcessEnv, io: { stdout(text: string): void; stderr(text: string): void } = { stdout: (s: string) => writeSync(1, s), stderr: (s: string) => writeSync(2, s) }): number {
  const appData = env.BOTLING_APP_DATA_DIR || env.BOTLING_DATA_DIR;
  const shipped = appCommandScript(builtIns, "--build-report", appData ? join(appData, "plugin-overrides") : null);
  if (!shipped) {
    io.stderr("report: --build-report command is not installed.\n");
    return 1;
  }
  const builder = createRequire(__filename)(shipped) as { runCli(args: string[], io: { stdout(s: string): void; stderr(s: string): void }): number };
  return builder.runCli(args, io);
}

export async function runReportCommand(args: string[], builtIns: string, env: NodeJS.ProcessEnv, io: { stdout(text: string): void; stderr(text: string): void } = { stdout: (s: string) => writeSync(1, s), stderr: (s: string) => writeSync(2, s) }, outDir = dirname(builtIns)): Promise<number> {
  const appData = env.BOTLING_APP_DATA_DIR || env.BOTLING_DATA_DIR;
  if (!appData) throw new Error("Report command needs its app data directory.");
  const shipped = appCommandScript(builtIns, "--render-report", join(appData, "plugin-overrides"));
  if (shipped) {
    const renderer = createRequire(__filename)(shipped) as { runCli(args: string[], io: { stdout(s: string): void; stderr(s: string): void }): number };
    return renderer.runCli(args, io);
  }

  let client: AdminClient | undefined;
  try {
    const paths = serverPaths({ ...env, BOTLING_APP_DATA_DIR: appData });
    const token = readToken(paths.token);
    if (token) {
      try { client = await AdminClient.connect(paths.socket, token); }
      catch (error) {
        if (!(error instanceof Error && /\((?:ENOENT|ECONNREFUSED)\)$/.test(error.message))) throw error;
      }
    }
    // runCli treats the first two non-flags as paths, in any flag order. Preserve malformed argv for its usage error.
    let positions = 0;
    const absolute = args.map(arg => {
      if (arg.startsWith("--")) return arg;
      positions++;
      return positions <= 2 && arg ? resolve(arg) : arg;
    });
    let raw: unknown;
    if (client) {
      raw = await client.request({ op: "report.render", args: absolute });
    } else {
      const electron = loadElectron();
      const script = join(outDir, "host", "host.mjs");
      if (electron?.app?.isPackaged) {
        await electron.app.whenReady?.();
        const context = electronUtilityOf(electron);
        if (!context) throw new Error("Missing utility host.");
        const utility = createUtilityHostLauncher(context);
        try { raw = await coldReport(paths.serverDir, builtIns, script, { command: "", launch: utility.launch }, absolute); }
        finally { await utility.shutdown(); }
      } else {
        raw = await coldReport(paths.serverDir, builtIns, script, { command: process.execPath, ...(electron ? { env: { ELECTRON_RUN_AS_NODE: "1" } } : {}) }, absolute);
      }
    }
    const result = reply.parse(raw);
    // The report renderer writes its diagnostics before the final JSON result.
    if (result.stderr) io.stderr(result.stderr);
    io.stdout(result.stdout);
    return result.code;
  } catch (error) {
    const message = error instanceof ReportRecoveryRequired ? "Start Botling normally and retry the report command." : "The approved Botling report renderer is unavailable.";
    io.stderr(`report: ${message}\n`);
    io.stdout(JSON.stringify({ ok: false, errors: [{ path: "", message }], warnings: [] }) + "\n");
    return 1;
  } finally {
    client?.close();
  }
}
