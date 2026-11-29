// `Botling --build-report`: runs the shipped (or plugin-overrides) build-report.cjs in this process.
import { writeSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { appCommandScript } from "../core/plugins/app-command";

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
