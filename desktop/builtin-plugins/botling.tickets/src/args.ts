// The ticket CLI's command line (bin/ticket.mjs, src/cli.ts), apart so a test reads it without running a command.
import { parseArgs } from "node:util";
import { parseLiveSource } from "../../../plugin-sdk/live-source";
import type { WatchChange } from "./store";

export const help = `Usage: node ticket.mjs [--project DIR] <command>
  list                                  List the project's tickets with their state
  step T-01 1/3 "Inspect baseline"       Record a progress step (on the open question,
                                        or --q N); the coordinator adds
                                        --worker NAME --task-id ID when it assigns one
  step T-01 2/5 "Job 3537 sent" --watch ssh:HOST:~/runs/3537/train.log
                                        Also name where the job writes its progress
                                        (a log or JSON file: a path, or ssh:HOST:PATH);
                                        the app shows it live; repeat --watch for runs
                                        side by side (each adds one); --watch off
                                        clears them (off --watch B: only B)
  step T-01 2/5 "Job 3537 sent" --card .bot/tickets/T-01/progress.html
                                        Also show this HTML file (in the project) as
                                        the live progress; the app pushes each reading
                                        of --watch into it, one post per source (d.source,
                                        d.label, d.sources); --card off clears it
  report T-01                           Attach .bot/tickets/T-01/report.md (with its
                                        cards/*.html; else report.html); prints the
                                        section ids it added, changed or removed
  answer T-01 --q 2 "One sentence." --cite s3,s1
                                        Answer question 2 (at most 120 characters)
                                        citing report sections; without --q only
                                        when exactly one question is open
The state is derived: a ticket is 執行中 until every question is answered, then 待審視;
only the user marks it 已解.
`;

const removed: Record<string, string> = {
  state: "state was removed: the state follows the questions and answers (the user marks 已解).",
  review: "review was removed: answer the question with answer T-01 --q N \"…\" --cite s1.",
};

export type Command =
  | { command: "list" }
  | { command: "step"; id: string; step: string; note: string; q?: number; assigned?: { worker: string; taskId: string }; watch?: WatchChange; card?: string | null }
  | { command: "report"; id: string; q?: number }
  | { command: "answer"; id: string; q?: number; text: string; cites: string[] };

/** Reads the command line; refuses an option that does not belong to the command. */
export function parseCommand(args: string[]): { project?: string; help: boolean; run?: Command } {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      project: { type: "string" }, help: { type: "boolean" }, q: { type: "string" },
      worker: { type: "string" }, "task-id": { type: "string" }, cite: { type: "string", multiple: true }, watch: { type: "string", multiple: true }, card: { type: "string" },
    },
  });
  if (values.help) return { project: values.project, help: true };
  const [command = "", id, ...rest] = positionals;
  if (Object.hasOwn(removed, command)) throw new Error(removed[command]);
  const { worker, cite } = values, taskId = values["task-id"];
  if ((worker !== undefined || taskId !== undefined) && (command !== "step" || !worker || !taskId)) {
    throw new Error("--worker and --task-id go together, with step.");
  }
  if (cite !== undefined && command !== "answer") throw new Error("--cite goes with answer.");
  if (values.watch !== undefined && command !== "step") throw new Error("--watch goes with step.");
  const sources = (values.watch ?? []).filter(source => source !== "off"), off = values.watch?.includes("off") === true;
  for (const source of sources) parseLiveSource(source);
  const watch = values.watch === undefined ? {} : {
    watch: off ? (sources.length ? { clear: true as const, add: sources } : null) : sources.length === 1 ? sources[0]! : sources,
  };
  if (values.card !== undefined && command !== "step") throw new Error("--card goes with step.");
  if (values.card !== undefined && !values.card.trim()) throw new Error("--card takes the path of an HTML file in the project, or off.");
  const card = values.card === undefined ? {} : { card: values.card === "off" ? null : values.card };
  if (values.q !== undefined && !["step", "report", "answer"].includes(command)) throw new Error("--q goes with step, report or answer.");
  if (values.q !== undefined && !/^[1-9]\d{0,2}$/.test(values.q)) throw new Error("--q takes a question number such as 2.");
  const q = values.q === undefined ? {} : { q: Number(values.q) };
  const ids = (list?: string[]) => (list ?? []).flatMap(item => item.split(",")).map(item => item.trim()).filter(Boolean);
  let run: Command | undefined;
  if (command === "list" && positionals.length === 1) run = { command };
  else if (command === "step" && id && rest.length === 2 && rest[0] && rest[1]) {
    run = { command, id, step: rest[0], note: rest[1], ...q, ...(worker && taskId ? { assigned: { worker, taskId } } : {}), ...watch, ...card };
  } else if (command === "report" && id && rest.length === 0) run = { command, id, ...q };
  else if (command === "answer" && id && rest.length === 1 && rest[0]) run = { command, id, ...q, text: rest[0], cites: ids(cite) };
  if (!run) throw new Error(help);
  return { project: values.project, help: false, run };
}
