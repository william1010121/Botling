import { monitorSummary } from "./monitor";
import type { PipelineRun } from "./runner";

export function pipelineReport(run: PipelineRun): string {
  const report = run.steps.find(step => step.id === run.plan.report);
  const title = `Pipeline ${run.id} · ${run.state}`;
  const statuses = run.steps.map(step =>
    `- ${step.id} · ${step.state}${step.monitor ? ` · Monitor: ${monitorSummary(step.monitor)}` : ""}`);
  const evidence = (report?.result && report.state === "done" ? [report] : run.steps.filter(step => step.result))
    .map(step => `${step.id}\n${step.result}`).join("\n\n");
  return [title, statuses.join("\n"), evidence ? pipelineText(evidence) : ""].filter(Boolean).join("\n\n");
}

/** Put untrusted contents in a literal block so it cannot insert links, actions or cards into the chat. */
export function pipelineText(text: string): string {
  const clean = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, char => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
  const fence = "~".repeat(Math.max(3, ...Array.from(clean.matchAll(/~+/g), match => match[0].length + 1)));
  return `${fence}\n${clean}\n${fence}`;
}
