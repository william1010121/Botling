// The shipped parser and its matching override retain their single-process CLI contract.
// Once the shipped entry retires, only the fixed operation on this app's local server is available.
import { writeSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { z } from "zod";
import { appCommandScript } from "../core/plugins/app-command";
import { AdminClient } from "../server/admin-client";
import { readToken } from "../server/session/paths";
import { serverPaths } from "./server-client";

const reply = z.strictObject({ code: z.union([z.literal(0), z.literal(1)]), stdout: z.string(), stderr: z.string() });

export async function runReportCommand(args: string[], builtIns: string, env: NodeJS.ProcessEnv, io = { stdout: (s: string) => writeSync(1, s), stderr: (s: string) => writeSync(2, s) }): Promise<number> {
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
    if (!token) throw new Error();
    client = await AdminClient.connect(paths.socket, token);
    // runCli treats the first two non-flags as paths, in any flag order. Preserve malformed argv for its usage error.
    let positions = 0;
    const absolute = args.map(arg => arg && !arg.startsWith("--") && positions++ < 2 ? resolve(arg) : arg);
    const result = reply.parse(await client.request({ op: "report.render", args: absolute }));
    io.stdout(result.stdout);
    io.stderr(result.stderr);
    return result.code;
  } catch {
    const message = "The approved Botling report renderer is unavailable.";
    io.stderr(`report: ${message}\n`);
    io.stdout(JSON.stringify({ ok: false, errors: [{ path: "", message }], warnings: [] }) + "\n");
    return 1;
  } finally {
    client?.close();
  }
}
