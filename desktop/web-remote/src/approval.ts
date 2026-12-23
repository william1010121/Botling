// Remote v1 page (docs/remote-v1.md): a tool approval card, shown whole and answered here. The host sends this view only
// for a card nothing was cut from, and takes a button's pick only with the hash of what was shown.
import type { RemoteApproval } from "../../src/remote/wire";
import { h, svg, type Child } from "./dom";

export type ApprovalAction = RemoteApproval["buttons"][number]["action"];

/** Control and format characters (bidi overrides, zero widths) and line separators: shown by their code, never acted on. */
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** Text as nodes, every character that would not show (or would reorder what shows) written out as U+XXXX. */
export function visible(text: string): Node[] {
  const nodes: Node[] = [];
  let from = 0;
  for (const match of text.matchAll(HIDDEN)) {
    if (match.index > from) nodes.push(document.createTextNode(text.slice(from, match.index)));
    nodes.push(h("span", { class: "ctl" }, `U+${match[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`));
    from = match.index + match[0].length;
  }
  if (from < text.length) nodes.push(document.createTextNode(text.slice(from)));
  return nodes;
}

const WORDS = {
  zh: {
    asking: "等你批准", answered: "已回答", over: "已不在等待回答", worker: (name: string) => ["worker「", name, "」"], subagent: (name: string) => ["subagent「", name, "」"],
    wants: "想執行", blocked: "被 auto mode 擋下", deny: "拒絕", myself: "我自己執行", once: "允許一次",
    always: { "Always allow this command": "永遠允許這個指令", "Always allow editing this file": "永遠允許編輯這個檔案", "Always allow this site": "永遠允許這個網站" } as Record<string, string>,
    alwaysTool: (tool: string) => `永遠允許 ${tool}`, fromNow: (name: string) => `之後 ${name} 都自動允許`,
    sending: "送出中…", sent: (label: string) => `已送出 · ${label}`, unconfirmed: "已送出、尚未確認", offline: "目前離線，連上後才能按",
    notShown: "這裡看不到它要做的全部內容：請在電腦上回答",
  },
  en: {
    asking: "Waiting for approval", answered: "Answered", over: "No longer waiting", worker: (name: string) => ["Worker “", name, "”"], subagent: (name: string) => ["Subagent “", name, "”"],
    wants: "wants to run", blocked: "blocked by auto mode", deny: "Don't allow", myself: "I'll run it myself", once: "Allow once",
    always: {} as Record<string, string>, alwaysTool: (tool: string) => `Always allow ${tool}`, fromNow: (name: string) => `For ${name}, from now on`,
    sending: "Sending…", sent: (label: string) => `Sent · ${label}`, unconfirmed: "Sent, not confirmed yet", offline: "Offline: answer once connected",
    notShown: "Not all it would do is shown here: answer it on the computer",
  },
};

const ICONS = {
  shield: "M12 3.5 5 6v6c0 4.2 3 7.3 7 8.5 4-1.2 7-4.3 7-8.5V6z",
  check: "m5 12.5 4.5 4.5L19 7.5",
};

/** For a card the host gives no view of: something was cut from it, or it does not hold all that would run. */
export const approvalNotShown = (zh: boolean): string => WORDS[zh ? "zh" : "en"].notShown;

export interface ApprovalCardState {
  zh: boolean;
  bot: string;
  /** Still waiting for an answer, as far as the chat read last says. */
  open: boolean;
  /** Connected, and this chat was read over this connection. */
  live: boolean;
  /** This page's tap is on its way. */
  busy: boolean;
  /** A tap of this device's went out and its answer is not known yet. */
  unconfirmed: boolean;
  /** The button this page sent, once the host took it. */
  sent: number | null;
  /** How the card was closed, as the host reads it. */
  chosen: number | null;
  closed: string | null;
  /** Said under a card that is not answerable here and that nobody answered. */
  elsewhere?: string;
  /** Not answerable here, and the host no longer has it waiting. */
  over?: boolean;
  pick(index: number): void;
}

