// The page's own fixed elements around the messages: the areas plugins draw into, and the bar over a subagent's view.
import { fillSubagentBar } from "./subagent";
import type { ChatState } from "./types";

/** An element of the page by id, made before the element `before` (default: the input box) when the page has none. */
export function slot(id: string, tag: string, before = "composer-slot"): HTMLElement {
  const found = document.getElementById(id);
  if (found) return found;
  const made = document.createElement(tag);
  made.id = id;
  const composer = document.getElementById(before);
  if (composer) composer.before(made);
  else document.body.append(made);
  return made;
}

/**
 * Watching a subagent: a bar on top saying whose it is, what runs it and how it is doing, with
 * the way back. There is nothing to type to a subagent, so the input box goes away meanwhile.
 */
export function showSubagentHeader(state: ChatState): void {
  let bar = document.getElementById("subagent-bar");
  document.body.classList.toggle("watching", !!state.subagent);
  const slot = document.getElementById("composer-slot");
  if (slot) slot.hidden = !!state.subagent;
  if (!state.subagent) {
    bar?.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement("header");
    bar.id = "subagent-bar";
    document.body.prepend(bar);
  }
  fillSubagentBar(bar, state.subagent);
}
