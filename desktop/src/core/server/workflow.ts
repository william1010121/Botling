import { createHash, randomUUID } from "node:crypto";
import { realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ContractError, type Command, type ResultOf } from "../../contract";
import {
  WORKFLOW_MOVE_WORKERS_TOOL, WORKFLOW_PROJECT_LIMIT, WORKFLOW_START_TOOL, WORKFLOW_SUMMARY_BYTES,
  WorkflowFinishArgs, WorkflowHandoffArgs, WorkflowMoveWorkersArgs, WorkflowPlanArgs, WorkflowStartToolArgs, type ProjectWorkflowTool,
  workflowAwaitingReview, workflowWorkers, type WorkflowRun, type WorkflowSnapshot,
} from "../../contract/workflow";
import { capabilitiesOf } from "../agent/capabilities";
import { characterPrefix } from "../briefing";
import { appNote, historicalChatNote } from "../prompt-arch/notes";
import { projectWorkspaceScope } from "../project-workspace-scope";
import { botName, updateProjectRow } from "../projects";
import { fromSwiftDate, toSwiftDate } from "../store/records";
import { Layout, type BotProfile } from "../store/workspace";
import { guardedDirectory, PLAIN_ID } from "../sub-bot-files";
import { handoffFolder } from "../sub-bots";
import type { Bot } from "../bot";
import { drainWorkflow, prepareWorkflowFork, workflowEnding } from "../bot/workflow";
import type { Core } from "../server";
import { devInstallVerificationPending } from "../self-update";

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

function sameWorkingDirectory(parent: Bot, coordinatorCwd: string): boolean {
  try {
    const parentCwd = parent.options.worktree?.()?.cwd ?? parent.profile.folder;
    const source = statSync(realpathSync.native(parentCwd), { bigint: true });
    const target = statSync(realpathSync.native(coordinatorCwd), { bigint: true });
    return source.isDirectory() && target.isDirectory() && source.dev === target.dev && source.ino === target.ino;
  } catch { return false; }
}

export function isWorkflowProject(profile: BotProfile): boolean {
  return profile.role === "manager" && !profile.parent && !profile.plugin;
}

function requireWorkflowProject(parent: Bot): void {
  if (!isWorkflowProject(parent.profile) || parent.profile.problem || parent.problem || parent.shuttingDown) {
    throw new ContractError("conflict", "A workflow requires an available project bot.");
  }
}

export function startWorkflow(host: StartHost, cmd: Extract<Command, { type: "workflow.start" }>): ResultOf<"workflow.start"> {
  const parent = host.bot(cmd.botId);
  const profile = parent.profile;
  const goal = cmd.goal.trim();
  if (!goal || !cmd.requestId) throw new ContractError("bad_request", "A workflow needs a goal and request ID.");
  requireWorkflowProject(parent);

  const subBotId = requestKey(profile.id, cmd.requestId, "workflow");
  const messageId = requestKey(profile.id, cmd.requestId, "card");
  const firstMessageId = requestKey(profile.id, cmd.requestId, "goal");
  const card = parent.lines().find(line => line.id === messageId && line.workflow?.subBotId === subBotId);
  let coordinator = host.bots.get(subBotId);
  if (card && (!coordinator || coordinator.lines().some(line => line.id === firstMessageId))) return { subBotId, messageId };
  requireWorkflowInstallReady(host);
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
    host.makeSubBot(profile, name, goal, undefined, engine, {
      workflow: { startedAt: Date.now(), review: { state: "planning" } }, id: subBotId, coordinator: cmd.coordinator,
    });
    coordinator = host.bot(subBotId);
  }
  if (!coordinator.profile.workflow || coordinator.profile.parent !== profile.id || coordinator.shuttingDown) {
    throw new ContractError("conflict", "The workflow coordinator is unavailable.");
  }
  const authorizedGoal = coordinator.profile.job ?? goal;
  if (!card) {
    parent.add({ id: messageId, role: "notice", text: authorizedGoal, date: toSwiftDate(), workflow: { subBotId, name: coordinator.profile.name } });
    parent.queueNote(appNote(`Opened workflow ${JSON.stringify(botName(coordinator.profile.name))} (subBotId=${JSON.stringify(subBotId)}).`));
  }
  if (!coordinator.lines().some(line => line.id === firstMessageId)) {
    if (cmd.coordinator?.forkContext === true && capabilitiesOf(engine).forkContext && parent.engine === engine && parent.session.started) {
      const sourceId = parent.session.sessionId;
      prepareWorkflowFork(coordinator.profile.workflow, {
        userId: firstMessageId, goal: authorizedGoal,
        source: (target, cwd) => target === parent.engine && host.bots.get(parent.id) === parent && !parent.shuttingDown &&
          parent.session.started && parent.session.sessionId === sourceId && sameWorkingDirectory(parent, cwd) ? sourceId : undefined,
      });
    }
    const context = historicalChatNote(JSON.stringify(tail));
    coordinator.send(`${authorizedGoal}\n\n${context}`, {
      ids: { userId: firstMessageId, turnId: `t-${subBotId}`, messageId: requestKey(profile.id, cmd.requestId, "reply") },
    });
  }
  return { subBotId, messageId };
}

