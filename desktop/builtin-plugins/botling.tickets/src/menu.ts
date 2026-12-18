// Anchors can be redrawn by polling. Preserve a live topic input, the open history disclosure and the focused item.
// Keyboard, as the app's own menus (renderer `ui/Menu.tsx`): a list of choices is a `menu` with one item in the tab
// order (roving tabindex), ArrowUp / ArrowDown wrapping, Home / End, type-ahead, Enter / Space to choose, Escape back
// to its button, Tab on from that button. A pop-up with a text box or a disclosure is a `dialog`: the same arrows, and
// Tab cycles inside it. ArrowDown / ArrowUp on a closed menu's button opens it on its first / last item.
import { isComposingEnter } from "../../../plugin-sdk/ime";
const ITEMS = "button:not(:disabled), input:not(:disabled), summary";
const TYPE_AHEAD_RESET_MS = 700;

export function menus(shell: HTMLElement) {
  const pop = document.createElement("div");
  pop.id = "pop";
  pop.hidden = true;
  pop.tabIndex = -1;
  shell.append(pop);
  let active: string | undefined;
  let anchor: HTMLButtonElement | undefined;
  const content = new Map<string, () => HTMLElement[]>();
  const typed = { text: "", at: 0 };

  /** The items the keys move between: enabled controls, without the inside of a closed disclosure. */
  function items() {
    return [...pop.querySelectorAll<HTMLElement>(ITEMS)].filter(node => {
      const details = node.parentElement?.closest("details");
      return !details || details.open || (node.tagName === "SUMMARY" && node.parentElement === details);
    });
  }
  const isMenu = () => pop.getAttribute("role") === "menu";
  /** The button of menu `key` as drawn now (a redraw replaces it). */
  const opener = (key: string | undefined) => key ? shell.querySelector<HTMLButtonElement>('[data-menu="' + key + '"]') ?? undefined : undefined;

  /** Moves focus to item `index` (wrapping) and, in a menu, makes it the one in the tab order. */
  function go(index: number) {
    const all = items();
    if (!all.length) return;
    const at = ((index % all.length) + all.length) % all.length;
    if (isMenu()) all.forEach((node, i) => { node.tabIndex = i === at ? 0 : -1; });
    all[at]!.focus({ preventScroll: false });
  }

  function close() {
    const key = active;
    const inside = pop.contains(document.activeElement);
    anchor?.setAttribute("aria-expanded", "false");
    active = anchor = undefined;
    pop.hidden = true;
    pop.replaceChildren();
    // A choice usually redraws the panel: give focus back to the (new) button once that is done, unless the choice
    // already put it somewhere (the composer, an opened ticket).
    if (key && inside) queueMicrotask(() => {
      const now = document.activeElement;
      if (now && now !== document.body && now.isConnected) return;
      opener(key)?.focus({ preventScroll: true });
    });
  }

  function place() {
    if (!anchor) return;
    const r = anchor.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left)) + "px";
    pop.style.top = Math.max(8, Math.min(innerHeight - h - 8, r.bottom + h + 12 > innerHeight ? r.top - h - 5 : r.bottom + 5)) + "px";
  }

  /** Roles for what the pop-up holds: choices are menu items (one with `data-checked` a menuitemradio), rules separators. */
  function describe(label: string) {
    // A text box or a disclosure makes it a dialog; so does a read-only list (review history): nothing to choose.
    const dialog = !!pop.querySelector("input, details") || !pop.querySelector("button");
    pop.setAttribute("role", dialog ? "dialog" : "menu");
    pop.setAttribute("aria-label", label);
    anchor?.setAttribute("aria-haspopup", dialog ? "dialog" : "menu");
    for (const rule of pop.querySelectorAll(".hr")) rule.setAttribute("role", "separator");
    if (dialog) return;
    for (const node of pop.querySelectorAll<HTMLButtonElement>("button")) {
      const checked = node.dataset.checked;
      node.setAttribute("role", checked === undefined ? "menuitem" : "menuitemradio");
      if (checked !== undefined) { node.setAttribute("aria-checked", checked); node.removeAttribute("aria-pressed"); }
      node.tabIndex = -1;
    }
    for (const title of pop.querySelectorAll("h2")) title.setAttribute("role", "presentation");
  }

  function render(first = false, last = false) {
    if (!active) return;
    anchor = shell.querySelector<HTMLButtonElement>('[data-menu="' + active + '"]') ?? undefined;
    if (!anchor || anchor.closest("[hidden]")) return close();
    anchor.setAttribute("aria-expanded", "true");
    if (!pop.querySelector("input")) {
      const expanded = !!pop.querySelector("details[open]");
      const focused = items().indexOf(document.activeElement as HTMLElement);
      pop.replaceChildren(...content.get(active)!());
      const details = pop.querySelector("details");
      if (details) details.open = expanded;
      describe(anchor.getAttribute("aria-label") ?? "");
      // A poll redraw keeps the keyboard where it was.
      if (!first && focused >= 0) go(Math.min(focused, items().length - 1));
    }
    pop.hidden = false;
    place();
    if (first) {
      pop.scrollTop = 0;
      const text = pop.querySelector("input");
      if (text) { text.focus({ preventScroll: true }); text.select(); return; }
      const all = items();
      if (!isMenu() || !all.length) { pop.focus({ preventScroll: true }); return; }
      const checked = all.findIndex(node => node.getAttribute("aria-checked") === "true");
      go(last ? all.length - 1 : Math.max(0, checked));
    }
  }

  function open(key: string, last = false) {
    close();
    active = key;
    render(true, last);
  }

  function attach(node: HTMLButtonElement, key: string, label: string, list: () => HTMLElement[]) {
    node.title = label;
    node.setAttribute("aria-label", label);
    node.setAttribute("aria-haspopup", "menu");
    node.setAttribute("aria-controls", "pop");
    node.setAttribute("aria-expanded", String(active === key));
    node.dataset.menu = key;
    content.set(key, list);
    node.onclick = () => {
      if (active === key) close();
      else open(key);
    };
    node.onkeydown = event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      open(key, event.key === "ArrowUp");
    };
    return node;
  }

  pop.addEventListener("keydown", event => {
    if (event.isComposing) return;
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const inText = document.activeElement?.tagName === "INPUT";
    const key = event.key;
    if (key === "ArrowDown") go(at + 1);
    else if (key === "ArrowUp") go(at < 0 ? -1 : at - 1);
    else if (key === "Home" && !inText) go(0);
    else if (key === "End" && !inText) go(-1);
    // Chosen here, not by the button's own key handling, so Enter and Space act once in every runtime.
    else if ((key === "Enter" || key === " ") && !isComposingEnter(event) && isMenu() && at >= 0) all[at]!.click();
    else if (key === "Tab") {
      if (isMenu()) {
        // Out of the menu, on from its button: focus the button now and let the browser move on from there.
        const from = opener(active);
        close();
        from?.focus({ preventScroll: true });
        return;
      }
      if (!all.length) return;
      go(event.shiftKey ? (at <= 0 ? -1 : at - 1) : at + 1);
    } else if (key.length === 1 && key !== " " && isMenu() && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const now = Date.now();
      typed.text = now - typed.at > TYPE_AHEAD_RESET_MS ? key : typed.text + key;
      typed.at = now;
      // The same letter again cycles through the items that start with it; a longer word searches from the current item.
      const query = ([...typed.text].every(letter => letter === typed.text[0]) ? typed.text.slice(0, 1) : typed.text).toLocaleLowerCase();
      const from = query.length > 1 ? at - 1 : at;
      for (let step = 1; step <= all.length; step++) {
        const index = (from + step + all.length) % all.length;
        if ((all[index]!.textContent ?? "").trim().toLocaleLowerCase().startsWith(query)) { go(index); break; }
      }
    } else return;
    event.preventDefault();
  });

  function outside() { if (document.activeElement?.matches("iframe")) close(); }
  shell.addEventListener("click", event => {
    if (event.target instanceof Node && !anchor?.contains(event.target) && !pop.contains(event.target)) close();
  }, true);
  pop.addEventListener("toggle", place, true);
  window.addEventListener("blur", outside);

  return {
    attach, render: () => render(), close, place,
    dismiss() {
      if (!active) return false;
      const from = opener(active);
      close();
      from?.focus();
      return true;
    },
    dispose() { window.removeEventListener("blur", outside); },
  };
}
