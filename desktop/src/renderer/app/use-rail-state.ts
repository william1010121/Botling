import { useCallback, useEffect } from "react";
import type { SettingsChange } from "../../contract";
import { sameHeldColors, setBotColors } from "../avatars";
import type { Client } from "../client";
import { useRailLayout, type LayoutKey, type RailLayout } from "../sidebar-layout";
import type { WorkspaceView } from "../store";
import type { WebChrome } from "../app-shared";

/**
 * The left column's layout (folded into a strip of faces, ⌃⌘S; the pinned bots; Idle: 1.x's RailView) is the sidebar plugin's (M7-05a): kept in
 * the shell's storage while the plugin is up, in the settings keys otherwise. Read first: the bot colours below settle by the pinned bots.
 */
export function useRailState(client: Client, view: WorkspaceView, web: WebChrome | undefined) {
  const writeLayout = useCallback((key: LayoutKey, value: RailLayout[LayoutKey]) => {
    void client.request({ type: "settings.set", change: { key, value } as SettingsChange }).catch(() => {});
  }, [client]);
  const { layout, read: readLayout, change: changeLayout } = useRailLayout(view.settings, !web, writeLayout);
  const railCollapsed = layout.railCollapsed;
  const toggleRail = useCallback((collapse?: boolean) => {
    changeLayout((now) => ({ railCollapsed: collapse ?? !now.railCollapsed }));
  }, [changeLayout]);
  // Bots whose colours clash get the least clashing one (avatars.ts); before any face below is drawn.
  // Once settled a colour is held in settings.json `botColors`, so nothing later moves it.
  const heldColors = setBotColors(view.bots, layout.pinnedBots, view.settings?.botColors);
  const heldToWrite = view.settings && !view.offline && !web && view.bots.length > 0 && !sameHeldColors(view.settings.botColors, heldColors) ? heldColors : null;
  useEffect(() => {
    if (heldToWrite) void client.request({ type: "settings.set", change: { key: "botColors", value: heldToWrite } }).catch(() => {});
  }, [client, heldToWrite]);
  return { layout, readLayout, changeLayout, railCollapsed, toggleRail };
}