type ProjectWorkflowHost = StartHost & Pick<Core, "groupAgents">;
type WorkflowHost = Pick<StartHost, "bots" | "options">;
type FinishHost = WorkflowHost & Pick<Core, "agents">;

export function projectWorkflowTool(host: ProjectWorkflowHost, caller: Bot, name: ProjectWorkflowTool, args: Record<string, unknown>) {
  const parent = caller.owner;
  requireWorkflowProject(parent);
  if (!liveCoordinatorTurn(caller) || host.bots.get(parent.id) !== parent) {
    throw new ContractError("conflict", "The active project coordinator must call this tool.");
  }
  if (name === WORKFLOW_START_TOOL) {
    const parsed = WorkflowStartToolArgs.safeParse({ ...args });
    if (!parsed.success) throw new ContractError("bad_request", "Supply a valid goal, UUID requestId and optional engine.");
    const { goal, requestId, engine } = parsed.data;
    return startWorkflow(host, { type: "workflow.start", botId: parent.id, goal, requestId,
      ...(engine ? { coordinator: { engine, model: null, effort: null } } : {}) });
  }
  if (name === WORKFLOW_MOVE_WORKERS_TOOL) {
    const parsed = WorkflowMoveWorkersArgs.safeParse({ ...args });
    if (!parsed.success) throw new ContractError("bad_request", "Supply a valid workflow subBotId and worker taskIds.");
    const { subBotId, taskIds } = parsed.data;
    const coordinator = requireRunningWorkflow(host, parent, subBotId);
    return host.groupAgents(parent.id, taskIds, { kind: "bot", botId: coordinator.id }, { runningOwned: true });
  }
  const parsed = WorkflowHandoffArgs.safeParse({ ...args });
  if (!parsed.success) {
    throw new ContractError("bad_request", "Supply a valid workflow subBotId, task text and UUID requestId.");
  }
  const { subBotId, task, requestId } = parsed.data;
  const coordinator = requireRunningWorkflow(host, parent, subBotId);
  const messageId = requestKey(parent.id, requestId, `task:${subBotId}`);
  const existing = coordinator.line(messageId);
  if (existing && (existing.role !== "relay" || existing.text !== task)) {
    throw new ContractError("conflict", "This requestId already identifies another workflow task.");
  }
  if (!existing) coordinator.relay(task, { id: messageId });
  return { messageId };
}

function requireRunningWorkflow(host: WorkflowHost, parent: Bot, subBotId: string): Bot {
  const bot = host.bots.get(subBotId);
  const workflow = bot?.profile.workflow;
  if (!bot || !workflow || bot.profile.parent !== parent.id || !workflowCardRecord(parent, subBotId) || bot.shuttingDown) {
    throw new ContractError("not_found", "That workflow is unavailable in this project.");
  }
  if (workflow.endedAt !== undefined || workflowEnding(workflow)) throw new ContractError("conflict", "This workflow is ending or has ended.");
  if (bot.profile.problem || bot.problem) throw new ContractError("conflict", "The workflow coordinator is unavailable.");
  if (workflowAwaitingReview(workflow)) throw new ContractError("conflict", "Wait for the user to confirm the workflow plan.");
  requireWorkflowInstallReady(host);
  return bot;
}

