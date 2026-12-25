// What `BotWorkers` borrows from `Bot`: one forwarder per name, shared by the parts of BotWorkers (subagent-items.ts, worker-waits.ts, workers.ts).
import type { Event } from "../../contract";
import type { ApprovalAnswerer } from "../agent-registry";
import type { StreamItem } from "../agent/stream";
import type { HeadItem } from "../agent/codex";
import type { BackgroundKind } from "../background-tasks";
import type { Bot } from "../bot";
import type { ComponentsContext } from "../components/service";
import type { Engine } from "../heads";
import type { BotPrompts } from "../prompts";
import type { BotStore } from "../store/bot-store";
import type { ChatRecord } from "../store/records";
import type { SubagentHistory } from "../store/subagent-store";
import type { SubagentBook, SubagentRecord } from "../subagents";
import type { RequestEvent } from "../token-speed";
import type { BotContext } from "./context";
import type { AgentHead, BotOptions, SessionStart, Turn } from "./types";

export abstract class BotWorkerBridge {
  protected abstract readonly host: Bot;
  protected abstract readonly ctx: BotContext;

  protected get options(): BotOptions { return this.ctx.options; }
  protected get store(): BotStore { return this.ctx.store; }
  protected get engine(): Engine { return this.ctx.engine; }
  protected get subagents(): SubagentBook { return this.ctx.subagents; }
  protected get owner(): Bot { return this.ctx.owner; }
  protected get members(): Bot[] { return this.ctx.members; }
  protected get id() { return this.ctx.id; }
  protected get profile() { return this.ctx.profile; }
  protected log(line: string) { this.ctx.log(line); }
  protected emit(event: Event) { this.host.emit(event); }

  protected get records() { return this.host.records; }
  protected get headsSettings() { return this.host.headsSettings; }
  protected get problem() { return this.host.problem; }
  protected get head() { return this.host.head; }
  protected get outage() { return this.host.outage; }
  protected get tidying() { return this.host.tidying; }
  protected get turn() { return this.host.turn; }
  protected get queue() { return this.host.queue; }
  protected get approvals() { return this.host.approvals; }
  protected get session() { return this.host.session; }
  protected get shuttingDown() { return this.host.shuttingDown; }
  protected get turns() { return this.host.turns; }
  protected get swapHold() { return this.host.swapHold; }
  protected get speaker() { return this.host.views.speaker; }
  protected get commandFolder() { return this.host.commandFolder; }
  protected get context(): ComponentsContext | null { return this.host.cards.context; }
  protected get inHeadSubagents() { return this.host.tasks.inHeadSubagents; }
  /** The words name what the restart waits for: the chips of workers in a process of their own are not it. */
  protected get backgroundWorkRunning() { return this.host.tasks.headBackgroundWorkRunning; }
  protected persist(soon = false) { this.host.persist(soon); }
  protected messageView(record: ChatRecord) { return this.host.messageView(record); }
  protected changed(record: ChatRecord) { this.host.changed(record); }
  protected updated() { this.host.updated(); }
  protected rowsChanged(force = false) { this.host.subagentRowBook.rowsChanged(force); }
  protected saveSubagents(progress = false, changed?: SubagentRecord) { this.host.saveSubagents(progress, changed); }
  protected subagentHistory(subagent: SubagentRecord): SubagentHistory { return this.host.views.subagentHistory(subagent); }
  protected routeWorkerApproval(head: ApprovalAnswerer, item: Extract<StreamItem, { kind: "permission" }>) { return this.host.routeWorkerApproval(head, item); }
  protected prompts(): BotPrompts { return this.host.prompts(); }
  protected sessionStart(resume: boolean, prompts: BotPrompts): SessionStart { return this.host.headRun.sessionStart(resume, prompts); }
  protected emitSteps(turn: Turn) { this.host.emitSteps(turn); }
  protected recordOutage(arg: Parameters<Bot["progress"]["recordOutage"]>[0]) { this.host.progress.recordOutage(arg); }
  protected addBackgroundTask(id: string, kind: BackgroundKind, title: string) { this.host.addBackgroundTask(id, kind, title); }
  protected endSubagentTasks(ownerId: string) { this.host.tasks.endSubagentTasks(ownerId); }
  protected endBackground(id: string, status: string, summary: string | null) { this.host.endBackground(id, status, summary); }
  protected checkSettingsHold() { this.host.checkSettingsHold(); }
  protected noteProgressOf(item: HeadItem) { this.host.progress.noteProgressOf(item); }
  protected noteRequest(event: RequestEvent) { this.host.views.noteRequest(event); }
  protected scheduleIdle() { this.host.headRun.scheduleIdle(); }
  protected ownComponents() { return this.host.cards.ownComponents(); }
  protected ask(head: AgentHead, item: Extract<StreamItem, { kind: "permission" }>, turn: Turn | null) { this.host.ask(head, item, turn); }
  protected noteToolCall(item: Extract<StreamItem, { kind: "toolUse" }>) { this.host.questions.noteToolCall(item); }
  protected showDenial(denial: Extract<StreamItem, { kind: "permissionDenied" }>) { this.host.questions.showDenial(denial); }
  protected settle(id: string, answer: string, deny: boolean) { this.host.settle(id, answer, deny); }
}
