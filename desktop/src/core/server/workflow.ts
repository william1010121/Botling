import { createHash } from "node:crypto";
import { ContractError, type Command, type ResultOf } from "../../contract";
import { WorkflowFinishArgs, WORKFLOW_PROJECT_LIMIT, WORKFLOW_SUMMARY_BYTES } from "../../contract/workflow";
import { capabilitiesOf } from "../agent/capabilities";
import { characterPrefix } from "../briefing";
import { historicalChatNote } from "../prompt-arch/notes";
import { projectWorkspaceScope } from "../project-workspace-scope";
import { botName, updateProjectRow } from "../projects";
import { toSwiftDate } from "../store/records";
import type { Bot } from "../bot";
import { drainWorkflow } from "../bot/workflow";
import type { Core } from "../server";

type StartHost = Readonly<Pick<Core, "bot" | "bots" | "makeSubBot" | "options" | "profiles">>;

/** Stable IDs let a retry find the card and coordinator separately if only one write reached disk. */
function requestKey(botId: string, request: string, kind: string): string {
  const hash = createHash("sha256").update(JSON.stringify([botId, request.toLowerCase(), kind])).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`.toUpperCase();
}

export function startWorkflow(host: StartHost, cmd: Extract<Command, { type: "workflow.start" }>): ResultOf<"workflow.start"> {
  const parent = host.bot(cmd.botId);
  const profile = parent.profile;
  const goal = cmd.goal.trim();
  if (!goal || !cmd.requestId) throw new ContractError("bad_request", "A workflow needs a goal and request ID.");
  if (profile.role !== "manager" || profile.parent || profile.plugin || profile.problem || parent.problem || parent.shuttingDown) {
    throw new ContractError("conflict", "A workflow requires an available project bot.");
  }

  const subBotId = requestKey(profile.id, cmd.requestId, "workflow");
  const messageId = requestKey(profile.id, cmd.requestId, "card");
  const firstMessageId = requestKey(profile.id, cmd.requestId, "goal");
  const card = parent.lines().find(line => line.id === messageId && line.workflow?.subBotId === subBotId);
  let coordinator = host.bots.get(subBotId);
  if (card && (!coordinator || coordinator.lines().some(line => line.id === firstMessageId))) return { subBotId, messageId };
  if (!capabilitiesOf(parent.engine).appWorkers) throw new ContractError("conflict", "This engine does not support workflow workers.");
  let folder: string;
  try {
    folder = projectWorkspaceScope(profile.folder, host.options.dataDir).path;
    projectWorkspaceScope(parent.commandFolder, host.options.dataDir);
  } catch {
    throw new ContractError("forbidden", "A workflow requires a project workspace separate from Botling app data.");
  }

  const tail = parent.lines().filter(line => line !== card && line.text.trim()).slice(-30)
    .map(({ role, text }) => ({ role, text: text.slice(0, 400) }));
  if (!coordinator) {
    const active = host.profiles.filter(row => row.parent === profile.id && row.workflow && row.workflow.endedAt === undefined).length;
    if (active >= WORKFLOW_PROJECT_LIMIT) throw new ContractError("conflict", `This project already has ${WORKFLOW_PROJECT_LIMIT} active workflows.`);
    const name = characterPrefix(botName(goal), 24);
    host.makeSubBot({ ...profile, folder }, name, goal, undefined, parent.engine, { workflow: { startedAt: Date.now() }, id: subBotId });
    coordinator = host.bot(subBotId);
  }
  if (!coordinator.profile.workflow || coordinator.profile.parent !== profile.id || coordinator.shuttingDown) {
    throw new ContractError("conflict", "The workflow coordinator is unavailable.");
  }
  const authorizedGoal = coordinator.profile.job ?? goal;
  if (!card) {
    parent.add({ id: messageId, role: "notice", text: authorizedGoal, date: toSwiftDate(), workflow: { subBotId, name: coordinator.profile.name } });
  }
  if (!coordinator.lines().some(line => line.id === firstMessageId)) {
    const context = historicalChatNote(JSON.stringify(tail));
    coordinator.send(`${authorizedGoal}\n\n${context}`, {
      ids: { userId: firstMessageId, turnId: `t-${subBotId}`, messageId: requestKey(profile.id, cmd.requestId, "reply") },
    });
  }
  return { subBotId, messageId };
}

type FinishHost = Pick<StartHost, "bots" | "options">;

export async function finishWorkflow(host: FinishHost, caller: Bot, args: Record<string, unknown>): Promise<{ finished: true }> {
  const bot = caller.owner;
  const profile = bot.profile;
  const workflow = profile.workflow;
  const turn = caller.turn;
  if (!profile.parent || !workflow || !capabilitiesOf(caller.engine).appWorkers || !turn?.open || !turn.sent ||
    !caller.head?.running || turn.head !== caller.head || turn.guest || turn.plugin || turn.origin === "tidy") {
    throw new Error("The active workflow coordinator must call this tool.");
  }
  const parsed = WorkflowFinishArgs.safeParse(args);
  if (!parsed.success || !Object.hasOwn(args, "summary") || Buffer.byteLength(JSON.stringify(parsed.data.summary)) > WORKFLOW_SUMMARY_BYTES) {
    throw new Error("Supply a summary that fits in 4 KB.");
  }
  const { summary } = parsed.data;
  if (workflow.endedAt !== undefined) return { finished: true };
  const parentId = profile.parent;
  await drainWorkflow(workflow, async () => {
    if (caller.turn !== turn || !turn.open || bot.shuttingDown || host.bots.get(profile.id) !== bot) {
      throw new Error("The workflow turn changed during worker cleanup.");
    }
    const members = [bot, ...bot.peers];
    for (const member of members) {
      for (const queued of [...member.queue]) void member.stop(queued.id);
    }
    await bot.stop(turn.id, { quitting: true });
    for (const member of members) {
      if (member.head?.running) await member.head.terminate(1_000);
      if (member.head?.running) throw new Error("Workflow coordinator shutdown could not be confirmed.");
      await member.claudeWorkerHost?.close();
      member.claudeWorkerHost = null;
    }
    const parent = host.bots.get(parentId);
    if (!parent || parent.shuttingDown || bot.shuttingDown || host.bots.get(profile.id) !== bot) {
      throw new Error("The workflow is no longer available.");
    }
    const card = parent.lines().find(line => line.workflow?.subBotId === profile.id);
    if (card?.workflow) {
      card.workflow = { ...card.workflow, summary };
      parent.changed(card);
    }
    const end = { ...workflow, endedAt: Date.now(), outcome: "completed" as const };
    updateProjectRow(host.options.dataDir, profile.id, { workflow: end });
    Object.assign(workflow, end);
    parent.appNotice(`Workflow ${JSON.stringify(botName(profile.name))} completed.`, undefined, undefined, { sourceID: profile.id });
    parent.refresh();
    bot.refresh();
  });
  return { finished: true };
}
