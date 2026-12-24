// The chat page showing a few lines to read, inside the floating report (desktop TicketReport.tsx): nothing to type into,
// each reply with a small way to it in the chat, and the page says how tall its lines are.
import { post } from "./bridge";
import { t } from "./i18n";

let watching: ResizeObserver | null = null;

export function showExcerpt(list: HTMLElement, scroller: HTMLElement): void {
  // Read from the top: the chat's own habit of keeping to the bottom is let go.
  if (!watching) document.dispatchEvent(new CustomEvent("ccb-read-back"));
  for (const row of list.querySelectorAll<HTMLElement>(".row.bot[data-id]")) {
    if (row.querySelector(":scope > .excerpt-jump")) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "excerpt-jump";
    button.title = t("tickets.jump");
    button.setAttribute("aria-label", button.title);
    button.textContent = "↗";
    button.addEventListener("click", () => post({ type: "excerptJump", messageID: row.dataset.id! }));
    row.append(button);
  }
  if (watching) return;
  watching = new ResizeObserver(() => {
    const around = getComputedStyle(scroller);
    post({ type: "excerptHeight", height: list.offsetHeight + parseFloat(around.paddingTop) + parseFloat(around.paddingBottom) });
  });
  watching.observe(list);
  scroller.scrollTop = 0;
}
