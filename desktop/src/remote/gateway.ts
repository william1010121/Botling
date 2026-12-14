// Remote v1 (docs/remote-v1.md): what a paired device may do on this host, and nothing else. A fixed whitelist of
// operations (`REMOTE_OPS`), each answered from narrow copies of the contract views; this is not botlingd's session
// dispatch and never forwards a device's frame as a `cmd` or `req`. Every call re-reads the device record (revoked or
// expired: refused), checks the bot against the device's scope, and an action checks both again right before it goes
// to botlingd. Not here at all: stop, approvals (tool approvals and approval cards), files, settings, plugins, bots,
// shell, install, anything of the machine.
import type { BotView, ChoiceView, MessageView, WaitingView } from "../contract";
import { inScope, type DeviceRecord, type DeviceStore } from "./devices";
import type { Journal } from "./journal";
import {
  MAX_D_BYTES, MAX_LINE_CHARS, OpArgs, REMOTE_OPS, type ActionReceipt, type HostInfo, type RemoteBot, type RemoteChat, type RemoteChoice,
  type RemoteError, type RemoteLine, type RemoteOp, type RemoteWaiting,
} from "./wire";

/** What an action came to at botlingd: applied (with the reply line's id for a message), refused, or not known yet. */
export type DaemonOutcome =
  | { state: "done"; replyId?: string }
  | { state: "failed"; error: RemoteError }
  | { state: "pending"; slot: string };

/** The chat as botlingd's `chat.open` gives it (the fields this gateway reads). */
export interface DaemonChat {
  messages: MessageView[];
  running: { turnId: string; messageId: string } | null;
  live: Array<{ title: string }>;
  history?: { hasMore: boolean };
}

/** The gateway's only way to botlingd (daemon-port.ts over the local socket; a fake in unit tests). */
export interface DaemonPort {
  state(): "live" | "connecting" | "offline";
  bots(): Promise<BotView[]>;
  waiting(): Promise<WaitingView>;
  chat(botId: string): Promise<DaemonChat>;
  send(botId: string, text: string): Promise<DaemonOutcome>;
  choose(botId: string, messageId: string, index: number): Promise<DaemonOutcome>;
  answer(botId: string, messageId: string, picks: number[]): Promise<DaemonOutcome>;
  /** Called with a slot's final outcome once botlingd gives it (after a `pending`). */
  onOutcome(listener: (slot: string, outcome: Exclude<DaemonOutcome, { state: "pending" }>) => void): () => void;
  /** Called when something may have changed: bot ids, or null for the bot list. */
  onChange(listener: (bots: string[] | null) => void): () => void;
}

export type CallResult = { ok: true; result: unknown } | { ok: false; error: RemoteError };

const fail = (code: RemoteError["code"], message: string): CallResult => ({ ok: false, error: { code, message } });

export interface GatewayOptions {
  hostId: string;
  hostName: string;
  devices: Pick<DeviceStore, "current">;
  journal: Journal;
  daemon: DaemonPort;
  log?: (text: string) => void;
  /** Test hook: runs right before an action goes to botlingd (after every check but the last device check). */
  beforeDispatch?: () => void | Promise<void>;
}

export class RemoteGateway {
  private rev = 0;
  private readonly inflight = new Map<string, Promise<CallResult>>();
  private readonly lineLocks = new Map<string, string>();
  private readonly changeListeners = new Set<(rev: number, bots: string[] | null) => void>();

  constructor(private readonly options: GatewayOptions) {
    options.daemon.onChange((bots) => {
      this.rev++;
      for (const listener of this.changeListeners) listener(this.rev, bots);
    });
    options.daemon.onOutcome((slot, outcome) => {
      for (const entry of options.journal.pendingBySlot(slot)) {
        options.journal.update(entry.k, outcome.state === "done" ? { state: "done", ...(outcome.replyId ? { replyId: outcome.replyId } : {}) } : { state: "failed", error: outcome.error });
      }
    });
  }

