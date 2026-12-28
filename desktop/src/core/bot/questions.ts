// BotQuestions (M7-S44): the questions a bot puts to the user and what answers them: tool approvals (the card, its timer,
// "Allow once / Always allow / Don't allow", the closing of one nobody answered), the calls auto mode blocked and their
// "allow" rules, a worker's approval routed to its owner, and the user's pick (`choose`) or words (`answer`,
// `answerQuestions`) on any question line. It owns the approvals and the rules the user has given; every other name its
// bodies read is borrowed from the shared BotContext (the bridge block below: `options`, `store`, `owner`, `peers`,
// `profile`, `sharesChat` ...) or from the `Bot` it belongs to through `QuestionsHost`.
// `log` and `tellHead` go to the bot on purpose: tests replace both on an instance
// (`Object.assign(fake, { log, tellHead })`, `vi.spyOn(bot, "tellHead")`), and `tellHead` stays in `Bot`.
// `add` keeps its one forwarder: a test calls `bot.questions.add(...)`.
import { allowedAutoMode, allowedCodex, allowedCodexWorker, allowedForSubagent, autoModeAgain, autoModeDenied, deniedCodex, deniedWithWords } from "../prompt-arch/notes";
import { answerLabel } from "../attachments";
import { type ApprovalAnswerer, type WorkerApproval } from "../agent-registry";
import { ContractError, type ResultOf } from "../../contract";
import { type StreamItem } from "../agent/stream";
import { answerMessage, savedQuestions, validPicks, type QuestionPick } from "../questions";
import { alwaysAllows } from "../permission-rules";
import { removalCheck, sentBackWords, SentBack } from "../agent/safety-check";
import { isOpenQuestion, newId, swiftDateISO, toSwiftDate, type ChatRecord, type ChoiceRecord } from "../store/records";
import { RECENT_TOOL_CALLS, NO_LONGER_NEEDED, NO_ANSWER, NEVER_ALWAYS, type AgentHead, type Turn, type Approval } from "./types";
import { isReviewRefusal, isRule, allowRule, permissionText, approvalSummary } from "./view-functions";
import { ENGINES, type Engine } from "../heads";
import type { SubagentBook } from "../subagents";
import type { BotStore } from "../store/bot-store";
import type { Bot } from "../bot";
import type { BotContext } from "./context";
import type { BotOptions, Denial } from "./types";

/** The Bot members used by approvals and answers, including their chat, worker and delivery paths. */
export type QuestionsHost = Readonly<Pick<Bot,
  | "records" | "head" | "problem" | "turn" | "shuttingDown" | "commandFolder"
  | "appQuestions" | "appAnswers"
  | "log" | "add" | "changed" | "updated" | "line" | "send" | "tellHead"
>> & {
  readonly workers: Readonly<Pick<Bot["workers"], "hostFacts">>;
  readonly decisions: Readonly<Pick<Bot["decisions"], "resolveDecision">>;
};

export class BotQuestions {
  constructor(private readonly host: QuestionsHost, private readonly ctx: BotContext) {}

  // ---- Bridge: shared context (`ctx`) ----
  get options(): BotOptions { return this.ctx.options; }
  get store(): BotStore { return this.ctx.store; }
  get subagents(): SubagentBook { return this.ctx.subagents; }
  get owner(): Bot { return this.ctx.owner; }
  get members(): Bot[] { return this.ctx.members; }
  get peers(): Bot[] { return this.ctx.peers; }
  get profile() { return this.ctx.profile; }
  get engine(): Engine { return this.ctx.engine; }
  get sharesChat(): boolean { return this.ctx.sharesChat; }
  add(record: ChatRecord, opts?: { archive?: boolean }) { this.host.add(record, opts); }

