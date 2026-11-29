// `Botling --build-report`: runs the shipped or validated pushed build-report.cjs in this process.
import { writeSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { appCommandScript } from "../core/plugins/app-command";
import { PushedCopies } from "../core/plugins/overrides";
import { readSettings } from "../core/settings";
import { Layout } from "../core/store/workspace";

export function runBuildReportCommand(args: string[], builtIns: string, env: NodeJS.ProcessEnv, io: { stdout(text: string): void; stderr(text: string): void } = { stdout: (s: string) => writeSync(1, s), stderr: (s: string) => writeSync(2, s) }): number {
  const dataDir = env.BOTLING_SERVER_DATA_DIR || (env.BOTLING_APP_DATA_DIR && join(env.BOTLING_APP_DATA_DIR, "server"));
  const overrides = dataDir ? new PushedCopies(join(dataDir, "builtin-overrides"), undefined,
    () => readSettings(Layout.settings(dataDir)).developerMode === true) : null;
  const script = appCommandScript(builtIns, "--build-report", overrides);
  if (!script) {
    io.stderr("report: --build-report command is not installed.\n");
    return 1;
  }
  const builder = createRequire(__filename)(script) as { runCli(args: string[], io: { stdout(s: string): void; stderr(s: string): void }): number };
  return builder.runCli(args, io);
}
