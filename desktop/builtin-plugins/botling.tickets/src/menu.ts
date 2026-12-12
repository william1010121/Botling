// Anchors can be redrawn by polling. Preserve a live topic input and the open history disclosure.
export function menus(shell: HTMLElement) {
  const pop = document.createElement("div");
  pop.id = "pop";
  pop.hidden = true;
  pop.tabIndex = -1;
  shell.append(pop);
  let active: string | undefined;
  let anchor: HTMLButtonElement | undefined;
  const content = new Map<string, () => HTMLElement[]>();

  function close() {
    anchor?.removeAttribute("aria-expanded");
    active = anchor = undefined;
    pop.hidden = true;
    pop.replaceChildren();
  }

  function place() {
    if (!anchor) return;
    const r = anchor.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left)) + "px";
    pop.style.top = Math.max(8, Math.min(innerHeight - h - 8, r.bottom + h + 12 > innerHeight ? r.top - h - 5 : r.bottom + 5)) + "px";
  }

  function render(first = false) {
    if (!active) return;
    anchor = shell.querySelector<HTMLButtonElement>('[data-menu="' + active + '"]') ?? undefined;
    if (!anchor || anchor.closest("[hidden]")) return close();
    anchor.setAttribute("aria-expanded", "true");
    if (!pop.querySelector("input")) {
      const expanded = !!pop.querySelector("details[open]");
      pop.replaceChildren(...content.get(active)!());
      const details = pop.querySelector("details");
      if (details) details.open = expanded;
    }
    pop.hidden = false;
    place();
    if (first) {
      pop.scrollTop = 0;
      pop.focus({ preventScroll: true });
      pop.querySelector("input")?.select();
    }
  }

  function attach(node: HTMLButtonElement, key: string, label: string, items: () => HTMLElement[]) {
    node.title = label;
    node.setAttribute("aria-label", label);
    node.dataset.menu = key;
    content.set(key, items);
    node.onclick = () => {
      const toggle = active === key;
      close();
      if (toggle) return;
      active = key;
      render(true);
    };
    return node;
  }

  function outside() { if (document.activeElement?.matches("iframe")) close(); }
  shell.addEventListener("click", event => {
    if (event.target instanceof Node && !anchor?.contains(event.target) && !pop.contains(event.target)) close();
  }, true);
  pop.addEventListener("toggle", place, true);
  window.addEventListener("blur", outside);

  return {
    attach, render, close, place,
    dismiss() {
      if (!active) return false;
      anchor?.focus();
      close();
      return true;
    },
    dispose() { window.removeEventListener("blur", outside); },
  };
}
