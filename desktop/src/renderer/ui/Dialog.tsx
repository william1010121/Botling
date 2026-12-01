// A modal dialog on the platform's own `<dialog>` (card F11a): `showModal` gives the top layer, the inert page behind it and the focus
// trap; this adds what the platform does not: focus returns to where it was, Escape and a click on the backdrop ask to close through
// one optional guard, and the shell overlay registry is told (a native chat view draws over the DOM, so a dialog above chat must hide
// it). The caller's class names carry the look, so a migrated dialog keeps today's exact styling. Nothing imports it yet.
import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type MouseEvent, type ReactNode, type SyntheticEvent } from "react";
import { ShellOverlay } from "../ShellOverlay";

export interface DialogProps {
  open: boolean;
  /** Called with `false` when the dialog asks to close (Escape, backdrop click, a `<form method="dialog">` submit). The caller owns `open`. */
  onOpenChange: (open: boolean) => void;
  /** Called before a close request goes out; return `false` to keep the dialog open (unsaved edits, a request under way). */
  onRequestClose?: () => boolean;
  /** Clicking the backdrop asks to close (default true). */
  closeOnBackdrop?: boolean;
  className?: string;
  /** Accessible name. */
  label?: string;
  children: ReactNode;
}

/**
 * The backdrop is the `<dialog>` box itself around the content: give the dialog no padding and put the visible panel inside it, so a
 * click that lands on the dialog element (not on a child) is a click outside the panel.
 */
export function Dialog({ open, onOpenChange, onRequestClose, closeOnBackdrop = true, className, label, children }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const latest = useRef({ open, onOpenChange, onRequestClose });
  latest.current = { open, onOpenChange, onRequestClose };

  const requestClose = () => {
    const { onOpenChange: change, onRequestClose: guard } = latest.current;
    if (guard && guard() === false) return;
    change(false);
  };

  // Open and close the element to match `open`; on close, give focus back to what had it before the dialog opened.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !open) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!element.open) {
      if (typeof element.showModal === "function") element.showModal();
      else element.setAttribute("open", "");
    }
    return () => {
      if (typeof element.close === "function") { if (element.open) element.close(); }
      else element.removeAttribute("open");
      if (before?.isConnected) before.focus();
    };
  }, [open]);

  // The platform closes a dialog by itself too (a form with method="dialog"): the caller hears of it.
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const onClose = () => { if (latest.current.open) latest.current.onOpenChange(false); };
    element.addEventListener("close", onClose);
    return () => element.removeEventListener("close", onClose);
  }, []);

  // Escape: the platform would close the dialog on its own; the guard decides instead.
  // Without `showModal` (no platform dialog) nothing raises `cancel`, so the key itself is read; with it, only `cancel` is, never both.
  const onCancel = (event: SyntheticEvent) => { event.preventDefault(); requestClose(); };
  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== "Escape" || typeof event.currentTarget.showModal === "function") return;
    event.preventDefault();
    requestClose();
  };
  const onClick = (event: MouseEvent<HTMLDialogElement>) => { if (closeOnBackdrop && event.target === event.currentTarget) requestClose(); };

  return (
    <ShellOverlay active={open}>
      <dialog ref={ref} className={className} aria-label={label} onCancel={onCancel} onClick={onClick} onKeyDown={onKeyDown}>{open ? children : null}</dialog>
    </ShellOverlay>
  );
}
