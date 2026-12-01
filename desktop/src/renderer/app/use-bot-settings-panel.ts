import { useCallback, useEffect, useRef, useState } from "react";
import type { BotView } from "../../contract";
import { openBotSettingsIn } from "../BotCard";
import type { WorkspaceStore } from "../store";

/**
 * The bot's settings, one level in in the right panel (1.x's DetailPanel `showingSettings`); a new bot shows its overview. `openingBotSettings`:
 * Settings → Models & workers → "Open" on a bot with its own settings: that bot, with its settings panel open.
 */
export function useBotSettingsPanel(store: WorkspaceStore, bot: BotView | null, rightPinned: boolean, collapsed: boolean, toggleRight: () => void, setBotCard: (open: boolean) => void) {
  const [botSettings, setBotSettings] = useState(false);
  const openingBotSettings = useRef<string | null>(null);
  useEffect(() => {
    const opening = !!bot && openingBotSettings.current === bot.id;
    setBotSettings(opening);
    // No pinned column: the settings open in the bot card.
    setBotCard(opening && !store.getView().settings?.rightPanelPinned);
    openingBotSettings.current = null;
  }, [bot?.id]);
  const openBotSettings = useCallback(() => {
    openBotSettingsIn(rightPinned, collapsed, { unfold: toggleRight, openCard: () => setBotCard(true), showSettings: () => setBotSettings(true) });
  }, [rightPinned, collapsed, toggleRight]);
  // The chat's ⚙ popover ("Full settings…"): this bot's settings page, as the right panel's slider button opens it.
  useEffect(() => {
    const onCommand = (event: Event) => { if ((event as CustomEvent).detail === "botSettings") openBotSettings(); };
    window.addEventListener("botling:chat-command", onCommand);
    return () => window.removeEventListener("botling:chat-command", onCommand);
  }, [openBotSettings]);
  return { botSettings, setBotSettings, openingBotSettings, openBotSettings };
}
