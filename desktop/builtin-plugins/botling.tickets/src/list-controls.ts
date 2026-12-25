// The bar above the list or the board: the view, the topic filter, 有結論 and 開新工單; and the workers badge.
import type { TicketWorkerCapacity } from "../../../plugin-sdk/research-tickets";
import { button, divider, el, gap, heading, icon, svgIcon } from "./dom";
import type { menus } from "./menu";
import { type TicketRow, capacityItems, groupOf, topicCounts } from "./views";

export function listControls(host: {
  menu: ReturnType<typeof menus>;
  tickets(): TicketRow[];
  shown(): { focus: boolean; byTopic: boolean; topic: string | null; boardSolved: boolean; showSolved: boolean };
  option(label: string, checked: boolean, select: () => void): HTMLButtonElement;
  picker(key: string, label: string, value: string, items: () => HTMLElement[]): HTMLElement;
  view(board: boolean, topics: boolean): void;
  setFilter(name: string | null): void;
  toggleSolved(): void;
  create(): void;
  open(id: string): void;
}) {
  const { menu, option, picker, view, setFilter, toggleSolved, create, open } = host;

  function drawControls(target: HTMLElement, rows: TicketRow[]) {
    const tickets = host.tickets(), { focus, byTopic, topic, boardSolved, showSolved } = host.shown();
    const name = focus ? "未解聚焦" : byTopic ? "問題樹" : "依狀態";
    const switcher = picker("view", "切換檢視", name, () => [
      option("依狀態", !focus && !byTopic, () => view(false, false)), option("問題樹", !focus && byTopic, () => view(false, true)),
      option("未解聚焦", focus, () => view(true, byTopic)),
    ]);
    switcher.prepend(svgIcon(focus ? "grid" : byTopic ? "workflow" : "queue", 16));
    const count = tickets.filter(row => groupOf(row) !== "done").length;
    target.replaceChildren(switcher, el("span", "amount", count + " 未解"), gap());
    if (!focus) {
      const control = icon("sliders", "依主題篩選");
      control.classList.toggle("on", !!topic);
      target.append(menu.attach(control, "filter", control.title, () => [
        heading("主題篩選"), option("全部主題", !topic, () => setFilter(null)), divider(),
        ...Array.from(topicCounts(rows), ([name, n]) => option(name + "　" + n, name === topic, () => setFilter(name))),
      ]));
    }
    const shown = focus ? boardSolved : showSolved, what = focus ? "已解" : "有結論";
    const solved = icon(shown ? "eyeSlash" : "checkCircle", (shown ? "隱藏" : "顯示") + what + "工單", toggleSolved);
    solved.setAttribute("aria-pressed", String(shown));
    solved.classList.toggle("on", shown && focus);
    target.append(solved, icon("plus", "開新工單", create));
  }

  function drawCapacity(target: HTMLElement, workers: TicketWorkerCapacity) {
    const { limit, running, queuedTaskIds } = workers;
    const queued = queuedTaskIds.length, slots = limit ?? "∞";
    const badge = button("", null, "capacity worker-capacity");
    const label = `Worker 執行中 ${running}，上限 ${slots}，排隊中 ${queued}`;
    const queue = el("span", queued ? "line waiting" : "line", String(queued));
    queue.prepend(svgIcon("queue"));
    badge.append(svgIcon("workers", 16), running + "/" + slots, queue);
    target.append(menu.attach(badge, "capacity", label, () => capacityItems(workers, host.tickets(), open)));
  }

  return { draw: drawControls, capacity: drawCapacity };
}
