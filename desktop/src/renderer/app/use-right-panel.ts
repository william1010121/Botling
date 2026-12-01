import { useCallback, useState } from "react";
import type { Client } from "../client";
import type { WorkspaceStore, WorkspaceView } from "../store";
import type { WebChrome } from "../app-shared";

/**
 * The right panel's folding and pin, and the bot card that stands in for it. Compact chrome: the right panel is not in the default layout; its
 * contents are the bot card (opened from the title bar's bot name). "Pin as right panel" brings the column back (settings `rightPanelPinned`),
 * and its unpin button takes it off again. Botling Web has no panel column either.
 */
export function useRightPanel(client: Client, store: WorkspaceStore, view: WorkspaceView, web: WebChrome | undefined) {
  const collapsed = view.settings?.rightPanelCollapsed ?? false;
  const toggleRight = useCallback(() => {
    void client.request({ type: "settings.set", change: { key: "rightPanelCollapsed", value: !(store.getView().settings?.rightPanelCollapsed ?? false) } }).catch(() => {});
  }, [client, store]);
  const rightPinned = !web && (view.settings?.rightPanelPinned ?? false);
  const [botCard, setBotCard] = useState(false);
  const pinPanel = useCallback((pin: boolean) => {
    if (pin) setBotCard(false);
    if (pin && store.getView().settings?.rightPanelCollapsed) void client.request({ type: "settings.set", change: { key: "rightPanelCollapsed", value: false } }).catch(() => {});
    void client.request({ type: "settings.set", change: { key: "rightPanelPinned", value: pin } }).catch(() => {});
  }, [client, store]);
  // ⌃⌘I: folds or opens the pinned column; with none pinned it opens or closes the bot card.
  const toggleRightKey = useCallback(() => {
    if (store.getView().settings?.rightPanelPinned) toggleRight(); else setBotCard((open) => !open);
  }, [store, toggleRight]);
  return { collapsed, toggleRight, rightPinned, botCard, setBotCard, pinPanel, toggleRightKey };
}
