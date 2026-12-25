// The one text box: at the bottom for a new ticket, in the ask box under the questions while a ticket is open.
import type { Origin, Ticket } from "../../../plugin-sdk/tickets/store";
import { TEXT_LIMIT, TYPES, sectionLabel } from "../../../plugin-sdk/tickets/model";
import type { Draft } from "./draft";
import { button, el, gap, heading, icon, svgIcon } from "./dom";
import { questionsOf } from "./qa";
import type { TicketRow } from "./views";

export function composeBox(host: {
  current(): TicketRow | undefined;
  busy(): boolean;
  draft(): Draft;
  setDraft(data: Draft): void;
  fork(origin: Origin | null): void;
  submit(sub: boolean): Promise<void> | void;
  option(label: string, checked: boolean, select: () => void): HTMLButtonElement;
  picker(key: string, label: string, value: string, items: () => HTMLElement[]): HTMLElement;
}) {
  const { current, draft, setDraft, fork, submit, option, picker } = host;

  // The panel sandbox blocks native form submission. Buttons and Enter share handlers.
  const composer = el("div"), form = el("div", "composer"), status = el("div"), tools = el("div", "tools");
  composer.id = "composer-slot";
  status.id = "notice";
  status.setAttribute("role", "status");
  // One text box: at the bottom for a new ticket, in the ask box under the questions while a ticket is open.
  const input = el("textarea");
  input.rows = 1;
  input.maxLength = TEXT_LIMIT;
  const send = button("", () => void submit(false), "send");
  send.append(svgIcon("arrowUp", 17));
  send.setAttribute("aria-label", "送出工單");
  const ask = el("div", "ask"), acts = el("span", "acts"), forkTag = el("div", "forktag");
  const again = button("再問", () => void submit(false), "abtn");
  again.prepend(svgIcon("arrowUp", 14));
  const branch = button("開子工單", () => void submit(true), "abtn");
  branch.prepend(svgIcon("fork", 14));
  acts.append(again, branch);
  ask.append(acts, forkTag);
  form.append(input, tools);
  composer.append(form, ask);

  function resizeInput() {
    input.style.height = "auto";
    if (input.scrollHeight) input.style.height = input.scrollHeight + "px";
    const busy = host.busy();
    input.readOnly = busy;
    send.disabled = again.disabled = branch.disabled = busy || !input.value.trim();
  }

  function forkWords(ticket: Ticket, origin: Origin) {
    if ("q" in origin) return { label: "Q" + origin.q, text: questionsOf(ticket)[origin.q - 1]?.text ?? "" };
    return { label: sectionLabel(origin.section), text: ticket.sections.find(row => row.id === origin.section)?.title ?? "" };
  }

  function drawComposer() {
    const data = draft(), ticket = current();
    // Moving the box drops its focus, so it moves only when the page changes between a ticket and a new one.
    const home = ticket ? ask : form;
    if (input.parentElement !== home) home.prepend(input);
    ask.hidden = !ticket;
    form.hidden = !!ticket;
    tools.replaceChildren();
    if (ticket) {
      const origin = data.fork, words = origin && forkWords(ticket, origin);
      input.placeholder = words ? "子工單的問題（從 " + words.label + " 分出，會有自己的報告）…"
        : ticket.state === "已解" ? "再問一題會重新開啟這張工單…" : "在這張工單再問一題…";
      input.setAttribute("aria-label", words ? "子工單的問題" : "在 " + ticket.id + " 再問一題");
      again.className = words ? "abtn" : "abtn pri";
      branch.className = words ? "abtn pri" : "abtn";
      again.title = "在這張工單再問一題，答案寫進這份報告" + (words ? "" : "（Enter）");
      branch.title = "另開子工單：新方向，有自己的一份報告" + (words ? "（Enter）" : "");
      forkTag.hidden = !words;
      forkTag.replaceChildren();
      if (words) {
        forkTag.append(svgIcon("fork", 13), "從 " + words.label + " 分出");
        if (words.text) forkTag.append(el("span", "clip", "「" + words.text + "」"));
        forkTag.append(icon("xmark", "不從這裡分出", () => fork(null)));
      }
    } else {
      input.placeholder = "寫下研究問題…";
      input.setAttribute("aria-label", "工單原文");
      send.title = "開新工單 · Enter 送出，Shift + Enter 換行";
      tools.append(picker("type", "工單類型", data.type, () => [
        heading("工單類型"), ...TYPES.map(type => option(type, type === data.type, () => {
          if (host.busy()) return;
          setDraft({ ...draft(), type });
          drawComposer();
          input.focus();
        })),
      ]), gap(), send);
    }
    resizeInput();
  }

  return { composer, status, input, resize: resizeInput, draw: drawComposer };
}
