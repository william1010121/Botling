// The conclusion, what is unresolved, and the rows of how the ticket got there (merged tickets folded in them).
import type { Ticket } from "../../../plugin-sdk/tickets/store";
import type { PageInfo, PagePart } from "../../../plugin-sdk/tickets/page";
import type { Draft } from "./draft";
import { el } from "./dom";
import { askedQuestions } from "./qa";
import { type ReplyRef, type Viewing, chatJump, filedText, hasPath, ownRow, partDetail, pathRow, summary } from "./page";
import type { TicketRow } from "./views";

export function pathView(host: {
  top: HTMLElement;
  parts: HTMLElement;
  rows: HTMLElement;
  input: HTMLTextAreaElement;
  call(method: string, params: object): Promise<unknown>;
  disposed(): boolean;
  draw(): void;
  draft(): Draft;
  setDraft(data: Draft): void;
  resizeInput(): void;
  ownReport(ticket: TicketRow): Viewing | null;
  show(next: Viewing): void;
  jumpChat(to: ReplyRef): void;
}) {
  const { top, parts, rows, input, call, draw, draft, setDraft, resizeInput, ownReport, show, jumpChat } = host;
  const pathToggled = new Set<string>(), partTickets = new Map<string, Ticket | null>();

  function loadPart(ticket: TicketRow, part: PagePart, index: number) {
    const key = ticket.id + ":" + index + ":" + part.id;
    if (partTickets.has(key)) return partTickets.get(key);
    partTickets.set(key, undefined as unknown as Ticket | null);
    void call("part", { id: ticket.id, index }).then(found => {
      partTickets.set(key, found as Ticket | null);
      if (!host.disposed()) draw();
    }, () => { partTickets.delete(key); });
    return undefined;
  }

  /** The conclusion, what is unresolved and the rows of how the ticket got there. */
  function drawPath(ticket: TicketRow) {
    const page = ticket.page;
    if (!page) {
      top.replaceChildren();
      parts.replaceChildren();
      rows.hidden = false;
      return;
    }
    const opened = (key: string, byDefault: boolean) => pathToggled.has(ticket.id + ":" + key) !== byDefault;
    const flip = (key: string) => () => {
      const at = ticket.id + ":" + key;
      if (!pathToggled.delete(at)) pathToggled.add(at);
      draw();
    };
    const ownOpen = opened("own", !hasPath(page) || askedQuestions(ticket, page.made).some(question => !question.answer));
    const kept = ownReport(ticket);
    top.replaceChildren(...summary(ticket, page, words => { input.value = words; setDraft({ ...draft(), text: words }); resizeInput(); input.focus(); }),
      el("h2", "section-head", "怎麼走到這裡"),
      ...page.filed.map(filed => {
        const row = pathRow({ key: "filed:" + filed.reply, name: "之後收進來", text: filedText(filed, page.conclusion), report: null, fresh: true,
          expanded: false, toggle: () => jumpChat(filed) });
        row.lastElementChild!.replaceWith(chatJump(filed, jumpChat));
        return row;
      }),
      ownRow(ticket, page, ownOpen, flip("own"), hasPath(page) && kept ? () => show(kept) : null));
    rows.hidden = !ownOpen;
    parts.replaceChildren(...page.parts.flatMap((part, index) => {
      const key = "part:" + index, expanded = opened(key, false);
      const row = pathRow({ key, name: part.title, text: part.conclusion ?? "", expanded, toggle: flip(key),
        report: part.report ? () => show({ from: key, label: part.id + " " + part.title }) : null });
      row.title = part.id + " " + part.title + (part.conclusion ? "\n" + part.conclusion : "");
      return expanded ? [row, partDetail(part, loadPart(ticket, part, index), jumpChat)] : [row];
    }));
  }

  /** Merged tickets are read again after a merge or its undo. */
  return { draw: drawPath, forget: () => partTickets.clear() };
}