  // ---- State this class owns (moved from `Bot`; `Bot` keeps an accessor for each) ----
  /** The tool approvals waiting for an answer, by message id. */
  approvals = new Map<string, Approval>();
  /** Tools and rules allowed for good (the bot's store); `Bot`'s constructor fills it. */
  alwaysAllowed: string[] = [];
  /**
   * "Always allow" given on a head that is not the primary, for that head's engine only. Kept on the primary (the one
   * read at start), in its `headAlwaysAllowed`; `alwaysAllowed` is every head's.
   */
  headAllowed: Partial<Record<Engine, string[]>> = {};
  /** Calls auto mode blocked that wait in the chat for your Allow, by message id (1.x's `denialAsks`). Nothing waits on them. */
  denialAsks = new Map<string, Denial>();
  /** Blocked calls allowed once: rules for this run of the app. */
  sessionRules: string[] = [];
  /** Rules given to claude while it runs, with the last call it had made then: a block of a call up to that one is no news. */
  rulesGivenAfter = new Map<string, string | null>();
  /** Recent tool calls by id, oldest first: to show and allow a blocked one. */
  toolCalls = new Map<string, { tool: string; detail: string; parent: string | null }>();
  /** Dangerous removals sent back without a card (`answerSafety`). */
  private sentBack = new SentBack();
  /** `permission_denied` frames waiting for their tool result; blocked calls already shown. */
  deniedFrames = new Map<string, { tool: string | null; reason: string }>();
  deniedCalls = new Set<string>();

  /** The entries that hold for this head now: every head's, and those given on its engine. */
  get inEffect(): string[] {
    return [...new Set([...this.alwaysAllowed, ...(this.owner.questions.headAllowed[this.engine] ?? [])])];
  }

  loadHeadAllowed() {
    const saved = this.store.loadSettings().headAlwaysAllowed as Record<string, unknown> | null | undefined;
    for (const engine of ENGINES) {
      const list = saved?.[engine];
      if (Array.isArray(list)) this.headAllowed[engine] = list.filter((entry): entry is string => typeof entry === "string");
    }
  }

  private allowAlways(entry: string) {
    if (!this.options.primary) {
      this.alwaysAllowed.push(entry);
      this.store.saveSetting("alwaysAllowed", this.alwaysAllowed);
      return;
    }
    const { headAllowed } = this.owner.questions;
    headAllowed[this.engine] = [...(headAllowed[this.engine] ?? []), entry];
    this.owner.store.saveSetting("headAlwaysAllowed", headAllowed);
  }

  // ---- Moved from `Bot` ----
  /** A worker another bot owns asks for an approval: the owner's chat shows the card (the host's own standing rules still answer what they cover). */
  routeWorkerApproval(head: ApprovalAnswerer, item: Extract<StreamItem, { kind: "permission" }>): boolean {
    const port = this.options.agents;
    if (!item.workerId || !port?.approval || isReviewRefusal(item.requestId) || !port.movedOut(this.engine).has(item.workerId)) return false;
    // Before the owner: a worker never waits on another bot for what needs no card.
    const safety = this.answerSafety(head, item, null);
    if (safety === "answered") return true;
    if (safety !== "card" && !item.noAlways && item.tool !== "Monitored command" && item.tool !== "Permissions" && alwaysAllows(this.inEffect, item, this.host.commandFolder)) {
      head.answer(item.requestId, true, item.input);
      return true;
    }
    return port.approval(this.host.workers.hostFacts(), item.workerId, item, head);
  }

  /** The owner's side: a card for a worker it owns that another bot runs; the pick goes back to that bot's `head`. */
  askForWorker(head: ApprovalAnswerer, item: WorkerApproval): void {
    if (this.options.primary) return this.options.primary.questions.askForWorker(head, item);
    // The hosting bot already decided about a safety check (`routeWorkerApproval`): what reaches the owner is a card.
    this.ask(head, { kind: "permission", ...item, fullPermission: false }, null);
  }

