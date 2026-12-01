// Dismissal for a surface that is open: Escape, or a press outside it. The shell hand-writes this pair in many places; this is the
// one copy (card F11a). Nothing imports it yet: later cards (F11b–d) move the existing surfaces over, one at a time.
import { useEffect, useRef, type RefObject } from "react";

export interface DismissOptions {
  /** The surface is open: listeners exist only while it is. */
  open: boolean;
  /** Asked to close (Escape, or a press outside every `inside` element). */
  onDismiss: (reason: "escape" | "outside") => void;
  /** Elements a press may land on without dismissing: the surface itself, and usually the control that opens it. */
  inside: ReadonlyArray<RefObject<Element | null>>;
  /** Escape dismisses (default true). */
  escape?: boolean;
  /** A press outside dismisses (default true). */
  outside?: boolean;
}

/** Whether `target` is none of the `inside` elements or their descendants. A target that is not a node is outside. */
export function isOutside(target: EventTarget | null, inside: ReadonlyArray<RefObject<Element | null>>): boolean {
  if (!(target instanceof Node)) return true;
  return !inside.some((ref) => ref.current?.contains(target));
}

/**
 * While `open`: Escape and a pointer press outside `inside` call `onDismiss`. The callback and the element list are read when an
 * event arrives, so a caller can pass fresh closures every render without the listeners being torn down and re-added.
 * Escape is taken after the page's own handlers (bubble phase, on `document`) and only when none of them handled it
 * (`defaultPrevented`), so a nested surface that consumed the key does not also close the one below it.
 */
export function useDismiss(options: DismissOptions): void {
  const latest = useRef(options);
  latest.current = options;
  const { open } = options;
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      const current = latest.current;
      if (event.key !== "Escape" || event.defaultPrevented || current.escape === false) return;
      current.onDismiss("escape");
    };
    const onPress = (event: PointerEvent) => {
      const current = latest.current;
      if (current.outside === false || !isOutside(event.target, current.inside)) return;
      current.onDismiss("outside");
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress, true);
    };
  }, [open]);
}