function stopAdoptedWorkers(host: FinishHost, bot: Bot): Promise<boolean>[] {
  workflowParent(host, bot);
  return host.agents.movedIn(bot.id).map(async record => {
    const source = host.bots.get(record.host.botId);
    const workerHost = source?.members.map(member => member.workerHostFor(record.nativeId)).find(Boolean);
    if (!workerHost) return record.state !== "running";
    return workerHost.cancelManaged ? workerHost.cancelManaged(record.nativeId) : record.state !== "running";
  });
}

function requireWorkflowInstallReady(host: WorkflowHost): void {
  if (devInstallVerificationPending(host)) {
    throw new ContractError("conflict", "Botling is verifying this developer install. Start or confirm the workflow once the install succeeds.");
  }
}

function workflowCardRecord(parent: Bot, subBotId: string) {
  return parent.lines().find(line => line.workflow?.subBotId === subBotId);
}

function workflowParent(host: Pick<FinishHost, "bots">, bot: Bot): Bot {
  const parent = host.bots.get(bot.profile.parent ?? "");
  if (!parent || parent.shuttingDown || bot.shuttingDown || host.bots.get(bot.id) !== bot) {
    throw new ContractError("not_found", "The workflow is no longer available.");
  }
  return parent;
}

function saveOutcome(host: WorkflowHost, bot: Bot, workflow: WorkflowRun, outcome: WorkflowSnapshot["outcome"], summary?: string): void {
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
  const notice = `Workflow ${JSON.stringify(botName(bot.profile.name))} ${outcome}.`;
  parent.appNotice(summary ? `${notice}\n\n${summary}` : notice, undefined, undefined, { sourceID: bot.id });
  parent.refresh();
  bot.refresh();
}