  onChange(listener: (rev: number, bots: string[] | null) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** Whether this device may see this bot id now (for change notices). */
  async sees(deviceId: string, botId: string): Promise<boolean> {
    const device = this.options.devices.current(deviceId);
    if (!device) return false;
    return (await this.visibleBots(device)).some((bot) => bot.id === botId);
  }

  async call(deviceId: string, op: string, args: unknown): Promise<CallResult> {
    const device = this.options.devices.current(deviceId);
    if (!device) return fail("revoked", "This device is no longer paired with this host.");
    if (!(REMOTE_OPS as readonly string[]).includes(op)) return fail("forbidden", `${op.slice(0, 40)} is not available remotely.`);
    const parsed = OpArgs[op as RemoteOp].safeParse(args ?? {});
    if (!parsed.success) return fail("bad_request", `Bad arguments for ${op}.`);
    try {
      return await this.dispatch(device, op as RemoteOp, parsed.data as never);
    } catch (error) {
      this.options.log?.(`remote: ${op} failed: ${error instanceof Error ? error.message : String(error)}`);
      return fail("unavailable", "The Botling server did not answer.");
    }
  }

  private async dispatch(device: DeviceRecord, op: RemoteOp, args: Record<string, unknown>): Promise<CallResult> {
    switch (op) {
      case "host.info": {
        const info: HostInfo = { hostId: this.options.hostId, hostName: this.options.hostName, daemon: this.options.daemon.state(), rev: this.rev };
        return { ok: true, result: info };
      }
      case "bots.list": return { ok: true, result: await this.botsList(device) };
      case "chat.read": return this.chatRead(device, args.botId as string, (args.limit as number | undefined) ?? 40);
      case "receipt": return { ok: true, result: this.options.journal.receipt(`${device.id}:${args.key as string}`, args.key as string) };
      case "chat.send": case "chat.choose": case "chat.answer": return this.action(device, op, args);
    }
  }

  private async visibleBots(device: DeviceRecord): Promise<BotView[]> {
    return (await this.options.daemon.bots()).filter((bot) => !bot.ephemeral && inScope(device, bot));
  }

  private async botsList(device: DeviceRecord): Promise<{ hostId: string; rev: number; bots: RemoteBot[]; waiting: RemoteWaiting[] }> {
    const [bots, waiting] = await Promise.all([this.visibleBots(device), this.options.daemon.waiting().catch(() => ({ items: [], doing: {} }) as WaitingView)]);
    const ids = new Set(bots.map((bot) => bot.id));
    return {
      hostId: this.options.hostId, rev: this.rev,
      bots: bots.map((bot) => remoteBot(bot, waiting.doing[bot.id] ?? null)),
      waiting: waiting.items.filter((item) => ids.has(item.botId)).slice(0, 100).map((item) => ({
        botId: item.botId, messageId: item.messageId, text: item.text.slice(0, 400), at: item.at ?? null, answerable: item.messageId !== null,
      })),
    };
  }

  private async chatRead(device: DeviceRecord, botId: string, limit: number): Promise<CallResult> {
    if (!(await this.visibleBots(device)).some((bot) => bot.id === botId)) return fail("not_found", "No such bot on this host.");
    const chat = await this.options.daemon.chat(botId);
    const lines = chat.messages.filter((message) => message.role !== "divider").slice(-limit).map(remoteLine);
    const view: RemoteChat = {
      botId, lines, more: chat.history?.hasMore === true || chat.messages.length > lines.length,
      running: chat.running ? { turnId: chat.running.turnId, replyId: chat.running.messageId, steps: chat.live.slice(-3).map((step) => step.title.slice(0, 200)) } : null,
    };
    // Page by the real serialized size: drop the oldest lines until the answer fits one `d`.
    while (view.lines.length > 1 && Buffer.byteLength(JSON.stringify({ t: "res", id: "x".repeat(40), ok: true, result: view })) > MAX_D_BYTES - 1_024) {
      view.lines.shift();
      view.more = true;
    }
    return { ok: true, result: view };
  }

  private async action(device: DeviceRecord, op: "chat.send" | "chat.choose" | "chat.answer", args: Record<string, unknown>): Promise<CallResult> {
    const key = args.key as string;
    const k = `${device.id}:${key}`;
    const seen = this.options.journal.get(k);
    if (seen) return { ok: true, result: this.options.journal.receipt(k, key) };
    const running = this.inflight.get(k);
    if (running) return running;
    const work = this.runAction(device, op, args, k, key);
    this.inflight.set(k, work);
    try { return await work; } finally { this.inflight.delete(k); }
  }

  private async runAction(device: DeviceRecord, op: "chat.send" | "chat.choose" | "chat.answer", args: Record<string, unknown>, k: string, key: string): Promise<CallResult> {
    const botId = args.botId as string;
    const messageId = op === "chat.send" ? undefined : args.messageId as string;
    const lock = messageId ? `${botId}\u0000${messageId}` : null;
    if (lock) {
      const holder = this.lineLocks.get(lock);
      if ((holder && holder !== k) || this.options.journal.decisionOf(botId, messageId!, k)) return fail("already_answered", "This question was already answered.");
      this.lineLocks.set(lock, k);
    }
    try {
      if (!(await this.visibleBots(device)).some((bot) => bot.id === botId)) return fail("not_found", "No such bot on this host.");
      if (messageId) {
        const chat = await this.options.daemon.chat(botId);
        const line = chat.messages.find((message) => message.id === messageId);
        if (!line) return fail("not_found", "That question is not in the chat.");
        const refusal = op === "chat.choose" ? chooseRefusal(line, args.index as number) : answerRefusal(line, args.picks as number[]);
        if (refusal) return refusal;
      }
      await this.options.beforeDispatch?.();
      // The last moment: the device may have been revoked while the checks above awaited.
      if (!this.options.devices.current(device.id)) return fail("revoked", "This device is no longer paired with this host.");
      this.options.journal.begin({ k, op, botId, ...(messageId ? { messageId } : {}) });
      const outcome = op === "chat.send" ? await this.options.daemon.send(botId, args.text as string)
        : op === "chat.choose" ? await this.options.daemon.choose(botId, messageId!, args.index as number)
          : await this.options.daemon.answer(botId, messageId!, args.picks as number[]);
      if (outcome.state === "done") this.options.journal.update(k, { state: "done", ...(outcome.replyId ? { replyId: outcome.replyId } : {}) });
      else if (outcome.state === "failed") this.options.journal.update(k, { state: "failed", error: outcome.error });
      else this.options.journal.update(k, { slot: outcome.slot });
      const receipt: ActionReceipt = this.options.journal.receipt(k, key);
      return { ok: true, result: receipt };
    } finally {
      if (lock && this.lineLocks.get(lock) === k) this.lineLocks.delete(lock);
    }
  }
}

// ------------------------------------------------------------------------------------------------
// Narrow views.

function remoteBot(bot: BotView, doing: string | null): RemoteBot {
  return {
    id: bot.id, name: bot.name.slice(0, 200), role: bot.role, avatar: bot.avatar.slice(0, 40), parent: bot.parent ?? null,
    phase: bot.phase, working: bot.working, unread: bot.unread, problem: bot.problem ? bot.problem.slice(0, 400) : null,
    job: bot.job ? bot.job.slice(0, 400) : null, doing: doing ? doing.slice(0, 400) : null,
    workers: bot.subagentRows.slice(0, 30).map((row) => ({
      id: row.id.slice(0, 200), title: row.title.slice(0, 200), status: row.status, startedAt: row.startedAt, endedAt: row.endedAt,
      waiting: row.waitingOn ? row.waitingOn.title.slice(0, 200) : null,
    })),
  };
}

const plainChoice = (choice: ChoiceView): RemoteChoice => ({ label: choice.label, detail: choice.detail, recommended: choice.recommended });

/** A choice the device may answer: no approval, no tool action on any button, not answered, not set aside, not waiting. */
function choiceOpen(line: MessageView): boolean {
  return !!line.choices?.length && !line.approval && line.choices.every((choice) => choice.action === null)
    && (line.chosen ?? null) === null && !line.answer && !line.ignoredAt && !line.queued;
}

function questionsOpen(line: MessageView): boolean {
  return !!line.questions?.length && !line.approval && line.questions.every((question) => !question.multiple) && !line.picks?.length
    && !line.answer && !line.ignoredAt && !line.queued;
}

function chooseRefusal(line: MessageView, index: number): CallResult | null {
  if (!line.choices?.length || line.approval || line.choices.some((choice) => choice.action !== null)) return fail("not_answerable", "This one is answered on the computer.");
  if (!choiceOpen(line)) return fail("already_answered", "This question was already answered.");
  if (index >= line.choices.length) return fail("bad_request", "No such option.");
  return null;
}

function answerRefusal(line: MessageView, picks: number[]): CallResult | null {
  if (!line.questions?.length || line.approval || line.questions.some((question) => question.multiple)) return fail("not_answerable", "This one is answered on the computer.");
  if (!questionsOpen(line)) return fail("already_answered", "These questions were already answered.");
  if (picks.length !== line.questions.length || picks.some((pick, i) => pick >= line.questions![i]!.options.length)) return fail("bad_request", "One option per question.");
  return null;
}

function remoteLine(message: MessageView): RemoteLine {
  const role = message.role === "user" ? "user" : message.role === "error" ? "error" : message.role === "bot" || message.role === "relay" ? "bot" : "notice";
  const cut = message.text.length > MAX_LINE_CHARS;
  const line: RemoteLine = { id: message.id, role, text: cut ? message.text.slice(0, MAX_LINE_CHARS) : message.text, time: message.time, state: message.state ?? null, cut };
  if (message.choices?.length) {
    if (message.approval || message.choices.some((choice) => choice.action !== null)) line.elsewhere = true;
    else { line.choices = message.choices.map(plainChoice); line.chosen = message.chosen ?? null; line.answerable = choiceOpen(message); }
  } else if (message.questions?.length) {
    if (message.approval || message.questions.some((question) => question.multiple)) line.elsewhere = true;
    else {
      line.questions = message.questions.map((question) => ({ question: question.question, options: question.options.map(plainChoice) }));
      line.picked = message.picks?.length ? message.picks.map((pick) => pick.options[0] ?? -1) : null;
      line.answerable = questionsOpen(message);
    }
  } else if (message.approval) line.elsewhere = true;
  return line;
}
