import type { Bot, Status } from "../bot";
import type { CallInRelay } from "../call-in-work";
import type { ChatRecord } from "../store/records";

type CallInHost = Readonly<Pick<Bot, "id" | "options" | "workers" | "peers" | "turn" | "queue" | "deferred" | "log">>;

export function deliverCallInFollowUp(bot: CallInHost, relay: CallInRelay, status: Status, record: ChatRecord | null, error?: string) {
  try {
    const visible = !!(record?.text.trim() || record?.choices?.length || record?.questions?.length || record?.displays?.length);
    const end = { status: status === "done" ? "done" as const : status === "stopped" ? "stopped" as const : "failed" as const, visible, error };
    const replyId = relay.by ? undefined : relay.requestId?.replace(/^t-/, "").toUpperCase();
    bot.workers.callInWork.followUp(relay, end, (outcome) => outcome.kind === "reply" && record
      ? bot.options.callInFollowUp?.(relay.caller, relay.asked, record, relay.by, replyId) === true
      : outcome.kind === "noReply" && bot.options.callInFollowUpMissed?.(relay.caller, relay.asked, outcome.why, relay.by, replyId) === true);
  } catch (error) { bot.log(`call-in follow-up failed: ${(error as Error).message}`); }
}

export function stopCallInWorker(bot: CallInHost, workerId: string) {
  const relay = bot.workers.callInWork.relay(workerId, "report");
  if (relay && !relay.by && !relay.reportTurn) deliverCallInFollowUp(bot, relay, "failed", null, "its worker was stopped");
}

export function recoverCallInReports(bot: CallInHost) {
  const turns = [bot, ...bot.peers].flatMap((head) => [head.turn, head.deferred, ...head.queue]);
  for (const relay of bot.workers.callInWork.pendingReports()) {
    if (turns.some((turn) => turn?.relayTo?.reportTurn === relay.reportTurn)) continue;
    deliverCallInFollowUp(bot, relay, "failed", null, "the app restarted before its report turn finished");
  }
}
