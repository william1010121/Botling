// The chat page showing a few lines to read, inside the floating report (desktop TicketReport.tsx): nothing to type into,
// each reply with a small way to it in the chat, and the page says how tall its lines are.
import { post } from "./bridge";
import { icon } from "./inline-card";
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
    button.innerHTML = icon("arrowOut", 13);
    button.addEventListener("click", () => post({ type: "excerptJump", messageID: row.dataset.id! }));
    row.append(button);
  }
  still(list);
  if (watching) return;
  watching = new ResizeObserver(() => {
    const around = getComputedStyle(scroller);
    post({ type: "excerptHeight", height: list.offsetHeight + parseFloat(around.paddingTop) + parseFloat(around.paddingBottom) });
  });
  watching.observe(list);
  scroller.scrollTop = 0;
}

/**
 * The excerpt is for reading (the app drops what it would post, desktop excerpt-allow.ts), so what would act looks it:
 * components and subagent cards are inert, a command's buttons are off. A page a reply attached (html_render) stays live.
 */
function still(list: HTMLElement): void {
  for (const card of list.querySelectorAll(".component, .plugin-component, .choices, .reply-subagents")) {
    if (!card.closest(".chat-html-render")) card.setAttribute("inert", "");
  }
  for (const button of list.querySelectorAll<HTMLButtonElement>(".command-refresh, .command-allow")) button.disabled = true;
  // Your own line is two lines at most: clamped inside the bubble, or a third would show in its padding.
  for (const bubble of list.querySelectorAll(".row.user .user-bubble")) {
    if (bubble.querySelector(":scope > .excerpt-clamp")) continue;
    const clamp = document.createElement("div");
    clamp.className = "excerpt-clamp";
    clamp.append(...bubble.childNodes);
    // An empty line would be one of the two.
    for (const gap of clamp.querySelectorAll("br")) if (gap.previousSibling?.nodeName === "BR") gap.remove();
    bubble.append(clamp);
  }
}
