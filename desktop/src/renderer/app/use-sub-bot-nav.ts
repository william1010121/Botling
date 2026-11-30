import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { BotView, RoutineView } from "../../contract";
import type { WebChrome } from "../app-shared";
import type { Client } from "../client";
import { headerNav, pinnedTarget, roomStep, type LastRooms } from "../sub-bot-nav";
import type { WorkspaceStore, WorkspaceView } from "../store";

export type SubBotRoutines = Record<string, RoutineView[]>;

/**
 * Navigation v5: the Sub bots menu left of Chat | Storage (⌘⇧S), and ⌘[ / ⌘] between a project bot and the
 * sub bot last shown under it (kept for this window only, never in a bot's context); the pinned sub bots.
 */
export function useSubBotState(client: Client, store: WorkspaceStore, view: WorkspaceView, setError: (message: string | null) => void) {
  const [subBotsOpen, setSubBotsOpen] = useState(false);
  const lastRooms = useRef<LastRooms>({});
  const toggleSubBots = useCallback(() => {
    const current = store.getView();
    const shown = current.bots.find((candidate) => candidate.id === current.chat?.botId);
    // Only where the header has the button or the breadcrumb (a bot with sub bots, or a sub bot).
    if (shown && headerNav(shown, current.bots, current.waiting, Date.now()).kind !== "none") setSubBotsOpen((open) => !open);
  }, [store]);
  const stepRoom = useCallback((direction: "back" | "forward") => {
    const current = store.getView();
    const shown = current.bots.find((candidate) => candidate.id === current.chat?.botId);
    const target = shown ? roomStep(direction, shown, current.bots, lastRooms.current) : null;
    if (target) { setSubBotsOpen(false); setError(null); void store.select(target); }
  }, [store]);
  // Pinned sub bots (the menu's Pinned section, ⌘⌥1–9), kept in settings in the order dragged.
  const pinnedSubBots = view.settings?.pinnedSubBots ?? [];
  const setPinnedSubBots = useCallback((change: (now: string[]) => string[]) => {
    const now = (store.getView().settings?.pinnedSubBots ?? []).filter((id) => store.getView().bots.some((candidate) => candidate.id === id));
    void client.request({ type: "settings.set", change: { key: "pinnedSubBots", value: change(now) } }).catch(() => {});
  }, [client, store]);
  const openPinned = useCallback((n: number) => {
    const current = store.getView();
    const shown = current.bots.find((candidate) => candidate.id === current.chat?.botId);
    const target = shown ? pinnedTarget(n, shown, current.bots, current.settings?.pinnedSubBots ?? []) : null;
    if (target && target !== shown?.id) { setSubBotsOpen(false); setError(null); void store.select(target); }
  }, [store]);
  // Routines of the sub bots in the menu (read-only, each from its own routines.cron), asked for whenever the menu opens.
  const [subBotRoutines, setSubBotRoutines] = useState<SubBotRoutines>({});
  return { subBotsOpen, setSubBotsOpen, lastRooms, toggleSubBots, stepRoom, pinnedSubBots, setPinnedSubBots, openPinned, subBotRoutines, setSubBotRoutines };
}

/** The header's left side (navigation v5): this bot's Sub bots button, or inside a sub bot the way back; its rows' routines are asked for while the menu is open. */
export function useHeaderNav(client: Client, view: WorkspaceView, bot: BotView | null, web: WebChrome | undefined, now: number,
  subBotsOpen: boolean, subBotRoutines: SubBotRoutines, setSubBotRoutines: Dispatch<SetStateAction<SubBotRoutines>>) {
  const nav = useMemo(() => (bot && !web ? headerNav(bot, view.bots, view.waiting, now, subBotRoutines) : { kind: "none" as const }), [bot, web, view.bots, view.waiting, now, subBotRoutines]);
  const navIds = nav.kind === "none" ? "" : nav.rows.map((row) => row.id).join(",");
  useEffect(() => {
    if (!subBotsOpen || !navIds) return;
    let live = true;
    for (const botId of navIds.split(",")) {
      void client.request({ type: "routines.list", botId }).then((result) => {
        if (live) setSubBotRoutines((known) => ({ ...known, [botId]: result.routines }));
      }, () => {});
    }
    return () => { live = false; };
  }, [subBotsOpen, navIds, client]);
  return nav;
}
