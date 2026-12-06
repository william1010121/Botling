// A bot's routines on Core v5 (`GET/POST /api/bots/:id/routines`, `/control`, `/:routine/history`) as the v3 contract's
// `routines.list` / `routines.change`: a watch's last run comes from its history, and a change is told with
// `routines.updated` (the client also reads them again after each later snapshot, `readRoutines`).
import type { Command, ResultOf, RoutineView } from "../../contract";
import { pilotId, type PilotInput, type PilotRoutineRows, type PilotRoutineRuns, type PilotRoutineSchedule } from "../../contract/pilot";
import { SQLITE_UNSAFE, fail, isAnswer, ok, statusError, trackOr, type Answer } from "./answer";
import type { CommandHost } from "./commands";
import { routineTime, routineView, type WatchRun } from "./views";

type Of<T extends Command["type"]> = Extract<Command, { type: T }>;

/** The bot's routines as v3 lists them; a watch's last run comes from its history. */
export async function readRoutines(botId: string, host: Pick<CommandHost, "post" | "sync">): Promise<ResultOf<"routines.list">> {
  const result = await host.post({ type: "routineList", id: botId });
  if (!result.ok) return { routines: [], error: `Core v5 did not list the routines (${result.status}).` };
  const rows = (result.value as PilotRoutineRows).routines;
  const runs = new Map<string, WatchRun | null>();
  await Promise.all(rows.filter((row) => row.kind === "watch").map(async (row) => {
    const history = await host.post({ type: "routineHistory", id: botId, routineId: row.id });
    const last = history.ok ? (history.value as PilotRoutineRuns).runs[0] : undefined;
    runs.set(row.id, last ? { at: last.dueAt, passed: last.outcome === "passed" ? true : last.outcome === "failed" ? false : null } : null);
  }));
  const now = host.sync.nowMs();
  const routines: RoutineView[] = rows.map((row) => routineView(row, now, runs.get(row.id)));
  return { routines, error: null };
}

export async function listRoutines(botId: string, host: CommandHost): Promise<Answer> {
  const track = trackOr(botId, host);
  if (isAnswer(track)) return track;
  const view = await readRoutines(botId, host);
  if (view.error === null) host.watchRoutines(botId, view);
  return ok(view);
}

function scheduleOf(cmd: Of<"routines.change">, host: CommandHost): PilotRoutineSchedule | Answer {
  const task = cmd.task?.trim();
  if (!task || SQLITE_UNSAFE.test(task)) return fail("bad_request", "A routine needs a task.");
  const base = { requestId: cmd.requestId && pilotId.safeParse(cmd.requestId).success ? cmd.requestId : `v5r-${host.newId()}`, task,
    ...(cmd.timezone ? { timezone: cmd.timezone } : {}) };
  const kind = cmd.kind ?? (cmd.at !== undefined ? "once" : "recurring");
  if (kind === "once") {
    const at = routineTime(cmd.at);
    return at ? { ...base, kind, at } : fail("bad_request", "A one-time routine needs its time.");
  }
  const cron = cmd.cron?.trim();
  if (!cron) return fail("bad_request", "A recurring routine needs its schedule.");
  if (kind === "recurring") return { ...base, kind, cron };
  const command = cmd.command?.trim();
  return command ? { ...base, kind, cron, command } : fail("bad_request", "A watch needs its command.");
}

export async function changeRoutine(cmd: Of<"routines.change">, host: CommandHost): Promise<Answer> {
  const track = trackOr(cmd.botId, host);
  if (isAnswer(track)) return track;
  let input: PilotInput;
  if (cmd.operation === "create") {
    const schedule = scheduleOf(cmd, host);
    if (isAnswer(schedule)) return schedule;
    input = { type: "routineCreate", id: cmd.botId, schedule };
  } else {
    if (!cmd.id || !pilotId.safeParse(cmd.id).success) return fail("not_found", "Core v5 has no such routine.");
    input = { type: "routineControl", id: cmd.botId, routineId: cmd.id, operation: cmd.operation };
  }
  const result = await host.post(input);
  if (!result.ok) {
    if (result.status === 409) return fail("conflict", "Core v5 refused the change: a time already past, too many routines, or one that has already ended.");
    if (result.status === 403) return fail("forbidden", "Core v5 does not run watch commands for this bot.");
    return statusError(result.status, "The routine was not changed");
  }
  const view = await readRoutines(cmd.botId, host);
  if (view.error === null) host.watchRoutines(cmd.botId, view);
  host.sync.emit({ type: "routines.updated", botId: cmd.botId, ...view });
  return ok(view satisfies ResultOf<"routines.change">);
}
