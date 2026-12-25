// An open ticket's header: its title and parent, the state, and the menus behind its title and ⋯.
import type { Ticket } from "../../../plugin-sdk/tickets/store";
import { TITLE_LIMIT, sectionLabel, shownTitle } from "../../../plugin-sdk/tickets/model";
import { isComposingEnter } from "../../../plugin-sdk/ime";
import { button, chatLabel, divider, el, gap, heading, icon, ident, separator, svgIcon } from "./dom";
import type { menus } from "./menu";
import { stateItems } from "./qa";
import { type ReplyRef, chatJump } from "./page";
import { type TicketRow, groupOf, titleOf, topicCounts } from "./views";

export function ticketHeader(host: {
  header: HTMLElement;
  menu: ReturnType<typeof menus>;
  tickets(): TicketRow[];
  option(label: string, checked: boolean, select: () => void): HTMLButtonElement;
  open(id: string): void;
  jumpChat(to: ReplyRef): void;
  solve(id: string): Promise<void> | void;
  reopen(id: string): Promise<void> | void;
  mergeIn(id: string, source: string): Promise<void> | void;
  changeTopic(id: string, topic: string): Promise<void> | void;
  changeTitle(id: string, title: string): Promise<void> | void;
}): (ticket: TicketRow) => void {
  const { header, menu, option, open, jumpChat, solve, reopen, mergeIn, changeTopic, changeTitle } = host;
  // The ⋯ menu shows the other tickets to merge in, rather than the type and topic.
  let merging = false;

  function topicEditor(ticket: Ticket) {
    const editor = el("div", "line topic-editor");
    const field = el("input");
    field.setAttribute("aria-label", "工單主題");
    field.value = ticket.topic;
    field.maxLength = 100;
    function save() {
      if (field.value.trim()) void changeTopic(ticket.id, field.value.trim());
      else field.focus();
    }
    field.onkeydown = event => {
      if (event.key === "Enter" && !isComposingEnter(event)) {
        event.preventDefault();
        save();
      }
    };
    editor.append(field, icon("check", "儲存主題", save), icon("xmark", "取消", menu.close));
    return [heading("變更 " + ticket.id + " 的主題"), editor, divider(),
      ...Array.from(topicCounts(host.tickets()).keys(), name => option(name, name === ticket.topic, () => void changeTopic(ticket.id, name)))];
  }

  /** The ticket's short title (the model's, or the question's words until it has one); the user's own replaces it for good. */
  function titleEditor(ticket: Ticket) {
    const editor = el("div", "line topic-editor");
    const field = el("input");
    field.setAttribute("aria-label", "工單標題");
    field.value = shownTitle(ticket).slice(0, TITLE_LIMIT);
    field.maxLength = TITLE_LIMIT;
    function save() {
      if (field.value.trim()) void changeTitle(ticket.id, field.value.trim());
      else field.focus();
    }
    field.onkeydown = event => {
      if (event.key === "Enter" && !isComposingEnter(event)) {
        event.preventDefault();
        save();
      }
    };
    editor.append(field, icon("check", "儲存標題", save), icon("xmark", "取消", menu.close));
    return [heading("變更 " + ticket.id + " 的標題"), editor, el("p", "caption", "原本的問題：" + (ticket.text.length > 200 ? ticket.text.slice(0, 200) + "…" : ticket.text))];
  }

  /** ⋯: the type, the topic, and (a list of its own) taking another ticket into this one. */
  function moreItems(ticket: TicketRow, pickMerge: () => void) {
    if (!merging) {
      const merge = button("把另一張工單併進來", pickMerge, "topic-choice merge-in");
      return [heading("類型 · " + ticket.type), ...topicEditor(ticket), divider(), merge];
    }
    return [heading("併進 " + ticket.id), ...host.tickets().filter(row => row.id !== ticket.id && row.parentId !== ticket.id).map(row => {
      const item = button("", () => { menu.close(); void mergeIn(ticket.id, row.id); }, "topic-choice merge-in");
      item.append(ident(row), el("span", "clip", titleOf(row)));
      item.title = row.id + " 併進 " + ticket.id + "：它的問題、回答和報告收在 " + ticket.id + " 底下，清單上不再單獨列出";
      return item;
    })];
  }

  /** The ⋯ button: it always opens on the type and topic; the merge list reopens it. */
  function moreButton(ticket: TicketRow) {
    const node: HTMLButtonElement = menu.attach(icon("more", "類型、主題與合併"), "edit", "類型、主題與合併", () => moreItems(ticket, () => {
      menu.close();
      merging = true;
      show.call(node, new MouseEvent("click") as PointerEvent);
    }));
    const show = node.onclick!, keys = node.onkeydown!;
    node.onclick = event => { merging = false; show.call(node, event); };
    node.onkeydown = event => { merging = false; keys.call(node, event); };
    return node;
  }

  return (ticket: TicketRow) => {
    const meta = el("div", "meta");
    meta.append(ident(ticket));
    const name = button("", null, "topic title-edit");
    name.append(el("span", "clip", titleOf(ticket)), svgIcon("pencil"));
    meta.append(menu.attach(name, "rename", "變更標題", () => titleEditor(ticket)));
    name.title = "變更標題 · " + titleOf(ticket) + (ticket.title ? "\n原本的問題：" + ticket.text : "");
    const parent = ticket.parentId, origin = ticket.origin;
    if (parent) {
      const where = !origin ? "" : "q" in origin ? "Q" + origin.q : sectionLabel(origin.section);
      const link = button("", () => open(parent), "parent");
      link.append(svgIcon("uturn", 13), el("b", "", parent));
      if (where) link.append("· " + where);
      link.title = (where ? "從 " + parent + " 的 " + where + " 分出來" : parent + " 的子工單") + " · 回到母工單";
      meta.append(link);
    }
    header.append(meta, gap());
    // The state is derived, as in the chat pane; its menu explains the research rules and marks 已解 or reopens.
    const pick = button("", null, "statepick");
    pick.append(chatLabel(groupOf(ticket), ticket.queued), svgIcon("chevronDown", 11));
    header.append(menu.attach(pick, "state", "狀態會自動判斷；點開可標為已解或重新開啟",
      () => stateItems(ticket, () => void solve(ticket.id), () => void reopen(ticket.id), ticket.page?.made)));
    if (groupOf(ticket) === "waiting") {
      const quick = icon("checkCircle", "標為已解", () => void solve(ticket.id));
      quick.classList.add("solve");
      header.append(quick);
    } else if (ticket.state === "已解") header.append(icon("uturn", "重新開啟", () => void reopen(ticket.id)));
    if (ticket.page?.reply) header.append(chatJump(ticket.page.reply, jumpChat));
    header.append(moreButton(ticket));
    header.append(separator());
  };
}
