import { useCallback, useMemo, useRef, useState } from "react";
import { isMaintainer } from "../../contract";
import { idleList } from "../rail-idle";
import type { RailLayout } from "../sidebar-layout";
import type { WorkspaceStore, WorkspaceView } from "../store";

type ChangeLayout = (patch: Partial<RailLayout> | ((now: RailLayout) => Partial<RailLayout>)) => void;

/**
 * The left column's search (⇧⌘K), the pinned bots and Idle (the bottom group). Its layout (folded, pinned, Idle) is read in `useRailState`,
 * next to the bot colours that depend on the pinned bots.
 */
export function useRailActions(store: WorkspaceStore, view: WorkspaceView, layout: RailLayout, readLayout: () => RailLayout, changeLayout: ChangeLayout, toggleRail: (collapse?: boolean) => void) {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const startSearch = useCallback(() => {
    if (readLayout().railCollapsed) toggleRail(false);
    // After the open column (and its field) is drawn.
    setTimeout(() => search.current?.focus(), 50);
  }, [readLayout, toggleRail]);
  const pinned = useMemo(() => {
    return layout.pinnedBots.filter((id) => view.bots.some((candidate) => candidate.id === id && candidate.role !== "main" && !isMaintainer(candidate)));
  }, [layout.pinnedBots, view.bots]);
  const togglePin = useCallback((botId: string) => {
    changeLayout((current) => {
      const now = current.pinnedBots.filter((id) => store.getView().bots.some((candidate) => candidate.id === id));
      return { pinnedBots: now.includes(botId) ? now.filter((id) => id !== botId) : [...now, botId] };
    });
  }, [changeLayout, store]);
  // Idle (the left column's bottom group): only the user sends a bot there, with the clock on its row; the back arrow brings it back.
  const idle = layout.idleBots;
  const setIdle = useCallback((botId: string, away: boolean) => {
    changeLayout((current) => ({ idleBots: idleList(current.idleBots.filter((id) => store.getView().bots.some((candidate) => candidate.id === id)), botId, away) }));
  }, [changeLayout, store]);
  return { query, setQuery, search, startSearch, pinned, togglePin, idle, setIdle };
}
