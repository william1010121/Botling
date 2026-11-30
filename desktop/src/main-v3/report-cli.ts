// `Botling --build-report`: runs the shipped or validated pushed build-report.cjs in this process.
import type { PlotlyRenderResult } from "../../builtin-plugins/botling.report/src/lib/plotly-figure";
import { writeSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { appCommandScript } from "../core/plugins/app-command";
import { PushedCopies } from "../core/plugins/overrides";
import { readSettings } from "../core/settings";
import { Layout } from "../core/store/workspace";

interface ReportCliIO {
  stdout(text: string): void;
  stderr(text: string): void;
}

type PlotlyRendererFactory = (pluginDir: string) => {
  render(figureJson: string): Promise<PlotlyRenderResult>;
  close(): void;
};

export async function runBuildReportCommand(
  args: string[],
  builtIns: string,
  env: NodeJS.ProcessEnv,
  io: ReportCliIO = { stdout: (s) => writeSync(1, s), stderr: (s) => writeSync(2, s) },
  createRenderer?: PlotlyRendererFactory,
): Promise<number> {
  const dataDir = env.BOTLING_SERVER_DATA_DIR || (env.BOTLING_APP_DATA_DIR && join(env.BOTLING_APP_DATA_DIR, "server"));
  const overrides = dataDir ? new PushedCopies(join(dataDir, "builtin-overrides"), undefined,
    () => readSettings(Layout.settings(dataDir)).developerMode === true) : null;
  const script = appCommandScript(builtIns, "--build-report", overrides);
  if (!script) {
    io.stderr("report: --build-report command is not installed.\n");
    return 1;
  }
  const builder = createRequire(__filename)(script) as {
    runCli(args: string[], io: ReportCliIO, renderPlotly?: (figureJson: string) => Promise<PlotlyRenderResult>): number | Promise<number>;
  };
  const renderer = createRenderer?.(dirname(script));
  try {
    return await builder.runCli(args, io, renderer?.render);
  } finally {
    renderer?.close();
  }
}
