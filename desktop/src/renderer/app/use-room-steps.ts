import { useCallback, useRef } from "react";
import { roomStep, type LastRooms } from "../sub-bot-nav";
import type { WorkspaceStore } from "../store";

/**
 * ⌘[ / ⌘] between a project bot and the child chat (a /discuss room, a plugin's chat) last shown under it, kept for this window only,
 * never in a bot's context.
 */
export function useRoomSteps(store: WorkspaceStore, setError: (message: string | null) => void) {
  const lastRooms = useRef<LastRooms>({});
  const stepRoom = useCallback((direction: "back" | "forward") => {
    const current = store.getView();
    const shown = current.bots.find((candidate) => candidate.id === current.chat?.botId);
    const target = shown ? roomStep(direction, shown, current.bots, lastRooms.current) : null;
    if (target) { setError(null); void store.select(target); }
  }, [store]);
  return { lastRooms, stepRoom };
}
