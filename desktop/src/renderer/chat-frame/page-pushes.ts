// What the chat page is told besides the chat's state: plugins' web parts, the component tokens they set and the app's keys.
// Moved out of ChatFrame.tsx unchanged; the frame calls this where those lines were, so its hooks run in the same order.
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from "react";
import { bindingsFor, commandBindings } from "../../contract/shortcuts";
import type { Client } from "../client";
import type { WorkspaceStore } from "../store";
import { keybindingsOf } from "../plugin-commands";
import type { nativeEditor } from "../editor-surface";
import type { ShellMessage } from "./protocol";
import { setComponentTokens } from "../../../../Web/src/component-tokens";

export function useChatPagePushes({ client, store, editor, postToChat, frame, ready, view }: {
  client: Client; store: WorkspaceStore; editor: () => ReturnType<typeof nativeEditor> | undefined; postToChat: (message: ShellMessage) => void;
  frame: RefObject<HTMLIFrameElement | null>; ready: RefObject<boolean>; view: { chat?: { botId: string } | null };
}) {
  // Plugins' web parts, asked for again whenever the library changes (only what changed reloads in the page).
  const plugins = useSyncExternalStore(store.subscribe, () => store.getView().plugins);
  const lastSpecs = useRef("");
  const pluginsFailed = useRef(false);
  const pluginsAsk = useRef(0);
  const pushPlugins = useCallback(() => {
    const seq = ++pluginsAsk.current;
    void client.request({ type: "plugins.web" }).then((result) => {
      if (seq === pluginsAsk.current) pluginsFailed.current = false;
      const text = JSON.stringify(result.specs);
      const target = frame.current?.contentWindow;
      if ((!editor() && !target) || !ready.current || text === lastSpecs.current) return;
      lastSpecs.current = text;
      const message: ShellMessage = { botling: "plugins", specs: result.specs };
      postToChat(message);
    }, () => { if (seq === pluginsAsk.current) pluginsFailed.current = true; });
  }, [client, editor, postToChat]);
  useEffect(() => { if (ready.current) pushPlugins(); }, [pushPlugins, plugins]);
  // Retry a failed plugins.web on chat switch without re-asking when the last ask succeeded.
  const shownBotId = view.chat?.botId;
  useEffect(() => { if (ready.current && pluginsFailed.current) pushPlugins(); }, [pushPlugins, shownBotId]);
  // The component tokens plugins set: this page's own pages (the Note tab's cards) are built with them from now on, and the chat page, which
  // draws the chat's, Board's and pins' frames, is told the whole set (again when it reloads), so frames on screen change at once.
  const tokenText = JSON.stringify(plugins?.componentTokens ?? {});
  const pushTokens = useCallback(() => postToChat({ botling: "componentTokens", tokens: store.getView().plugins?.componentTokens ?? {} }), [store, postToChat]);
  useEffect(() => { setComponentTokens(JSON.parse(tokenText)); if (ready.current) pushTokens(); }, [pushTokens, tokenText]);
  // The chat page relays the app's keys too, so it is told which they are (again when it reloads).
  const savedShortcuts = useSyncExternalStore(store.subscribe, () => store.getView().settings?.shortcuts);
  const shortcutBindings = useMemo(() => bindingsFor(savedShortcuts), [savedShortcuts]);
  const pluginKeys = useMemo(() => commandBindings(keybindingsOf(plugins), savedShortcuts), [plugins, savedShortcuts]);
  const pushShortcuts = useCallback(() => postToChat({ botling: "shortcuts", bindings: shortcutBindings, commands: pluginKeys }), [shortcutBindings, pluginKeys, postToChat]);
  useEffect(() => { if (ready.current) pushShortcuts(); }, [pushShortcuts]);
  return { lastSpecs, pushPlugins, pushTokens, pushShortcuts };
}
