// app_restart_bot (user decision 2026-12-22): the developer project's head restarts the bots the user names, by the same
// `bot.restart` command as the left column's right-click "Restart bot" (nothing here ends a process). Same gate as
// app_settings (app-settings.ts): listed with it, and checked again before each restart.
import type { ToolCaller } from "../note-tools";
import { appRestartBotMcpTool } from "./registry";
import type { TabMcpTool } from "./tab-tools";

export const APP_RESTART_BOT_TOOL = "app_restart_bot";
export const RESTART_BOTS_LIMIT = 20;

/** What a scheduled restart waits for. None of them says it has restarted: `bot.restart` never restarts at once. */
export type RestartStatus = "waiting-for-work" | "next-message" | "not-running";

/** A loaded bot (a removed or retired one is not loaded). `child`: a /discuss room or a plugin's chat, named by id only. */
export interface RestartTarget { id: string; name: string; folder: string; main: boolean; child: boolean }

export interface RestartBotPort {
  allowed(): boolean;
  bots(): RestartTarget[];
  /** Sends `bot.restart` for one bot; throws its refusal. */
  restart(id: string): Promise<RestartStatus>;
}

export type RestartRow = { bot: string } & (
  | { id: string; name: string; status: RestartStatus }
  | { id?: string; name?: string; status: "refused"; reason: string; candidates?: { id: string; name: string; folder: string }[] });

const REFUSED = "app_restart_bot is only for the developer project's bot while Developer mode is on; Developer mode is off now or this bot is not the developer project.";

/** The tool as every engine lists it: no `workers`, so a worker's list never has it. */
export function appRestartBotTool(): TabMcpTool {
  return appRestartBotMcpTool();
}

function allowedNow(port: RestartBotPort | undefined): port is RestartBotPort {
  try { return !!port && port.allowed() === true; } catch { return false; }
}

function refs(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > RESTART_BOTS_LIMIT || !raw.every((each) => typeof each === "string" && each.trim())) {
    throw new Error(`bots must be 1 to ${RESTART_BOTS_LIMIT} bot names or ids.`);
  }
  return raw as string[];
}

/** An id first; else a name (any case) among the left column's bots. "main" is the main bot too, so a project called "main" is asked about. */
function find(bots: RestartTarget[], ref: string): RestartTarget[] {
  const wanted = ref.trim().toLowerCase();
  const byId = bots.find((bot) => bot.id.toLowerCase() === wanted);
  return byId ? [byId] : bots.filter((bot) => !bot.child && (bot.name.trim().toLowerCase() === wanted || (bot.main && wanted === "main")));
}

async function restartOne(port: RestartBotPort, ref: string): Promise<RestartRow> {
  if (!allowedNow(port)) return { bot: ref, status: "refused", reason: REFUSED };
  const found = find(port.bots(), ref);
  if (!found.length) return { bot: ref, status: "refused", reason: "No bot with this name or id is loaded (a removed or retired one cannot be restarted)." };
  if (found.length > 1) {
    return { bot: ref, status: "refused", reason: "More than one bot has this name; say which by id.", candidates: found.map(({ id, name, folder }) => ({ id, name, folder })) };
  }
  const { id, name } = found[0]!;
  try {
    return { bot: ref, id, name, status: await port.restart(id) };
  } catch (error) {
    return { bot: ref, id, name, status: "refused", reason: (error as Error).message };
  }
}

/** Runs one app_restart_bot call (workers.ts `botTool`), one bot after another. */
export async function runRestartBot(args: Record<string, unknown>, caller: ToolCaller, port: RestartBotPort | undefined): Promise<{ results: RestartRow[] }> {
  if (caller !== "coordinator") throw new Error(`${REFUSED} Workers never have it.`);
  if (!allowedNow(port)) throw new Error(REFUSED);
  const results: RestartRow[] = [];
  for (const ref of refs(args.bots)) results.push(await restartOne(port, ref));
  return { results };
}
