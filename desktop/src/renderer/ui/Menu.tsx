// A menu with the keyboard behaviour the shell's hand-written menus each get partly right (card F11a): roles `menu` / `menuitem`,
// arrow keys with wrap-around, Home / End, type-ahead, Enter / Space, and disabled items that are skipped and never chosen. One item
// is in the tab order at a time (roving tabindex). The caller's class names carry the look. Put it inside a `Popover` for the
// surface; inside one, leave `onClose` out (the popover already closes on Escape). Nothing imports it yet.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

export interface MenuItem {
  id: string;
  label: ReactNode;
  /** Plain text for type-ahead and the accessible name when `label` is not a string. */
  text?: string;
  disabled?: boolean;
  className?: string;
}

export interface MenuProps {
  items: ReadonlyArray<MenuItem>;
  /** An enabled item was chosen (click, Enter or Space). */
  onSelect: (id: string) => void;
  /** Escape pressed inside the menu; leave out when a `Popover` around it handles Escape. */
  onClose?: () => void;
  className?: string;
  itemClassName?: string;
  label?: string;
  /** Focus the first enabled item when the menu appears (default true). */
  autoFocus?: boolean;
}

const TYPE_AHEAD_RESET_MS = 700;

/** The index of the enabled item after `from` in direction `step` (wrapping), or -1 when none is enabled. */
export function stepEnabled(items: ReadonlyArray<Pick<MenuItem, "disabled">>, from: number, step: 1 | -1): number {
  for (let taken = 1; taken <= items.length; taken++) {
    const index = (((from + step * taken) % items.length) + items.length) % items.length;
    if (!items[index]!.disabled) return index;
  }
  return -1;
}

/** The first enabled item whose text starts with `typed` (case-insensitive), looking from just after `from` and wrapping; -1 if none. */
export function typeAheadMatch(items: ReadonlyArray<MenuItem>, typed: string, from: number): number {
  const wanted = typed.toLocaleLowerCase();
  for (let taken = 1; taken <= items.length; taken++) {
    const index = (from + taken) % items.length;
    const item = items[index]!;
    const text = item.text ?? (typeof item.label === "string" ? item.label : "");
    if (!item.disabled && text.toLocaleLowerCase().startsWith(wanted)) return index;
  }
  return -1;
}

export function Menu({ items, onSelect, onClose, className, itemClassName, label, autoFocus = true }: MenuProps) {
  const [active, setActive] = useState(() => stepEnabled(items, -1, 1));
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const typed = useRef({ text: "", at: 0 });
  const focusing = useRef(autoFocus);

  // Focus follows the active item once the user has moved (and at the start when asked).
  useEffect(() => {
    if (!focusing.current) return;
    refs.current[active]?.focus();
  }, [active]);

  const go = (index: number) => { if (index >= 0) { focusing.current = true; setActive(index); } };
  const choose = (index: number) => { const item = items[index]; if (item && !item.disabled) onSelect(item.id); };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const key = event.key;
    if (key === "ArrowDown") go(stepEnabled(items, active, 1));
    else if (key === "ArrowUp") go(stepEnabled(items, active, -1));
    else if (key === "Home") go(stepEnabled(items, -1, 1));
    else if (key === "End") go(stepEnabled(items, items.length, -1));
    else if (key === "Enter" || key === " ") choose(active);
    else if (key === "Escape" && onClose) onClose();
    else if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const now = Date.now();
      const text = now - typed.current.at > TYPE_AHEAD_RESET_MS ? key : typed.current.text + key;
      typed.current = { text, at: now };
      // The same letter again and again cycles through the items that start with it; a longer word searches from the current item.
      const query = [...text].every((letter) => letter === text[0]) ? text.slice(0, 1) : text;
      go(typeAheadMatch(items, query, query.length > 1 ? active - 1 : active));
    } else return;
    event.preventDefault();
  };

  return (
    <div role="menu" aria-label={label} className={className} onKeyDown={onKeyDown}>
      {items.map((item, index) => (
        <button
          key={item.id}
          ref={(node) => { refs.current[index] = node; }}
          type="button"
          role="menuitem"
          className={[itemClassName, item.className].filter(Boolean).join(" ") || undefined}
          tabIndex={index === active ? 0 : -1}
          aria-disabled={item.disabled || undefined}
          aria-label={typeof item.label === "string" ? undefined : item.text}
          onClick={() => choose(index)}
          onPointerMove={() => { if (!item.disabled && index !== active) { focusing.current = true; setActive(index); } }}
        >{item.label}</button>
      ))}
    </div>
  );
}
