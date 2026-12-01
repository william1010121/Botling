// A popover on the platform's `popover` attribute (card F11a): top layer from `showPopover`, placed beside an anchor element by
// measuring it (the same arithmetic the shell does by hand 24 times), closed by Escape or a press outside through `useDismiss`.
// Native CSS anchor positioning is not used: it cannot be checked without a real window, and the measured placement is the same
// on every engine version. The caller's class names carry the look. Nothing imports it yet.
import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { ShellOverlay } from "../ShellOverlay";
import { useDismiss } from "./use-dismiss";

export type PopoverPlacement = "bottom-start" | "bottom-end" | "top-start" | "top-end";
export interface Box { left: number; top: number; width: number; height: number }

/**
 * Where a popover of `size` goes beside `anchor` inside `viewport` (all in CSS px). It opens on the preferred side and flips to
 * the other when it does not fit there and fits on the other; the result is then clamped so it stays inside the viewport
 * (a popover larger than the viewport sits at its top-left corner).
 */
export function placePopover(
  anchor: Box,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  placement: PopoverPlacement = "bottom-start",
  gap = 4,
): { left: number; top: number } {
  const below = placement.startsWith("bottom");
  const roomBelow = viewport.height - (anchor.top + anchor.height) - gap;
  const roomAbove = anchor.top - gap;
  const useBelow = below ? roomBelow >= size.height || roomAbove < size.height : roomAbove < size.height && roomBelow >= size.height;
  const top = useBelow ? anchor.top + anchor.height + gap : anchor.top - gap - size.height;
  const left = placement.endsWith("start") ? anchor.left : anchor.left + anchor.width - size.width;
  const clamp = (value: number, room: number, extent: number) => Math.max(0, Math.min(value, room - extent));
  return { left: clamp(left, viewport.width, size.width), top: clamp(top, viewport.height, size.height) };
}

/** Whether the platform shows the popover now; a page that cannot evaluate `:popover-open` (no platform popover) says no. */
function shown(element: HTMLElement): boolean {
  try { return element.matches(":popover-open"); } catch { return false; }
}

export interface PopoverProps {
  open: boolean;
  /** Called with `false` on Escape or a press outside (the anchor counts as inside: its own click toggles). The caller owns `open`. */
  onOpenChange: (open: boolean) => void;
  anchor: RefObject<Element | null>;
  placement?: PopoverPlacement;
  className?: string;
  role?: string;
  label?: string;
  children: ReactNode;
}

export function Popover({ open, onOpenChange, anchor, placement = "bottom-start", className, role, label, children }: PopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss({ open, onDismiss: () => onOpenChange(false), inside: [ref, anchor] });

  // Show and place before the first paint (no frame at the wrong spot), and again when the window or a scroller moves.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !open) return;
    if (typeof element.showPopover === "function" && !shown(element)) element.showPopover();
    const place = () => {
      const target = anchor.current;
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const spot = placePopover(rect, { width: element.offsetWidth, height: element.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }, placement);
      element.style.position = "fixed";
      element.style.inset = "auto";
      element.style.margin = "0";
      element.style.left = `${spot.left}px`;
      element.style.top = `${spot.top}px`;
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      if (typeof element.hidePopover === "function" && shown(element)) element.hidePopover();
    };
  }, [open, anchor, placement]);

  return (
    <ShellOverlay active={open}>
      {open ? <div ref={ref} popover="manual" className={className} role={role} aria-label={label}>{children}</div> : null}
    </ShellOverlay>
  );
}
