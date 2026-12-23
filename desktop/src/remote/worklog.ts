// Remote v1 (docs/remote-v1.md): `work.read`, the steps of one reply or of one worker of a bot, for reading only: each
// step's kind, its short line as the computer shows it and how it went. Never what went into a tool or came out of it, a
// picture, or an id the page does not need. Only a bot in the device's scope; a reply only among the lines the device can
// read; a worker only one of that bot's own rows. The device and its scope are checked again after the reads. Steps can
// name files and commands: nothing of them is logged.
import type { BotView, MessageView, StepView } from "../contract";
import type { CallResult, DaemonPort } from "./gateway";
import { lineBefore } from "./older";
import { fitsOneFrame, MAX_LINE_CHARS, MAX_READ_LINES, type RemoteStep, type RemoteWork } from "./wire";

export interface WorkHost {
  daemon: Pick<DaemonPort, "chat" | "older" | "worker">;
  /** Null: this device may not see that bot. `still` asks the device record again, after the reads. */
  sees(botId: string): Promise<{ bot: BotView; still: () => "ok" | "revoked" | "gone" } | null>;
}

export interface WorkArgs {
  botId: string;
  /** Exactly one of the two: a reply's line, or a worker. */
  messageId?: string;
  workerId?: string;
  /** For a line further back than a read shows: the line after it (as `render.get`'s). */
  before?: string;
  /** The steps just before this one (none: the newest). */
  step?: string;
}

/** Steps in one answer. */
export const WORK_PAGE = 40;
const TITLE_CHARS = 300;
const WORDS_CHARS = 2_000;

const fail = (code: "not_found" | "revoked", message: string): CallResult => ({ ok: false, error: { code, message } });

function remoteStep(step: StepView, workers: ReadonlySet<string>): RemoteStep {
  const worker = step.kind === "subagent" && workers.has(step.id);
  return {
    id: step.id, kind: step.kind,
    title: step.title.slice(0, step.kind === "tool" || step.kind === "subagent" ? TITLE_CHARS : WORDS_CHARS),
    state: step.failed || step.status === "failed" ? "failed" : (step.status === "running" || (!step.status && !step.done)) ? "running" : "done",
    ...(worker ? { worker: true } : {}),
  };
}

/** The newest `WORK_PAGE` steps before `args.step`; null: that step is not among them. */
function page(all: StepView[], args: WorkArgs, workers: ReadonlySet<string>): { steps: RemoteStep[]; more: boolean } | null {
  // Words still waiting to reach a worker are not a step of it.
  const steps = all.filter((step) => !step.queued);
  const end = args.step === undefined ? steps.length : steps.findIndex((step) => step.id === args.step);
  if (end < 0) return null;
  const start = Math.max(0, end - WORK_PAGE);
  return { steps: steps.slice(start, end).map((step) => remoteStep(step, workers)), more: start > 0 };
}

export async function workRead(host: WorkHost, args: WorkArgs): Promise<CallResult> {
  const seen = await host.sees(args.botId);
  if (!seen) return fail("not_found", "No such bot on this host.");
  const workers = new Set(seen.bot.subagentRows.map((row) => row.id));
  let view: RemoteWork;
  if (args.workerId !== undefined) {
    // Only a worker of this bot's own rows: botlingd would also find one of a bot sharing its chat.
    if (!workers.has(args.workerId)) return fail("not_found", "No such worker of this bot.");
    const worker = await host.daemon.worker(args.botId, args.workerId);
    const read = worker && page(worker.steps, args, workers);
    if (!worker || !read) return fail("not_found", "That is no longer there.");
    view = {
      botId: args.botId, ...read, running: worker.status === "running",
      // What it was asked and what it handed back come with the newest page only.
      ...(args.step === undefined ? { task: worker.prompt.slice(0, WORDS_CHARS), report: worker.result?.slice(0, MAX_LINE_CHARS) ?? null } : {}),
    };
  } else {
    const chat = await host.daemon.chat(args.botId);
    const running = chat.running?.messageId === args.messageId;
    const line: MessageView | undefined = chat.messages.filter((message) => message.role !== "divider").slice(-MAX_READ_LINES).find((message) => message.id === args.messageId)
      ?? await lineBefore(host.daemon, args.botId, args.messageId!, args.before);
    // A reply just begun may have steps before its line holds any.
    if (!line && !running) return fail("not_found", "That line is not in the chat.");
    const read = page(running ? chat.live : line!.steps ?? [], args, workers);
    if (!read) return fail("not_found", "That is no longer there.");
    view = { botId: args.botId, ...read, running };
  }
  const now = seen.still();
  if (now === "revoked") return fail("revoked", "This device is no longer paired with this host.");
  if (now === "gone") return fail("not_found", "No such bot on this host.");
  while (view.steps.length > 1 && !fitsOneFrame(view)) {
    view.steps.shift();
    view.more = true;
  }
  return { ok: true, result: view };
}
