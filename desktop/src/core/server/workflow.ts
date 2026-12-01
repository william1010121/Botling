import { createHash } from "node:crypto";
import { ContractError, type Command, type ResultOf } from "../../contract";
import { WorkflowFinishArgs, WORKFLOW_PROJECT_LIMIT, WORKFLOW_SUMMARY_BYTES, type WorkflowRun, type WorkflowSnapshot, workflowWorkers } from "../../contract/workflow";
import { capabilitiesOf } from "../agent/capabilities";
import { characterPrefix } from "../briefing";
import { historicalChatNote } from "../prompt-arch/notes";
import { projectWorkspaceScope } from "../project-workspace-scope";
import { botName, updateProjectRow } from "../projects";
import { toSwiftDate } from "../store/records";
import type { Bot } from "../bot";
import { drainWorkflow, workflowEnding } from "../bot/workflow";
import type { Core } from "../server";

type StartHost = Readonly<Pick<Core, "bot" | "bots" | "makeSubBot" | "options" | "profiles">>;

/** Stable IDs let a retry find the card and coordinator separately if only one write reached disk. */
function requestKey(botId: string, request: string, kind: string): string {
  const hash = createHash("sha256").update(JSON.stringify([botId, request.toLowerCase(), kind])).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`.toUpperCase();
}

function checkCapacity(profiles: StartHost["profiles"], parentId: string): void {
  const active = profiles.filter(row => row.parent === parentId && row.workflow && row.workflow.endedAt === undefined).length;
  if (active >= WORKFLOW_PROJECT_LIMIT) throw new ContractError("conflict", `This project already has ${WORKFLOW_PROJECT_LIMIT} active workflows.`);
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
  const engine = cmd.coordinator?.engine ?? parent.engine;
  if (!capabilitiesOf(engine).appWorkers) throw new ContractError("conflict", "This engine does not support workflow workers.");
  try {
    projectWorkspaceScope(profile.folder, host.options.dataDir);
    projectWorkspaceScope(parent.commandFolder, host.options.dataDir);
  } catch {
    throw new ContractError("forbidden", "A workflow requires a project workspace separate from Botling app data.");
  }

  const tail = parent.lines().filter(line => line !== card && line.text.trim()).slice(-30)
    .map(({ role, text }) => ({ role, text: text.slice(0, 400) }));
  if (!coordinator) {
    checkCapacity(host.profiles, profile.id);
    const name = characterPrefix(botName(goal), 24);
    host.makeSubBot(profile, name, goal, undefined, engine, { workflow: { startedAt: Date.now() }, id: subBotId, coordinator: cmd.coordinator });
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

function workflowCardRecord(parent: Bot, subBotId: string) {
  return parent.lines().find(line => line.workflow?.subBotId === subBotId);
}

function workflowParent(host: FinishHost, bot: Bot): Bot {
  const parent = host.bots.get(bot.profile.parent ?? "");
  if (!parent || parent.shuttingDown || bot.shuttingDown || host.bots.get(bot.id) !== bot) {
    throw new ContractError("not_found", "The workflow is no longer available.");
  }
  return parent;
}

function saveOutcome(host: FinishHost, bot: Bot, workflow: WorkflowRun, outcome: WorkflowSnapshot["outcome"], summary?: string): void {
  const parent = workflowParent(host, bot);
  const endedAt = Date.now();
  const end = { ...workflow, endedAt, outcome, lastActivityAt: endedAt };
  const workers = workflowWorkers(bot.view().subagentRows);
  const card = workflowCardRecord(parent, bot.id);
  updateProjectRow(host.options.dataDir, bot.id, { workflow: end });
  Object.assign(workflow, end);
  if (card?.workflow) {
    card.workflow = { ...card.workflow, summary, snapshot: { outcome, startedAt: workflow.startedAt, endedAt, workers } };
    parent.changed(card);
  }
  parent.appNotice(`Workflow ${JSON.stringify(botName(bot.profile.name))} ${outcome}.`, undefined, undefined, { sourceID: bot.id });
  parent.refresh();
  bot.refresh();
}

async function stopCoordinator(bot: Bot): Promise<void> {
  const members = [bot, ...bot.peers];
  await Promise.all(members.flatMap(member => [...member.queue].map(queued => member.stop(queued.id))));
  for (const member of members) {
    if (member.turn) await member.stop(member.turn.id, { quitting: true });
    if (member.head?.running) await member.head.terminate(1_000);
    if (member.head?.running) throw new Error("Workflow coordinator shutdown could not be confirmed.");
    await member.claudeWorkerHost?.close();
    member.claudeWorkerHost = null;
  }
}

export function resumeWorkflow(host: Pick<StartHost, "bots" | "profiles" | "options">, bot: Bot): void {
  const workflow = bot.profile.workflow;
  if (!workflow) return;
  if (workflowEnding(workflow)) throw new ContractError("conflict", "This workflow is ending.");
  if (workflow.endedAt === undefined) return;
  const parent = workflowParent(host, bot);
  checkCapacity(host.profiles, parent.id);
  const active = { startedAt: workflow.startedAt, lastActivityAt: Date.now() };
  updateProjectRow(host.options.dataDir, bot.id, { workflow: active });
  Object.assign(workflow, active);
  delete workflow.endedAt;
  delete workflow.outcome;
  const card = workflowCardRecord(parent, bot.id);
  if (card?.workflow) {
    card.workflow = { subBotId: bot.id, name: card.workflow.name };
    parent.changed(card);
  }
  bot.refresh();
  parent.refresh();
}

export async function failWorkflow(host: FinishHost, bot: Bot): Promise<void> {
  const workflow = bot.profile.workflow;
  if (!workflow || workflow.endedAt !== undefined || workflowEnding(workflow)) return;
  await drainWorkflow(workflow, async () => {
    workflowParent(host, bot);
    await stopCoordinator(bot);
    saveOutcome(host, bot, workflow, "failed");
  }, true);
}

export async function controlWorkflow(
  host: StartHost & Pick<Core, "closeSubBot">,
  cmd: Extract<Command, { type: "workflow.control" }>,
): Promise<ResultOf<"workflow.control">> {
  const parent = host.bot(cmd.botId);
  const bot = host.bots.get(cmd.subBotId);
  const workflow = bot?.profile.workflow;
  const card = bot && workflowCardRecord(parent, bot.id);
  if (!bot || !workflow || bot.profile.parent !== parent.id || !card?.workflow || parent.shuttingDown || bot.shuttingDown) {
    throw new ContractError("not_found", "That workflow is no longer available in this chat.");
  }
  if (workflowEnding(workflow)) throw new ContractError("conflict", "This workflow is ending.");
  if (cmd.action === "remove") {
    if (workflow.endedAt === undefined) throw new ContractError("conflict", "Only an ended workflow can be removed.");
    await drainWorkflow(workflow, async () => {
      workflowParent(host, bot);
      // Workflows completed before durable step snapshots still have their live final rows.
      if (card.workflow && !card.workflow.snapshot && workflow.outcome && workflow.endedAt !== undefined) {
        card.workflow = { ...card.workflow, snapshot: {
          outcome: workflow.outcome, startedAt: workflow.startedAt, endedAt: workflow.endedAt, workers: workflowWorkers(bot.view().subagentRows),
        } };
        parent.changed(card);
      }
      await host.closeSubBot(bot.id);
    });
  } else if (cmd.action === "stop") {
    if (workflow.endedAt === undefined) {
      await drainWorkflow(workflow, async () => {
        workflowParent(host, bot);
        await stopCoordinator(bot);
        saveOutcome(host, bot, workflow, "stopped");
      });
    }
  } else {
    if (workflow.outcome !== "failed") throw new ContractError("conflict", "This workflow coordinator has not failed.");
    bot.send("Continue the workflow from where you left off.");
  }
  return { ok: true };
}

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
  await drainWorkflow(workflow, async () => {
    if (caller.turn !== turn || !turn.open || bot.shuttingDown || host.bots.get(profile.id) !== bot) {
      throw new Error("The workflow turn changed during worker cleanup.");
    }
    await stopCoordinator(bot);
    saveOutcome(host, bot, workflow, "completed", summary);
  });
  return { finished: true };
}