  /** A worker's approval was withdrawn: its card here (if any) is no longer needed. */
  settleWorkerApproval(requestId: string): void {
    if (this.options.primary) return this.options.primary.questions.settleWorkerApproval(requestId);
    for (const [id, approval] of [...this.approvals]) if (approval.lasting && approval.requestId === requestId) this.settle(id, NO_LONGER_NEEDED, false);
  }

  /** Its tool approvals waiting for you: the tool, what it would run, when it asked (oldest first). */
  pendingApprovals(): { tool: string; text: string; at: string | null }[] {
    const out: { tool: string; text: string; at: string | null; date: number }[] = [];
    for (const bot of this.members) {
      for (const [id, approval] of bot.approvals) {
        const record = this.owner.records.find((candidate) => candidate.id === id);
        out.push({ tool: approval.tool.slice(0, 200), text: record ? approvalSummary(record.text) : approval.tool.slice(0, 400), at: record ? swiftDateISO(record.date) : null, date: record?.date ?? Infinity });
      }
    }
    return out.sort((a, b) => a.date - b.date).slice(0, 20).map(({ tool, text, at }) => ({ tool, text, at }));
  }

  refuseIfClosed(): void {
    if (this.options.primary) return this.options.primary.questions.refuseIfClosed();
    if (this.host.problem) throw new ContractError("conflict", this.host.problem);
    if (this.profile.problem) throw new ContractError("conflict", this.profile.problem);
    if (this.host.shuttingDown) throw new ContractError("core_unavailable", "The core is shutting down.");
  }

  // ------------------------------------------------------------------------------------------
  // Approvals

  ask(head: ApprovalAnswerer, item: Extract<StreamItem, { kind: "permission" }>, turn: Turn | null) {
    if (isReviewRefusal(item.requestId)) return this.showReviewRefusal(head, item);
    const tidying = turn?.origin === "tidy" && !turn.guest;
    const safe = tidying ? null : this.answerSafety(head, item, turn);
    if (safe === "answered") return;
    // A bare tool name or a 1.x rule ("Bash(npm test)", "Edit(//…)", "WebFetch(domain:…)"): permission-rules.ts.
    if (safe !== "card" && !item.noAlways && item.tool !== "Monitored command" && item.tool !== "Permissions" && alwaysAllows(this.inEffect, item, this.host.commandFolder)) {
      head.answer(item.requestId, true, item.input);
      return;
    }
    // Tidying: nobody is reading this turn, and it only touches memory.md.
    if (tidying) {
      head.answer(item.requestId, false, item.input, "Not now: this turn only updates your memory file.");
      return;
    }
    const choices: ChoiceRecord[] = [{ label: "Allow once", recommended: true, action: "allowOnce" }];
    if (!NEVER_ALWAYS.has(item.tool) && !item.noAlways) choices.push({ label: `Always allow ${item.tool}`, detail: `For ${this.profile.name}, from now on`, recommended: false, action: "alwaysAllow" });
    choices.push({ label: "Don't allow", recommended: false, action: "deny" });
    // Claude Code asks this itself, bypass or not (an rm on a variable that may be empty, …): the card says so, or it reads as broken permissions.
    const safety = item.safetyCheck ? `\n\nClaude Code's own safety check asks about this even when permissions are bypassed: ${item.safetyCheck.replaceAll("\n", " ")}` : "";
    const record: ChatRecord = { id: newId(), role: "bot", text: permissionText(item.tool, item.summary) + safety, date: toSwiftDate(), choices, permissionTool: item.tool, engine: this.engine };
    const expires = Date.now() + this.options.approvalTimeoutMs;
    const timer = setTimeout(() => this.expire(record.id), this.options.approvalTimeoutMs);
    this.approvals.set(record.id, { lasting: !!item.workerId || item.requestId.startsWith("monitor:"), requestId: item.requestId, tool: item.tool, input: item.input, head, timer, expires });
    this.add(record);
    this.host.log(`asks to use ${item.tool}`);
    this.host.updated();
  }

