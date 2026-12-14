import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { addStep, attachReport, listTickets, updateReview, updateState } from "./store";

const help = `Usage: node ticket.mjs [--project DIR] <command>
  list                              List the project's tickets
  step T-01 1/3 "Inspect baseline"   Record a progress step
  report T-01                       Attach .bot/tickets/T-01/report.html
  state T-01 待審視                   Change state (project coordinator)
  state T-01 執行中 --worker NAME --task-id ID
                                    Change state and record the assignment
  review T-01 received|working --reply 2
                                    Mark the user's reply 2 on T-01 (project coordinator)
  review T-01 done --reply 2 --answer "…" [--added s3] [--changed s1,s2]
                                    Answer it in 2–3 sentences and name the report
                                    section ids added or changed for it
                                    Pass the wake's --reply N; without it a review
                                    is refused when more than one reply is open
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      project: { type: "string" }, worker: { type: "string" }, "task-id": { type: "string" }, help: { type: "boolean" },
      reply: { type: "string" }, answer: { type: "string" },
      added: { type: "string", multiple: true }, changed: { type: "string", multiple: true },
    },
  });
  if (values.help) { process.stdout.write(help); return; }
  const project = resolve(values.project ?? process.cwd());
  const [command, id, detail, note] = positionals;
  const worker = values.worker, taskId = values["task-id"];
  if ((worker !== undefined || taskId !== undefined) && (command !== "state" || !worker || !taskId)) {
    throw new Error("--worker and --task-id must both be supplied to state.");
  }
  const { reply, answer, added, changed } = values;
  if (command !== "review" && [reply, answer, added, changed].some(value => value !== undefined)) {
    throw new Error("--reply, --answer, --added and --changed go with review.");
  }
  if (reply !== undefined && !/^[1-9]\d{0,3}$/.test(reply)) throw new Error("--reply takes a reply number such as 2.");
  const ids = (list?: string[]) => list?.flatMap(item => item.split(",")).map(item => item.trim()).filter(Boolean);

  let result: unknown;
  if (command === "list" && positionals.length === 1) result = listTickets(project);
  else if (command === "step" && positionals.length === 4 && id && detail && note) result = await addStep(project, id, detail, note);
  else if (command === "report" && positionals.length === 2 && id) result = await attachReport(project, id);
  else if (command === "state" && positionals.length === 3 && id && detail) {
    result = await updateState(project, id, detail, worker && taskId ? { worker, taskId } : undefined);
  } else if (command === "review" && positionals.length === 3 && id && detail) {
    result = await updateReview(project, id, detail, {
      ...(reply === undefined ? {} : { reply: Number(reply) }), ...(answer === undefined ? {} : { answer }),
      added: ids(added), changed: ids(changed),
    });
  } else throw new Error(help);

  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

void main().catch(error => {
  process.stderr.write(`Ticket command failed: ${error instanceof Error ? error.message : "Unknown error"}\n`);
  process.exitCode = 1;
});