/** What a button is called, in the page's language (the card's own words are English). */
function label(card: RemoteApproval, index: number, state: ApprovalCardState): string {
  const words = WORDS[state.zh ? "zh" : "en"];
  const button = card.buttons[index]!;
  if (button.action === "allowOnce") return words.once;
  if (button.action === "deny") return button.label === "I'll run it myself" ? words.myself : words.deny;
  const tool = /^Always allow (.+)$/.exec(button.label)?.[1];
  return words.always[button.label] ?? (tool ? words.alwaysTool(tool) : button.label);
}

export function approvalView(card: RemoteApproval, state: ApprovalCardState): HTMLElement {
  const words = WORDS[state.zh ? "zh" : "en"];
  const open = state.open && state.sent === null;
  const unanswered = !open && state.elsewhere !== undefined && state.sent === null && state.chosen === null && state.closed === null;
  const off = !state.live || state.busy || state.unconfirmed;
  const button = (index: number, cls: string): HTMLButtonElement => {
    const entry = card.buttons[index]!;
    // What it covers is the card's own detail: under the button, so it is read before the tap.
    const detail = entry.action === "alwaysAllow" && entry.detail
      ? (entry.detail === `For ${state.bot}, from now on` ? words.fromNow(state.bot) : entry.detail) : null;
    return h("button", { class: `approval-btn ${cls}`, disabled: off, "data-action": entry.action, onclick: () => state.pick(index) },
      h("span", { class: "label" }, ...visible(label(card, index, state))), detail ? h("span", { class: "detail" }, ...visible(detail)) : null);
  };
  const who: Child[] = card.asker ? words[card.asker.kind](card.asker.name).flatMap((part) => visible(part)) : visible(state.bot);
  const body: Child[] = [
    h("div", { class: "approval-who" }, h("b", {}, ...who), ` ${card.blocked ? words.blocked : words.wants} `, h("code", {}, ...visible(card.tool))),
    h("pre", { class: "approval-command" }, ...visible(card.command)),
    card.note ? h("div", { class: "approval-note" }, ...visible(card.note)) : null,
  ];
  if (open) {
    const indexes = card.buttons.map((_, index) => index);
    // Once, or no, side by side; "always" apart, below them.
    const once = indexes.filter((index) => card.buttons[index]!.action !== "alwaysAllow")
      .sort((a, b) => Number(card.buttons[a]!.action === "allowOnce") - Number(card.buttons[b]!.action === "allowOnce"));
    const main = once.find((index) => card.buttons[index]!.action === "allowOnce") ?? once[0];
    // Without "allow once" the first button is the card's recommended one: on the right, as the main one is.
    if (main !== undefined && card.buttons[main]!.action !== "allowOnce") once.push(...once.splice(once.indexOf(main), 1));
    body.push(h("div", { class: "approval-row" }, ...once.map((index) => button(index, index === main ? "main" : ""))));
    const always = indexes.filter((index) => card.buttons[index]!.action === "alwaysAllow");
    if (always.length) body.push(h("div", { class: "approval-always" }, ...always.map((index) => button(index, "always"))));
    const note = state.busy ? words.sending : state.unconfirmed ? words.unconfirmed : state.live ? null : words.offline;
    if (note) body.push(h("div", { class: "approval-state" }, note));
  } else if (unanswered && !state.over) {
    body.push(h("div", { class: "elsewhere" }, state.elsewhere!));
  } else if (!unanswered) {
    const picked = state.sent ?? state.chosen;
    const said = picked !== null && card.buttons[picked] ? label(card, picked, state) : state.closed;
    body.push(h("div", { class: "sent" }, svg(ICONS.check, words.answered), ...(state.sent !== null && said ? [words.sent(said)] : visible(said ?? words.answered))));
  }
  return h("div", { class: `ic approval${open ? " open" : ""}` },
    h("div", { class: "ic-head" }, h("span", { class: "ico" }, svg(ICONS.shield, words.asking)), h("span", {}, unanswered && state.over ? words.over : open || unanswered ? words.asking : words.answered),
      h("span", { class: "spacer" }), h("span", { class: "state" }, ...visible(card.tool))),
    h("div", { class: "ic-body" }, ...body));
}
