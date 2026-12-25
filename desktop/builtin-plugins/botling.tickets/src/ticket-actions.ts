// What the user does to a ticket besides asking it: its topic and title, 已解 and reopening, sending again, merging.
import type { Ticket } from "../../../plugin-sdk/tickets/store";
import { questionDelivery, questionsOf } from "./qa";
import { icon } from "./dom";
import type { TicketRow } from "./views";

export function ticketActions(host: {
  call(method: string, params: object): Promise<unknown>;
  mutate(action: () => Promise<void>, error?: string): Promise<void>;
  replace(ticket: Ticket): void;
  current(): TicketRow | undefined;
  selected(): string | null;
  disposed(): boolean;
  status: HTMLElement;
  menu: { close(): void };
  reveal(): void;
  draw(): void;
  forgetParts(): void;
}) {
  const { call, mutate, replace, current, status, menu, reveal, draw } = host;

  const dismissReport = (id: string) => mutate(() => call("dismissReport", { id }) as Promise<void>);
  const mergeIn = (id: string, source: string) => mutate(async () => {
    const { undo } = await call("merge", { id, source }) as { undo: number };
    host.forgetParts();
    status.replaceChildren(source + " 已併進 " + id, icon("uturn", "復原這次合併", () => void unmerge(source, undo)));
  }, "無法合併。");
  const unmerge = (source: string, undo: number) => mutate(async () => {
    await call("unmerge", { undo });
    host.forgetParts();
    status.textContent = source + " 已分開";
  }, "併單之後工單又改過，沒辦法復原這次合併。");

  function changeTopic(id: string, topic: string) {
    if (host.selected() !== id) return;
    return mutate(async () => {
      const updated = await call("setTopic", { id, topic }) as Ticket;
      if (host.disposed()) return;
      replace(updated);
      if (host.selected() === id) { menu.close(); reveal(); }
      draw();
    }, "無法儲存主題。");
  }

  function changeTitle(id: string, title: string) {
    if (host.selected() !== id) return;
    return mutate(async () => {
      const updated = await call("setTitle", { id, title }) as Ticket;
      if (host.disposed()) return;
      replace(updated);
      if (host.selected() === id) menu.close();
      draw();
    }, "無法儲存標題。");
  }

  function solve(id: string) {
    return mutate(async () => {
      const ticket = await call("solve", { id }) as Ticket;
      if (host.disposed()) return;
      menu.close();
      replace(ticket);
      status.textContent = id + " 已標為已解";
      draw();
    });
  }

  function reopen(id: string) {
    return mutate(async () => {
      const ticket = await call("reopen", { id }) as Ticket;
      if (host.disposed()) return;
      menu.close();
      replace(ticket);
      status.textContent = id + " 重新開啟：回到待審視";
      draw();
    });
  }

  function retry(id: string, requestId?: string) {
    const row = current();
    const target = !row ? undefined : requestId === undefined ? row : row.questions.find(question => question.requestId === requestId);
    if (!row || row.id !== id || !target || target.delivery === "uncertain" || target.delivery === "sent") return;
    return mutate(async () => {
      const ticket = await call("retry", requestId === undefined ? { id } : { id, requestId }) as Ticket;
      if (host.disposed()) return;
      replace(ticket);
      draw();
      const asked = questionsOf(ticket).find(question => requestId === undefined ? question.n === 1 : question.requestId === requestId);
      if (asked) {
        const problem = questionDelivery(asked);
        status.textContent = id + " Q" + asked.n + (problem ? "：" + problem : " 已送出");
      }
    }, "無法重新傳送。");
  }

  return { dismissReport, mergeIn, changeTopic, changeTitle, solve, reopen, retry };
}
