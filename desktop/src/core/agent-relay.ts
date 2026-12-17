// The words the app says when an agent changes owner (A1.7), and the interim report line for an agent whose owner is not
// its host (until A2 relays reports). Pure: the server posts them, keyed by move id so none is posted twice.
import { agentHandedAway, agentHandedToYou, agentRunFinished, agentYoursAgain, agentsHandedToYou, notOwnedAgent, workBelongsTo } from "./prompt-arch/notes";
import type { AgentState } from "./agent-registry";
import { displayName as engineName, type Engine } from "./heads";

const firstLine = (text: string) => text.split("\n").find((line) => line.trim())?.trim() ?? "";

/** The old owner's chat line. */
export function movedAwayNotice(input: { title: string; to: string; host: string }): string {
  return `Moved "${input.title}" to ${input.to}. It keeps running on ${input.host}; its reports now go to ${input.to}.`;
}

/** The old owner's (and a host that is neither owner's) model note: delivered with its next message, never a wake. */
export function movedAwayNote(input: { title: string; nativeId: string; to: string }): string {
  return agentHandedAway(input.title, input.nativeId, input.to);
}

const stateWords: Record<AgentState, string> = {
  running: "running", idle: "idle", reportPending: "report pending", completed: "completed", failed: "failed", stopped: "stopped", interrupted: "interrupted", lost: "lost",
};

/** The new owner's chat line. */
export function handedNotice(input: { from: string; title: string; engine: Engine; state: AgentState; host: string; folder: string; statusFile: string }): string {
  return `${input.from} handed you "${input.title}" (${engineName(input.engine)}, ${stateWords[input.state]}). It runs on ${input.host} in ${input.folder}. Status: ${input.statusFile}`;
}

/** The new owner's model note (an existing bot: with its next message, so it is not woken). */
export function handedNote(input: { from: string; title: string; nativeId: string; agentId?: string; engine: Engine; host: string; statusFile: string }): string {
  return agentHandedToYou(input.from, engineName(input.engine), input.title, input.nativeId, input.host, input.statusFile, input.agentId ? ` ${agentTagsHelp(input.agentId)}` : "");
}

/** Said to a running Codex worker, only when asked for (`notifyAgent`). */
export function agentToldOfMove(to: string): string {
  return workBelongsTo(to);
}

/** "Back": the host's model note when an agent is its own again. */
export function backNote(input: { title: string; nativeId: string; from: string }): string {
  return agentYoursAgain(input.title, input.nativeId, input.from);
}

/** A1 interim: an agent owned elsewhere ended; its owner's chat says so (the host still gets its native report turn). */
export function detachedEndedNotice(input: { title: string; status: string; report: string }): string {
  const report = firstLine(input.report);
  return `"${input.title}" finished (${input.status}).${report ? ` Its report: ${report}` : ""}`;
}

/** Its host bot was removed while another bot owned it. */
export function hostLostNotice(input: { title: string; host: string; statusFile: string | null }): string {
  return `"${input.title}" is lost: the bot that ran it (${input.host}) was removed.${input.statusFile ? ` Its last status: ${input.statusFile}` : ""}`;
}

/** Its owner bot was removed: it is the host's again. */
export function ownerGoneNotice(input: { title: string; owner: string }): string {
  return `"${input.title}" is yours again: ${input.owner}, which owned it, was removed.`;
}

/** The wake note listing the agents a bot owns that run elsewhere. */
export function ownedAgentsBriefing(rows: { title: string; id: string; engine: Engine; host: string; state: AgentState; statusFile: string | null }[]): string {
  if (!rows.length) return "";
  const lines = rows.map((row) => `- "${row.title}" (${row.id}, ${engineName(row.engine)}, on ${row.host}, ${stateWords[row.state]})${row.statusFile ? `: status file ${row.statusFile}` : ""}`);
  return agentsHandedToYou(lines.join("\n"));
}

const clipReport = (text: string, limit = 8_000) => (text.length > limit ? `${text.slice(0, limit)}\n… (cut; the rest is in its status file)` : text);

/** How the owner follows an agent up or stops it (the tags the app reads from its reply; hidden from the chat). */
export function agentTagsHelp(agentId: string): string {
  return `To continue it: <agent-message to="${agentId}">your words</agent-message>. To stop it: <agent-stop to="${agentId}"/>.`;
}

/** The owner's app message with a run's report of an agent it owns that another bot runs (A2.4). */
export function agentReportNote(input: { engine: Engine; title: string; from: string; host: string; run: number; status: string; report: string; agentId: string; statusFile: string | null }): string {
  return agentRunFinished(engineName(input.engine), input.title, input.from, input.host, input.run, input.status, clipReport(input.report.trim() || "(no words)"), input.statusFile ? `Its status file: ${input.statusFile}\n` : "", agentTagsHelp(input.agentId));
}

/**
 * What an owner does with a note from an agent it owns that another bot runs (app_notify_owner): the <app_worker_note>
 * tail, answered with the agent tags instead of app_send_message.
 */
export function agentNoteTail(input: { kind: "report" | "question"; host: string; agentId: string; stillRunning?: true }): string {
  if (input.stillRunning) return `The app sent this, not the agent you own (it runs on ${input.host}): the run is still going with no report yet. Check whether it is alive or stuck (its last activity and step above). If it looks fine, reply with only <no-reply/>; otherwise tell the user in a sentence what is wrong. ${agentTagsHelp(input.agentId)}`;
  return input.kind === "question"
    ? `An agent you own (it runs on ${input.host}) is still at work and asks you this; it is not its final report. Answer it with <agent-message to="${input.agentId}">your answer</agent-message> (your words join its run under way). If only the user can answer, ask the user, then pass their answer on the same way.`
    : `Interim news from an agent you own (it runs on ${input.host}) that is still at work, not its final report. Act on it if it helps now; tell the user only if it matters to them or needs their decision, otherwise reply with only <no-reply/>. ${agentTagsHelp(input.agentId)}`;
}

/** The owner's model note when it commands an agent it does not own. */
export function notOwnedNote(to: string, owner: string | null): string {
  return notOwnedAgent(to, owner);
}

/** The owner's chat line after its follow-up reached the agent (or waits for its run to end). */
export function agentMessageNotice(input: { title: string; how: "steered" | "newRun" | "queued"; run: number }): string {
  return input.how === "steered" ? `Sent your words to "${input.title}"; it reads them in the run under way.`
    : input.how === "newRun" ? `Sent your words to "${input.title}"; it started run ${input.run}.`
      : `"${input.title}" is at work and takes no words until it reports; your words are sent right after its run ends.`;
}

/** The owner's chat line after queued words were sent once the agent's run ended. */
export function queuedSentNotice(input: { title: string; run: number }): string {
  return `Sent the words you left for "${input.title}"; it started run ${input.run}.`;
}

/** Closing a child chat (not a /discuss room): what became of each agent it owned (said in its project bot's chat). */
export function childChatClosedNotice(input: { name: string; returned: { title: string; to: string }[]; stopped: { title: string; why: string }[] }): string {
  const parts = [`Closed the chat "${input.name}".`];
  if (input.returned.length) parts.push(`Back with their host: ${input.returned.map((agent) => `"${agent.title}" (${agent.to})`).join(", ")}.`);
  if (input.stopped.length) parts.push(`Stopped: ${input.stopped.map((agent) => `"${agent.title}" (${agent.why})`).join(", ")}.`);
  if (!input.returned.length && !input.stopped.length) parts.push("It owned no agents.");
  return parts.join(" ");
}
