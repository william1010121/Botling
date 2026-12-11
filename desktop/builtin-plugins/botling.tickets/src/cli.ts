import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { addStep, attachReport, listTickets, updateState } from "./store";

const help = `Usage: node ticket.mjs [--project DIR] <command>
  list                              List the project's tickets
  step T-01 1/3 "Inspect baseline"   Record a progress step
  report T-01                       Attach .bot/tickets/T-01/report.html
  state T-01 待審視                   Change state (project coordinator)
  state T-01 執行中 --worker NAME --task-id ID
                                    Change state and record the assignment
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { project: { type: "string" }, worker: { type: "string" }, "task-id": { type: "string" }, help: { type: "boolean" } },
  });
  if (values.help) { process.stdout.write(help); return; }
  const project = resolve(values.project ?? process.cwd());
  const [command, id, detail, note] = positionals;
  const worker = values.worker, taskId = values["task-id"];
  if ((worker !== undefined || taskId !== undefined) && (command !== "state" || !worker || !taskId)) {
    throw new Error("--worker and --task-id must both be supplied to state.");
  }

  let result: unknown;
  if (command === "list" && positionals.length === 1) result = listTickets(project);
  else if (command === "step" && positionals.length === 4 && id && detail && note) result = await addStep(project, id, detail, note);
  else if (command === "report" && positionals.length === 2 && id) result = await attachReport(project, id);
  else if (command === "state" && positionals.length === 3 && id && detail) {
    result = await updateState(project, id, detail, worker && taskId ? { worker, taskId } : undefined);
  } else throw new Error(help);

  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

void main().catch(error => {
  process.stderr.write(`Ticket command failed: ${error instanceof Error ? error.message : "Unknown error"}\n`);
  process.exitCode = 1;
});
