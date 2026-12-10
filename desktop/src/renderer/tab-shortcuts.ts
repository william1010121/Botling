import { tabShortcutFor } from "../contract/shortcuts";

export const TAB_SHORTCUT_EVENT = "botling:tab-shortcut";

export function dispatchTabShortcut(command: unknown): boolean {
  const action = tabShortcutFor(command);
  return action !== null && !window.dispatchEvent(new CustomEvent(TAB_SHORTCUT_EVENT, { cancelable: true, detail: action }));
}
