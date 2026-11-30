import { useCallback, useState } from "react";
import type { BotView, SubagentRowView } from "../../contract";
import type { SettingsSection } from "../Settings";

/** The Settings sheet: whether it is open and the section it opens on. */
export function useSettingsSheet() {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const openSettings = useCallback((section: SettingsSection = "general") => { setSettingsSection(section); setSettingsOpen(true); }, []);
  return { settingsOpen, setSettingsOpen, settingsSection, openSettings };
}

/** The New bot form, the menus of the left column and the bots being asked about before one is removed or closed. */
export function useRailDialogs() {
  /** The New bot form, a row's menu, and the bot being asked about before it is removed. */
  const [makingBot, setMakingBot] = useState(false);
  const [creating, setCreating] = useState(false);
  const [menu, setMenu] = useState<{ bot: BotView; x: number; y: number } | null>(null);
  /** A subagent row's "⋯" menu: the bot whose row it is, the row, and where it opens. */
  const [agentMenu, setAgentMenu] = useState<{ botId: string; row: SubagentRowView; x: number; y: number } | null>(null);
  const [removing, setRemoving] = useState<BotView | null>(null);
  /** A sub bot row's "⋯" menu, the sub bot being asked about before it is closed, and the worker rows picked for one new sub bot. */
  const [subBotMenu, setSubBotMenu] = useState<{ botId: string; x: number; y: number } | null>(null);
  const [closingSubBot, setClosingSubBot] = useState<BotView | null>(null);
  const [picking, setPicking] = useState<{ botId: string; ids: string[] } | null>(null);
  return { makingBot, setMakingBot, creating, setCreating, menu, setMenu, agentMenu, setAgentMenu, removing, setRemoving, subBotMenu, setSubBotMenu, closingSubBot, setClosingSubBot, picking,
    setPicking };
}