  /**
   * Full permission: claude's removal check is answered here, with no card (agent/safety-check.ts).
   * "card": a command sent back already in this turn or run is asked again, so it is the user's to pick.
   */
  private answerSafety(head: ApprovalAnswerer, item: Extract<StreamItem, { kind: "permission" }>, turn: Turn | null): "answered" | "card" | null {
    if (!item.fullPermission || !item.safetyCheck || item.tool !== "Bash") return null;
    const check = removalCheck(item.safetyCheck);
    if (!check) return null;
    const why = item.safetyCheck.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 300);
    const who = item.workerId ? ` for worker ${item.workerId}` : "";
    if (check === "unread") {
      head.answer(item.requestId, true, item.input);
      this.host.log(`safety check${who}: allowed once without a card: ${why}`);
      return "answered";
    }
    // A worker's request id is `worker:<id>:<run>:<claude's id>`.
    const where = item.workerId ? { worker: item.workerId, run: item.requestId.split(":")[2] ?? "" } : turn ?? head;
    if (this.sentBack.again(where, String(item.input.command ?? ""))) return "card";
    head.answer(item.requestId, false, item.input, sentBackWords(item.safetyCheck));
    this.host.log(`safety check${who}: sent back without a card: ${why}`);
    return "answered";
  }

  /**
   * Codex's reviewer (auto mode) refused a call: the same card as a call Claude's auto mode blocked, with the
   * reviewer's reason. It waits past the turn (the head carries on without it); after the pick the head is told.
   */
  showReviewRefusal(head: ApprovalAnswerer, item: Extract<StreamItem, { kind: "permission" }>) {
    const reason = typeof item.input.reason === "string" && item.input.reason ? `\n\nReason: ${item.input.reason.replaceAll("\n", " ")}` : "";
    const worker = typeof item.input.worker === "string" ? item.input.worker : null;
    const lead = worker ? `Worker “${worker}”: auto mode blocked` : "Auto mode blocked";
    const text = permissionText(item.tool, item.summary).replace(/^Wants to use/, lead) + reason;
    const choices: ChoiceRecord[] = [
      { label: "Allow once", recommended: true, action: "allowOnce" },
      { label: "Don't allow", recommended: false, action: "deny" },
    ];
    const record: ChatRecord = { id: newId(), role: "bot", text, date: toSwiftDate(), choices, permissionTool: item.tool, engine: this.engine };
    const expires = Date.now() + this.options.approvalTimeoutMs;
    const timer = setTimeout(() => this.expire(record.id), this.options.approvalTimeoutMs);
    this.approvals.set(record.id, { lasting: true, requestId: item.requestId, tool: item.tool, input: { ...item.input, summary: item.summary }, head, timer, expires });
    this.add(record);
    this.host.log(`auto mode blocked ${item.tool}`);
    this.host.updated();
  }

  /** After the pick on a reviewer refusal: the Codex head hears it, so an allowed call is run again (on a turn the app reviews). */
  tellReviewOutcome(approval: Approval, allowed: boolean, words?: string) {
    if (!isReviewRefusal(approval.requestId)) return;
    const what = `\`${String(approval.input.summary ?? "")}\` (${approval.tool})`;
    const worker = typeof approval.input.worker === "string" ? approval.input.worker : null;
    const on = worker ? ` for your worker "${worker}"` : "";
    this.host.tellHead(allowed
      ? worker
        ? allowedCodexWorker(what, on)
        : allowedCodex(what)
      : deniedCodex(what, on, words));
  }

  // ------------------------------------------------------------------------------------------
  // Calls auto mode blocked (1.x's `showDenial` / `decideDenial`)

  noteToolCall(item: Extract<StreamItem, { kind: "toolUse" }>) {
    const value = item.tool === "Bash" ? item.input.command : item.tool === "WebFetch" ? item.input.url : item.input.file_path ?? item.input.notebook_path;
    this.toolCalls.delete(item.id);
    this.toolCalls.set(item.id, { tool: item.tool, detail: typeof value === "string" ? value : "", parent: item.parent });
    if (this.toolCalls.size > RECENT_TOOL_CALLS) this.toolCalls.delete(this.toolCalls.keys().next().value!);
  }

  /**
   * Takes back one "Always allow" entry from this head: its saved list and this run's rules of the same text.
   */
  forgetAlwaysAllowed(entry: string): void {
    const kept = this.alwaysAllowed.filter((candidate) => candidate !== entry);
    // Saved first: a save that fails leaves the entry in effect, and still listed.
    if (kept.length !== this.alwaysAllowed.length) {
      this.store.saveSetting("alwaysAllowed", kept);
      this.alwaysAllowed = kept;
    }
    // The primary also holds what was given on the other heads, made or not.
    if (Object.values(this.headAllowed).some((list) => list.includes(entry))) {
      const left = Object.fromEntries(Object.entries(this.headAllowed).map(([engine, list]) => [engine, list.filter((candidate) => candidate !== entry)]));
      this.store.saveSetting("headAlwaysAllowed", left);
      this.headAllowed = left;
    }
    this.sessionRules = this.sessionRules.filter((rule) => rule !== entry);
  }

  /** Rules for calls you allowed after auto mode blocked them: always, then this run's. */
  get allowRules(): string[] {
    const always = this.inEffect.filter(isRule);
    return [...always, ...this.sessionRules.filter((rule) => !always.includes(rule))];
  }

  /**
   * Auto mode's classifier refused a call: the same card as a tool question, for that very call and the
   * classifier's reason. Allowing it adds a rule that lets exactly that through, then tells claude to retry.
   */
  showDenial(denial: Extract<StreamItem, { kind: "permissionDenied" }>) {
    // The frame comes first; the tool result says whether it was a block.
    if (!denial.confirmed) {
      if (this.deniedFrames.size > 100) this.deniedFrames.clear();
      this.deniedFrames.set(denial.toolUseId, { tool: denial.tool, reason: denial.reason });
      return;
    }
    const frame = this.deniedFrames.get(denial.toolUseId);
    this.deniedFrames.delete(denial.toolUseId);
    const reasonText = frame?.reason || denial.reason;
    if (this.host.turn?.origin === "tidy" || this.deniedCalls.has(denial.toolUseId)) return;
    this.deniedCalls.add(denial.toolUseId);
    const call = this.toolCalls.get(denial.toolUseId);
    const tool = denial.tool ?? frame?.tool ?? call?.tool;
    if (!tool) return;
    const rule = allowRule(tool, call?.detail ?? "");
    if (!rule) return;
    const summary = call?.detail || tool;
    const allowedBefore = this.allowRules.includes(rule);
    // Allowed already, for a call made before claude had the rule: its retry is covered.
    if (allowedBefore && this.rulesGivenAfter.has(rule)) {
      const ids = [...this.toolCalls.keys()];
      const given = this.rulesGivenAfter.get(rule);
      const callIndex = ids.indexOf(denial.toolUseId);
      const givenIndex = given ? ids.indexOf(given) : -1;
      if (callIndex >= 0 && givenIndex >= 0 && callIndex <= givenIndex) return;
    }
    const always = tool === "Bash" ? "Always allow this command"
      : ["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(tool) ? "Always allow editing this file"
      : tool === "WebFetch" ? "Always allow this site" : `Always allow ${tool}`;
    const choices: ChoiceRecord[] = allowedBefore ? [
      { label: "I'll run it myself", recommended: true, action: "deny" },
      { label: "Don't allow", recommended: false, action: "deny" },
    ] : [
      { label: "Allow once", recommended: true, action: "allowOnce" },
      { label: always, detail: `For ${this.profile.name}, from now on`, recommended: false, action: "alwaysAllow" },
      { label: "Don't allow", recommended: false, action: "deny" },
    ];
    let reason = reasonText ? `\n\nReason: ${reasonText.replaceAll("\n", " ")}` : "";
    if (allowedBefore) reason += "\n\nYou already allowed this, but Claude Code blocked it again: it does not apply that allow to this command (made of several parts, or reaching outside the bot's folders, for example). Allowing it again would not help.";
    // A subagent's call: the card says which subagent asked.
    const agent = call?.parent ? this.subagents.get(call.parent) : undefined;
    const title = call?.parent ? (agent?.description || agent?.name || "Subagent") : null;
    const lead = title ? `Subagent “${title}”: auto mode blocked` : "Auto mode blocked";
    const text = permissionText(tool, summary).replace(/^Wants to use/, lead) + reason;
    const record: ChatRecord = { id: newId(), role: "bot", text, date: toSwiftDate(), choices, permissionTool: tool, engine: this.engine };
    const subagent = call?.parent ? `your subagent "${title}"${agent?.name ? ` (named \`${agent.name}\`)` : ""}` : null;
    this.denialAsks.set(record.id, { tool, summary, rule, subagent, allowedBefore });
    this.add(record);
    this.host.log(`auto mode blocked ${tool}`);
    this.host.updated();
  }

  /** Your pick on a blocked call: allowed, the rule goes to claude and it is told to retry; not, it is told so. */
  decideDenial(record: ChatRecord, index: number): boolean {
    const denial = this.denialAsks.get(record.id);
    const choice = record.choices?.[index];
    if (!denial || !choice) return false;
    this.denialAsks.delete(record.id);
    record.chosen = index;
    this.host.changed(record);
    const allowed = choice.action === "allowOnce" || choice.action === "alwaysAllow";
    const on = denial.subagent ? ` for ${denial.subagent}` : "";
    const what = `\`${denial.summary}\` (${denial.tool})`;
    this.host.log(`${denial.tool} blocked by auto mode: ${allowed ? (choice.action === "alwaysAllow" ? "always allowed" : "allowed once") : "not allowed"}`);
    if (denial.allowedBefore && index === 0) {
      this.host.tellHead(autoModeAgain(what, on));
    } else if (!allowed) {
      this.host.tellHead(autoModeDenied(what, on));
    } else {
      if (choice.action === "alwaysAllow") {
        if (!this.inEffect.includes(denial.rule)) this.allowAlways(denial.rule);
      } else if (!this.sessionRules.includes(denial.rule)) this.sessionRules.push(denial.rule);
      this.rulesGivenAfter.set(denial.rule, [...this.toolCalls.keys()].at(-1) ?? null);
      if (this.host.head?.running) this.host.head.allow(this.allowRules);
      this.host.tellHead(denial.subagent
        ? allowedForSubagent(what, denial.subagent)
        : allowedAutoMode(what));
    }
    this.host.updated();
    return true;
  }

  /** The coordinator turn ended/stopped; a monitor or managed worker may still be waiting. */
  settleTurnApprovals() {
    for (const [id, approval] of [...this.approvals]) if (!approval.lasting) this.settle(id, NO_LONGER_NEEDED, true);
  }

  /** Nobody answered in time: it counts as not allowed. */
  expire(id: string) {
    const approval = this.approvals.get(id);
    if (!approval) return;
    this.settle(id, NO_ANSWER, false);
    approval.head.answer(approval.requestId, false, approval.input, "The user did not answer in time; carry on without it, or ask again later.");
  }

  /** Closes an approval without the user's pick (`answer` says why); `deny` tells claude no. */
  settle(id: string, answer: string, deny: boolean) {
    const approval = this.approvals.get(id);
    if (!approval) return;
    clearTimeout(approval.timer);
    this.approvals.delete(id);
    if (deny && approval.head.running) approval.head.answer(approval.requestId, false, approval.input, "No longer needed.");
    const record = this.host.records.find((candidate) => candidate.id === id);
    if (record && isOpenQuestion(record)) {
      record.answer = answer;
      this.host.changed(record);
    }
    this.host.updated();
  }

  /** A button on a question: an approval's action, or a bot's own question answered with the pick's label (`Bot.choose`). */
  choose(messageId: string, index: number, notes?: string): ResultOf<"chat.choose"> {
    // A question group picked by index (a phone, a copy, an older page): that pick answers its first question, the rest are skipped.
    const group = this.host.line(messageId);
    if (group?.questions?.length && group.role === "bot" && !group.permissionTool && !this.host.appQuestions.has(messageId)) {
      return this.answer(messageId, "", [], group.questions.map((_, at): QuestionPick => (at === 0 ? { options: [index] } : { options: [], skipped: true })));
    }
    const resolved = this.host.decisions.resolveDecision(messageId, index, notes);
    if (resolved !== null) return { accepted: resolved };
    // A question the other head asked: its own to settle.
    const peer = this.peers.find(bot => bot.records.some(candidate => candidate.id === messageId));
    if (peer) return peer.choose(messageId, index, notes);
    const asked = this.host.appQuestions.get(messageId);
    if (asked) {
      const record = this.host.records.find((candidate) => candidate.id === messageId);
      if (!record || !isOpenQuestion(record) || !record.choices?.[index]) return { accepted: false };
      this.host.appQuestions.delete(messageId);
      this.host.appAnswers.delete(messageId);
      record.chosen = index;
      this.host.changed(record);
      asked(index);
      return { accepted: true };
    }
    const record = this.host.records.find((candidate) => candidate.id === messageId);
    if (!record?.choices?.length) throw new ContractError("not_found", "No such question.");
    const choice = record.choices[index];
    if (!choice) throw new ContractError("bad_request", "No such button.");
    if (!isOpenQuestion(record)) return { accepted: false };
    if (this.denialAsks.has(messageId)) return { accepted: this.decideDenial(record, index) };
    if (!record.permissionTool) {
      // A bot's own question: the pick goes to it as your next message, as a reply to the question.
      this.refuseIfClosed();
      record.chosen = index;
      const extra = notes?.trim();
      if (extra) record.answer = extra;
      this.host.changed(record);
      // With two heads, the pick goes to the head that asked.
      this.host.send(choice.label + (extra ? `\n\n${extra}` : ""), { replyTo: messageId, ...(this.sharesChat ? { to: this.engine } : {}) });
      return { accepted: true };
    }
    const approval = this.approvals.get(messageId);
    if (!approval) {
      record.answer = NO_LONGER_NEEDED;
      this.host.changed(record);
      return { accepted: false };
    }
    // What a pick means comes from its action, never its words: anything not an allow refuses.
    const allow = choice.action === "allowOnce" || choice.action === "alwaysAllow";
    const always = choice.action === "alwaysAllow" && !NEVER_ALWAYS.has(approval.tool);
    clearTimeout(approval.timer);
    this.approvals.delete(messageId);
    record.chosen = index;
    this.host.changed(record);
    approval.head.answer(approval.requestId, allow, approval.input, allow ? undefined : "The user did not allow it.");
    this.tellReviewOutcome(approval, allow);
    this.host.log(`${approval.tool}: ${allow ? (always ? "always allowed" : "allowed once") : "not allowed"}`);
    if (always && !this.inEffect.includes(approval.tool)) {
      this.allowAlways(approval.tool);
      // Other questions for the same tool are settled by "always".
      for (const [id, other] of [...this.approvals]) {
        if (other.tool !== approval.tool) continue;
        // Only a card that offers "Always" itself is settled by it, with its own button; another keeps waiting.
        const otherRecord = this.host.records.find((candidate) => candidate.id === id);
        const own = otherRecord?.choices?.findIndex((candidate) => candidate.action === "alwaysAllow") ?? -1;
        if (!otherRecord || own < 0) continue;
        clearTimeout(other.timer);
        this.approvals.delete(id);
        otherRecord.chosen = own;
        this.host.changed(otherRecord);
        other.head.answer(other.requestId, true, other.input);
      }
    }
    this.host.updated();
    return { accepted: true };
  }

  /** `Bot.answer`: the user answered a question in their own words instead of a button. */
  answer(messageId: string, text: string, files: string[] = [], picks?: QuestionPick[]): ResultOf<"chat.answer"> {
    if (picks) return this.answerQuestions(messageId, picks, files);
    const resolved = this.host.decisions.resolveDecision(messageId, null, answerLabel(text, files.length));
    if (resolved !== null) return { accepted: resolved };
    const peer = this.peers.find(bot => bot.records.some(candidate => candidate.id === messageId));
    if (peer) return peer.answer(messageId, text, files);
    const words = text.trim();
    // A copy of another bot's question: the words go to that bot's question (`Workspace.answer`).
    const copied = this.host.appAnswers.get(messageId);
    if (copied) {
      const record = this.host.records.find((candidate) => candidate.id === messageId);
      if (!record || !isOpenQuestion(record) || (!words && !files.length)) return { accepted: false };
      const accepted = copied(words, files);
      if (accepted) { this.host.appQuestions.delete(messageId); this.host.appAnswers.delete(messageId); }
      return { accepted };
    }
    const record = this.host.records.find((candidate) => candidate.id === messageId);
    // A component's answer on a line with no question: your words (and its pictures) go to the bot as a message (1.x).
    if (!record?.choices?.length && record?.displays?.length) {
      if (!words && !files.length) return { accepted: false };
      this.refuseIfClosed();
      this.host.send(words, { files });
      return { accepted: true };
    }
    if (!record?.choices?.length) throw new ContractError("not_found", "No such question.");
    const shown = answerLabel(words, files.length);
    if (!shown || !isOpenQuestion(record)) return { accepted: false };
    const denial = this.denialAsks.get(messageId);
    if (denial) {
      // Words instead of a button on a blocked call: not allowed, and claude hears what the user said.
      this.denialAsks.delete(messageId);
      record.answer = words;
      this.host.changed(record);
      this.host.tellHead(deniedWithWords(denial.summary, denial.tool, denial.subagent, shown));
      this.host.updated();
      return { accepted: true };
    }
    if (record.permissionTool) {
      // Words instead of a button: not allowed, and claude hears why.
      const approval = this.approvals.get(messageId);
      if (!approval) { record.answer = NO_LONGER_NEEDED; this.host.changed(record); return { accepted: false }; }
      clearTimeout(approval.timer);
      this.approvals.delete(messageId);
      record.answer = words;
      this.host.changed(record);
      approval.head.answer(approval.requestId, false, approval.input, `The user did not allow it and said: ${words}`);
      this.tellReviewOutcome(approval, false, words);
      this.host.updated();
      return { accepted: true };
    }
    this.refuseIfClosed();
    record.answer = shown;
    this.host.changed(record);
    this.host.send(words, { replyTo: messageId, files, ...(this.sharesChat ? { to: this.engine } : {}) });
    return { accepted: true };
  }

  /**
   * A question group answered together: the picks are checked against its questions, kept on the line, and the bot
   * gets one message listing each question and its answer (questions.ts), down the same road as words on a question.
   */
  answerQuestions(messageId: string, picks: QuestionPick[], files: string[]): ResultOf<"chat.answer"> {
    const record = this.host.line(messageId);
    const questions = savedQuestions(record?.questions);
    if (!record || !questions) throw new ContractError("not_found", "No such question.");
    const clean = validPicks(questions, picks);
    if (!clean) throw new ContractError("bad_request", "Those answers do not fit the questions.");
    if (!isOpenQuestion(record)) return { accepted: false };
    record.picks = clean;
    let result: ResultOf<"chat.answer"> = { accepted: false };
    try { result = this.answer(messageId, answerMessage(questions, clean), files); }
    finally { if (!result.accepted && isOpenQuestion(record)) delete record.picks; }
    return result;
  }
}
