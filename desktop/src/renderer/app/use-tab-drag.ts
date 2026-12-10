import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { CHAT_TAB } from "../../contract/tab-layout";
import { moveTab } from "./tab-arrangement";

interface Preview {
  order: string[];
  key: string;
  pinned?: boolean;
}

export function useTabDrag(commit: (preview: Preview) => void) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  const onCommit = useRef(commit);
  onCommit.current = commit;
  useEffect(() => () => stop.current?.(), []);

  function start(event: ReactPointerEvent<HTMLElement>, key: string, order: string[]) {
    if (event.button !== 0) return;
    suppressClick.current = false;
    if (key === CHAT_TAB || stop.current) return;
    const surface = event.currentTarget.closest<HTMLElement>("[data-tab-drag-surface]");
    if (!surface) return;
    const rows = (element: HTMLElement) => Array.from(element.querySelectorAll<HTMLElement>("[data-arrange-key]"))
      .filter((row) => row.dataset.arrangeKey !== CHAT_TAB);
    const vertical = surface.dataset.tabDragSurface === "vertical";
    const originalGroup = event.currentTarget.closest<HTMLElement>("[data-tab-group]");
    const originalKeys = rows(originalGroup ?? surface).map((row) => row.dataset.arrangeKey!);
    const origin = vertical ? event.clientY : event.clientX;
    const pointer = event.pointerId;
    let next: Preview | null = null;
    function move(event: PointerEvent) {
      if (event.pointerId !== pointer) return;
      const position = vertical ? event.clientY : event.clientX;
      if (!next && Math.abs(position - origin) < 5) return;
      event.preventDefault();
      suppressClick.current = true;
      const groups = Array.from(surface!.querySelectorAll<HTMLElement>("[data-tab-group]"));
      const target = groups.find((group) => position <= group.getBoundingClientRect().bottom) ?? groups.at(-1) ?? surface!;
      const peers = rows(target).filter((row) => row.dataset.arrangeKey !== key);
      const before = peers.findIndex((peer) => {
        const rect = peer.getBoundingClientRect();
        return position < (vertical ? rect.top + rect.height / 2 : rect.left + rect.width / 2);
      });
      const to = before < 0 ? peers.length : before;
      if (!originalGroup || target === originalGroup) {
        next = { order: moveTab(order, originalKeys, key, to), key };
      } else {
        const peer = (peers[to] ?? peers.at(-1))?.dataset.arrangeKey;
        const reordered = order.filter((tab) => tab !== key);
        const at = peer ? reordered.indexOf(peer) + Number(to === peers.length) : order.indexOf(key);
        reordered.splice(at, 0, key);
        next = { order: reordered, key, pinned: target.dataset.tabGroup === "pinned" };
      }
      setPreview(next);
    }
    function finish(event: PointerEvent) {
      if (event.pointerId !== pointer) return;
      cleanup();
      setPreview(null);
      if (next && event.type === "pointerup" && next.order !== order) onCommit.current(next);
    }
    function cancel(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      cleanup();
      setPreview(null);
    }
    function cleanup() {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("keydown", cancel, true);
      stop.current = null;
    }
    stop.current = cleanup;
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("keydown", cancel, true);
  }

  return { start, preview, suppressClick };
}
