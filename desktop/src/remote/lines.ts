// Remote v1 (docs/remote-v1.md): a chat line as a device sees it, which of its buttons a device may press, and the
// action a checked press becomes. Pure functions of the line; gateway.ts does the device, scope and journal checks.
import type { ChoiceView, MessageView, UploadRef } from "../contract";
import type { RemoteAction } from "./action";
import { approvalCard, approvalOpen } from "./approval";
import { remoteCards } from "./chat-cards";
import type { CallResult } from "./gateway";
import { remoteRenders } from "./render";
import { MAX_LINE_CHARS, type RemoteChoice, type RemoteError, type RemoteLine, type RemoteQuestion } from "./wire";

/** Longest question, option label and option detail a bot list carries. */
const QUESTION_CHARS = 400;
const LABEL_CHARS = 200;
/** What a waiting question's line adds to it: the question and its options, or that it is answered on the computer. */
export type Asked = { question: string; choices?: RemoteChoice[]; questions?: RemoteQuestion[]; answerable: boolean };

export const fail = (code: RemoteError["code"], message: string): CallResult => ({ ok: false, error: { code, message } });

/** The asking line's last paragraph: the question itself, after any context. */
function questionOf(text: string): string {
  const paragraphs = text.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
  return (paragraphs.at(-1) ?? "").slice(0, QUESTION_CHARS);
}

const shortChoice = (choice: ChoiceView): RemoteChoice => ({ label: choice.label.slice(0, LABEL_CHARS), detail: choice.detail ? choice.detail.slice(0, LABEL_CHARS) : null, recommended: choice.recommended });

/**
 * What a waiting question's line adds to it on a phone: an ordinary choice's options, or a single-choice question group,
 * answerable as `chat.choose` / `chat.answer` take them; an approval, a tool action, a multi-choice question, or more
 * options than those take, is answered on the computer.
 */
export function askedOf(line: MessageView): Asked {
  const question = questionOf(line.text);
  if (line.choices?.length) {
    if (line.approval || line.choices.some((choice) => choice.action !== null) || line.choices.length > 20) return { question, answerable: false };
    return { question, choices: line.choices.map(shortChoice), answerable: choiceOpen(line) };
  }
  if (line.questions?.length) {
    const fits = line.questions.length <= 5 && line.questions.every((item) => item.options.length <= 12);
    if (line.approval || line.questions.some((item) => item.multiple) || !fits) return { question, answerable: false };
    return { question, questions: line.questions.map((item) => ({ question: item.question.slice(0, QUESTION_CHARS), options: item.options.map(shortChoice) })), answerable: questionsOpen(line) };
  }
  return { question, answerable: !line.approval };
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

export function chooseRefusal(line: MessageView, index: number): CallResult | null {
  if (!line.choices?.length || line.approval || line.choices.some((choice) => choice.action !== null)) return fail("not_answerable", "This one is answered on the computer.");
  if (!choiceOpen(line)) return fail("already_answered", "This question was already answered.");
  if (index >= line.choices.length) return fail("bad_request", "No such option.");
  return null;
}

/** A tool approval's button: the card is whole and open, reads as the page showed it, and that button does what it said. */
export function approvalRefusal(line: MessageView, index: number, action: string, hash: string): CallResult | null {
  if (!line.approval) return fail("not_answerable", "This one is answered on the computer.");
  if (!approvalOpen(line)) return fail("already_answered", "This question was already answered.");
  const card = approvalCard(line);
  if (!card) return fail("not_answerable", "This one is answered on the computer.");
  if (card.hash !== hash) return fail("changed", "That card changed; nothing was sent.");
  if (card.buttons[index]?.action !== action) return fail("bad_request", "No such option.");
  return null;
}

/** A question group takes `picks`; an ordinary choice takes words instead of a button (no `picks`). */
export function answerRefusal(line: MessageView, picks: Pick_[] | undefined): CallResult | null {
  if (picks === undefined) {
    if (!line.choices?.length || line.approval || line.choices.some((choice) => choice.action !== null)) return fail("not_answerable", "This one is answered on the computer.");
    return choiceOpen(line) ? null : fail("already_answered", "This question was already answered.");
  }
  if (!line.questions?.length || line.approval || line.questions.some((question) => question.multiple)) return fail("not_answerable", "This one is answered on the computer.");
  if (!questionsOpen(line)) return fail("already_answered", "These questions were already answered.");
  if (picks.length !== line.questions.length || picks.some((pick, i) => typeof pick === "number" && pick >= line.questions![i]!.options.length)) return fail("bad_request", "One option per question.");
  return null;
}

/** One question's pick: an option's index, or the user's own words. */
export type Pick_ = number | { other: string };
export type ActionOp = "chat.send" | "chat.choose" | "chat.answer" | "approval.answer" | "turn.stop";

/** The action of a checked call. */
export function actionFor(op: ActionOp, botId: string, args: Record<string, unknown>, uploads: UploadRef[] = []): RemoteAction {
  if (op === "chat.send") return { op, botId, text: args.text as string, ...(uploads.length ? { uploads } : {}) };
  if (op === "turn.stop") return { op, botId, turnId: args.turnId as string };
  const messageId = args.messageId as string;
  // botlingd takes an approval's pick as any other: what differs is what the gateway checks and how long it may wait.
  if (op === "chat.choose" || op === "approval.answer") return { op: "chat.choose", botId, messageId, index: args.index as number };
  const picks = args.picks as Pick_[] | undefined;
  if (!picks) return { op, botId, messageId, text: args.text as string };
  const others = picks.map((pick) => typeof pick === "number" ? null : pick.other);
  return { op, botId, messageId, picks: picks.map((pick) => typeof pick === "number" ? [pick] : []), ...(others.some((other) => other !== null) ? { others } : {}) };
}

export function remoteLine(message: MessageView): RemoteLine {
  // A relay line (a worker's note, work handed over) is drawn apart from the bot's replies, as on the computer.
  const role = message.role === "user" || message.role === "error" || message.role === "bot" || message.role === "relay" ? message.role : "notice";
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
  if (message.approval) {
    const card = approvalCard(message);
    if (card) {
      line.approval = card;
      line.answerable = approvalOpen(message);
      line.chosen = message.chosen ?? null;
      if (message.answer) line.closed = message.answer.slice(0, LABEL_CHARS);
    } else if (approvalOpen(message)) line.approvalCut = true;
    if (message.approval.expires === null && approvalOpen(message)) line.lasts = true;
  }
  if (message.attachments?.length) line.attachments = message.attachments.slice(0, 8).map((file) => ({ name: file.name.slice(0, 200), kind: file.kind }));
  const renders = remoteRenders(message);
  if (renders) line.renders = renders;
  const cards = remoteCards(message, line.text.length);
  if (cards) line.cards = cards;
  const tools = message.steps?.filter((step) => step.kind !== "text").length;
  if (tools) line.work = tools;
  return line;
}
