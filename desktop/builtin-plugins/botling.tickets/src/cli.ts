import { resolve } from "node:path";
import { helpFor, parseCommand } from "./args";
import { previewReport } from "./preview";
import { addStep, answerQuestion, attachReport, listTickets, withState } from "../../../plugin-sdk/tickets/store";

async function main() {
  const parsed = parseCommand(process.argv.slice(2));
  if (parsed.help) { process.stdout.write(helpFor(parsed.topic)); return; }
  const project = resolve(parsed.project ?? process.cwd());
  const run = parsed.run!;
  let result: unknown;
  if (run.command === "list") result = listTickets(project).map(withState);
  else if (run.command === "step") result = withState(await addStep(project, run.id, run.step, run.note, run));
  else if (run.command === "report" && run.preview) result = await previewReport(project, run.id, run.preview);
  else if (run.command === "report") result = await attachReport(project, run.id, run);
  else result = withState(await answerQuestion(project, run.id, run));
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

void main().catch(error => {
  process.stderr.write(`Ticket command failed: ${error instanceof Error ? error.message : "Unknown error"}\n`);
  process.exitCode = 1;
});
