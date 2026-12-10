import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { CHAT_TAB } from "../../contract/tab-layout";
import { moveTab } from "./tab-arrangement";

export function useTabDrag(commit: (order: string[], key: string, onBar: boolean) => void) {
  const [preview, setPreview] = useState<{ order: string[]; key: string; onBar: boolean } | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  const onCommit = useRef(commit);
  onCommit.current = commit;
  useEffect(() => () => stop.current?.(), []);

  function start(event: ReactPointerEvent<HTMLElement>, key: string, order: string[]) {
    if (event.button !== 0) return;
    suppressClick.current = false;
    if (key === CHAT_TAB) return;
    const surface = event.currentTarget.closest<HTMLElement>("[data-tab-drag-surface]");
    if (!surface) return;
    stop.current?.();
    const vertical = surface.dataset.tabDragSurface === "vertical";
    const origin = vertical ? event.clientY : event.clientX;
    const pointer = event.pointerId;
    const rows = () => Array.from(surface.querySelectorAll<HTMLElement>("[data-arrange-key]"));
    const keys = rows().map((row) => row.dataset.arrangeKey!);
    let moved = false;
    let next = order;
    function move(event: PointerEvent) {
      if (event.pointerId !== pointer) return;
      const position = vertical ? event.clientY : event.clientX;
      if (!moved && Math.abs(position - origin) < 5) return;
      moved = true;
      event.preventDefault();
      const peers = rows().filter((row) => row.dataset.arrangeKey !== key && row.dataset.arrangeKey !== CHAT_TAB);
      const before = peers.findIndex((peer) => {
        const rect = peer.getBoundingClientRect();
        return position < (vertical ? rect.top + rect.height / 2 : rect.left + rect.width / 2);
      });
      const result = moveTab(order, keys, key, before < 0 ? peers.length : before);
      if (next !== result || !suppressClick.current) setPreview({ order: result, key, onBar: !vertical });
      next = result;
      suppressClick.current = true;
    }
    function end(event: PointerEvent) {
      if (event.pointerId !== pointer) return;
      cleanup();
      setPreview(null);
      if (moved && event.type === "pointerup" && (next !== order || !vertical)) onCommit.current(next, key, !vertical);
    }
    function cancel(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      cleanup();
      setPreview(null);
    }
    function cleanup() {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("keydown", cancel);
      stop.current = null;
    }
    stop.current = cleanup;
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("keydown", cancel);
  }

  return { start, preview, suppressClick };
}