async function stopCoordinator(bot: Bot, responding?: Bot): Promise<void> {
  const members = [bot, ...bot.peers];
  await Promise.all(members.flatMap(member => [...member.queue].map(queued => member.stop(queued.id))));
  for (const member of members) {
    // The finish tool must return over the calling head before its turn can end normally.
    if (member === responding) continue;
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
  if (workflow.outcome === "stopped" && workflowAwaitingReview(workflow)) {
    throw new ContractError("conflict", "This workflow plan was cancelled.");
  }
  const parent = workflowParent(host, bot);
  checkCapacity(host.profiles, parent.id);
  const active = { startedAt: workflow.startedAt, lastActivityAt: Date.now(), review: workflow.review };
  updateProjectRow(host.options.dataDir, bot.id, { workflow: active });
  Object.assign(workflow, active);
  delete workflow.endedAt;
  delete workflow.outcome;
  const card = workflowCardRecord(parent, bot.id);
  if (card?.workflow) {
    // Older versions stored the summary only on the mutable card.
    if (card.workflow.summary) {
      const notice = parent.lines().findLast(line => line.role === "notice" && line.sourceID === bot.id);
      if (notice?.text === `Workflow ${JSON.stringify(botName(bot.profile.name))} completed.`) {
        notice.text += "\n\n" + card.workflow.summary;
        parent.changed(notice);
      }
    }
    card.workflow = { subBotId: bot.id, name: card.workflow.name };
    parent.changed(card);
  }
  bot.refresh();
  parent.refresh();
}

export async function failWorkflow(host: FinishHost, bot: Bot): Promise<void> {
  const workflow = bot.profile.workflow;
  if (workflow?.review?.state === "approved" && workflow.review.launch === "ready") return;
  if (!workflow || workflow.endedAt !== undefined || workflowEnding(workflow)) return;
  await drainWorkflow(workflow, async () => {
    workflowParent(host, bot);
    await stopCoordinator(bot);
    saveOutcome(host, bot, workflow, "failed");
  }, true, () => stopAdoptedWorkers(host, bot));
}

type CleanupHost = FinishHost & Readonly<Pick<Core, "closeSubBot" | "log">>;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SCAN_MS = 6 * 60 * 60 * 1000;

function expired(bot: Bot, now: number): boolean {
  const workflow = bot.profile.workflow;
  if (workflow?.endedAt === undefined) return false;
  const cutoff = now - RETENTION_MS;
  return Math.max(workflow.endedAt, workflow.lastActivityAt ?? workflow.endedAt) < cutoff &&
    !bot.lines().some(({ role, date }) => fromSwiftDate(date) >= cutoff &&
      (role === "user" || role === "bot" || role === "relay"));
}

/** A replaced store must also be left alone during startup, before Bot construction writes settings. */
export function safeWorkflowStore(data: string, id: string): boolean {
  if (!plainWorkflowId(id)) return false;
  try {
    return guardedDirectory(Layout.bot(data, id), Layout.bot(realpathSync.native(data), id)) !== "unsafe";
  } catch {
    return false;
  }
}

function plainWorkflowId(id: string): boolean {
  return PLAIN_ID.test(id) && !Object.hasOwn(Object.prototype, id);
}

async function removeWorkflow(host: CleanupHost, bot: Bot, workflow: WorkflowRun, automatic = false): Promise<void> {
  const id = bot.id;
  if (!plainWorkflowId(id)) {
    throw new ContractError("bad_request", "Invalid workflow ID.");
  }
  const parent = workflowParent(host, bot);
  const data = host.options.dataDir;
  const folder = parent.profile.folder;
  const locations = (dataRoot: string, projectRoot: string) => [
    Layout.bot(dataRoot, id), join(projectRoot, ".bot", "sub-bots", id), handoffFolder(projectRoot, id),
  ];
  const paths = locations(data, folder);
  let expected: string[];
  try {
    expected = locations(realpathSync.native(data), projectWorkspaceScope(folder, data).path);
  } catch {
    throw new ContractError("conflict", "Workflow cleanup needs its project workspace and app data directory.");
  }
  const checkedPaths = () => expected.filter((path, index) => {
    const state = guardedDirectory(paths[index]!, path);
    if (state === "unsafe") throw new ContractError("conflict", "A workflow directory is unsafe to delete.");
    return state === "present";
  });
  // Refuse before stopping or flushing anything to a redirected store.
  checkedPaths();
  await drainWorkflow(workflow, async () => {
    workflowParent(host, bot);
    if (automatic && !expired(bot, Date.now())) return;
    checkedPaths();
    const card = workflowCardRecord(parent, id);
    // Workflows completed before durable step snapshots still have their live final rows.
    if (card?.workflow && !card.workflow.snapshot && workflow.outcome && workflow.endedAt !== undefined) {
      card.workflow = { ...card.workflow, snapshot: {
        outcome: workflow.outcome, startedAt: workflow.startedAt, endedAt: workflow.endedAt, workers: workflowWorkers(bot.view().subagentRows),
      } };
      parent.changed(card);
    }
    await host.closeSubBot(id);
    // Closing flushes the store. Revalidate every path before removing any of them.
    if (host.bots.has(id)) throw new ContractError("conflict", "The workflow is still open.");
    bot.store.retireExports?.();
    for (const path of checkedPaths()) rmSync(path, { recursive: true, force: true });
  }, false, () => stopAdoptedWorkers(host, bot));
}

const cleanupClocks = new WeakMap<CleanupHost, { timer: ReturnType<typeof setInterval>; pending?: Promise<void> }>();

export function startWorkflowCleanup(host: CleanupHost): void {
  const clock: NonNullable<ReturnType<typeof cleanupClocks.get>> = { timer: setInterval(scan, SCAN_MS) };
  cleanupClocks.set(host, clock);
  clock.timer.unref?.();
  scan();

  function scan() {
    if (clock.pending) return;
    const now = Date.now();
    const removals = [...host.bots.values()].flatMap(bot => {
      const workflow = bot.profile.workflow;
      if (!workflow || workflowEnding(workflow) || !expired(bot, now)) return [];
      return [removeWorkflow(host, bot, workflow, true).catch(() => host.log("Could not clean up an expired workflow."))];
    });
    if (removals.length) clock.pending = Promise.all(removals).then(() => { delete clock.pending; });
  }
}

export function stopWorkflowCleanup(host: CleanupHost): Promise<void> | undefined {
  const clock = cleanupClocks.get(host);
  if (!clock) return;
  clearInterval(clock.timer);
  cleanupClocks.delete(host);
  return clock.pending;
}

export async function controlWorkflow(
  host: CleanupHost & Pick<Core, "bot" | "agents">,
  cmd: Extract<Command, { type: "workflow.control" }>,
): Promise<ResultOf<"workflow.control">> {
  const parent = host.bot(cmd.botId);
  const bot = host.bots.get(cmd.subBotId);
  const workflow = bot?.profile.workflow;
  const card = bot && workflowCardRecord(parent, bot.id);
  if (!bot || !workflow || bot.profile.parent !== parent.id || !card?.workflow || parent.shuttingDown || bot.shuttingDown) {
    throw new ContractError("not_found", "That workflow is no longer available in this chat.");
  }
  const problem = bot.profile.problem;
  if (problem) throw new ContractError("conflict", problem);
  if (workflowEnding(workflow)) throw new ContractError("conflict", "This workflow is ending.");
  if (cmd.action === "begin") {
    beginWorkflow(host, bot, workflow, cmd.planId);
  } else if (cmd.action === "reconcile") {
    const review = workflow.review;
    if (review?.state !== "approved" || review.launch !== "attempted" || review.plan.id !== cmd.planId) {
      throw new ContractError("conflict", "This Workflow start is no longer awaiting reconciliation.");
    }
    if (review.reconciled) return { ok: true };
    if (workflow.outcome === "stopped" || workflow.outcome === "completed" ||
      [bot, ...bot.peers].some(member => member.turn || member.queue.length)) {
      throw new ContractError("conflict", "Wait for the coordinator to stop working before confirming your review.");
    }
    for (const member of [bot, ...bot.peers]) member.progress.discardAutomaticRecovery();
    saveReview(host, bot, workflow, { ...review, reconciled: true });
  } else if (cmd.action === "remove") {
    if (workflow.endedAt === undefined) throw new ContractError("conflict", "Only an ended workflow can be removed.");
    await removeWorkflow(host, bot, workflow);
  } else if (cmd.action === "stop") {
    if (cmd.planId !== undefined && (!workflow.review || workflow.review.state === "planning" || workflow.review.plan.id !== cmd.planId)) {
      throw new ContractError("conflict", "This workflow plan is no longer current.");
    }
    if (workflow.endedAt === undefined) {
      await drainWorkflow(workflow, async () => {
        workflowParent(host, bot);
        await stopCoordinator(bot);
        saveOutcome(host, bot, workflow, "stopped");
      }, false, () => stopAdoptedWorkers(host, bot));
    }
  } else {
    if (workflow.outcome !== "failed") throw new ContractError("conflict", "This workflow coordinator has not failed.");
    bot.send("Continue the workflow from where you left off.");
  }
  return { ok: true };
}

function beginWorkflow(host: WorkflowHost, bot: Bot, workflow: WorkflowRun, planId?: string): void {
  const review = workflow.review;
  if (!planId || review?.state === "planning" || review?.plan.id !== planId) {
    throw new ContractError("conflict", "This workflow plan is no longer current.");
  }
  if (review.state === "approved" && review.launch !== "ready") return;
  if (workflow.endedAt !== undefined) throw new ContractError("conflict", "This workflow has ended.");
  const members = [bot, ...bot.peers];
  const turnId = `t-${planId}`;
  if (review.state === "approved" && members.some(member => member.turn?.id === turnId || member.queue.some(turn => turn.id === turnId))) {
    return;
  }
  if (members.some(member => member.turn || member.queue.length)) {
    throw new ContractError("conflict", "Wait for the coordinator to finish updating the plan.");
  }
  requireWorkflowInstallReady(host);
  if (review.state === "pending") saveReview(host, bot, workflow, { state: "approved", plan: review.plan, launch: "ready" });
  const words = "Start the confirmed workflow plan.";
  bot.group.presetUserLine({ id: planId, text: words, date: toSwiftDate() });
  const { done } = bot.group.startPresetTurn({
    ids: { userId: planId, turnId, messageId: requestKey(bot.id, planId, "start-reply") },
    words, userId: planId, origin: "user",
  });
  void done.then(status => {
    const current = workflow.review;
    if (status === "done" && current?.state === "approved" && current.plan.id === planId &&
      current.launch === "attempted" && workflow.endedAt === undefined && host.bots.get(bot.id) === bot && !bot.shuttingDown) {
      saveReview(host, bot, workflow, { ...current, launch: "settled" });
    }
  }).catch(error => bot.options.log(`Could not save Workflow start completion: ${(error as Error).message}`));
}

/** Claim once, immediately before the potentially effectful engine send. Never replay a claimed turn. */
export function claimWorkflowStart(host: WorkflowHost, caller: Bot, userId: string | null): void {
  const bot = caller.owner;
  const workflow = bot.profile.workflow;
  const review = workflow?.review;
  if (!workflow || review?.state !== "approved" || review.plan.id !== userId) return;
  workflowParent(host, bot);
  if (review.launch !== "ready" || workflow.endedAt !== undefined || workflowEnding(workflow)) {
    throw new Error("Workflow start may have reached the coordinator. Review its chat before continuing.");
  }
  requireWorkflowInstallReady(host);
  saveReview(host, bot, workflow, { ...review, launch: "attempted" });
}

function saveReview(host: WorkflowHost, bot: Bot, workflow: WorkflowRun, review: NonNullable<WorkflowRun["review"]>): void {
  updateProjectRow(host.options.dataDir, bot.id, { workflow: { ...workflow, review } });
  workflow.review = review;
  bot.refresh();
}

function liveCoordinatorTurn(caller: Bot) {
  const turn = caller.turn;
  return capabilitiesOf(caller.engine).appWorkers && turn?.open && turn.sent && caller.head?.running &&
    turn.head === caller.head && !turn.guest && !turn.plugin && turn.origin !== "tidy" ? turn : undefined;
}

function activeWorkflowTurn(caller: Bot) {
  const bot = caller.owner;
  const profile = bot.profile;
  const workflow = profile.workflow;
  const turn = liveCoordinatorTurn(caller);
  if (!profile.parent || !workflow || !turn) {
    throw new Error("The active workflow coordinator must call this tool.");
  }
  return { bot, workflow, turn };
}

export function proposeWorkflowPlan(host: WorkflowHost, caller: Bot, args: Record<string, unknown>): { planId: string } {
  const { bot, workflow, turn } = activeWorkflowTurn(caller);
  if (turn.origin !== "user" || !workflow.review || workflow.review.state === "approved" || workflow.endedAt !== undefined || workflowEnding(workflow)) {
    throw new Error("This workflow is not accepting plan revisions.");
  }
  workflowParent(host, bot);
  const parsed = WorkflowPlanArgs.safeParse(args);
  if (!Object.hasOwn(args, "steps") || !parsed.success) throw new Error("Supply valid workflow steps.");
  // Identical tool retries retain the same confirmation target.
  const review = workflow.review;
  if (review?.state === "pending" && JSON.stringify(review.plan.steps) === JSON.stringify(parsed.data.steps)) {
    return { planId: review.plan.id };
  }
  const plan = { id: randomUUID(), steps: parsed.data.steps };
  saveReview(host, bot, workflow, { state: "pending", plan });
  return { planId: plan.id };
}

export async function finishWorkflow(host: FinishHost, caller: Bot, args: Record<string, unknown>): Promise<{ finished: true }> {
  const { bot, workflow, turn } = activeWorkflowTurn(caller);
  if (workflowAwaitingReview(workflow)) throw new Error("Wait for the user to confirm the workflow plan.");
  const parsed = WorkflowFinishArgs.safeParse(args);
  if (!parsed.success || !Object.hasOwn(args, "summary") || Buffer.byteLength(JSON.stringify(parsed.data.summary)) > WORKFLOW_SUMMARY_BYTES) {
    throw new Error("Supply a summary that fits in 4 KB.");
  }
  const { summary } = parsed.data;
  if (turn.workflowFinish) {
    await turn.workflowFinish;
    return { finished: true };
  }
  if (workflow.endedAt !== undefined) return { finished: true };
  const checkTurn = () => {
    if (liveCoordinatorTurn(caller) !== turn || bot.shuttingDown || host.bots.get(bot.id) !== bot) {
      throw new Error("The workflow turn changed during worker cleanup.");
    }
  };
  turn.workflowFinish = drainWorkflow(workflow, async () => {
    checkTurn();
    await stopCoordinator(bot, caller);
    checkTurn();
    saveOutcome(host, bot, workflow, "completed", summary);
  }, false, () => stopAdoptedWorkers(host, bot));
  try {
    await turn.workflowFinish;
  } catch (error) {
    delete turn.workflowFinish;
    throw error;
  }
  return { finished: true };
}
