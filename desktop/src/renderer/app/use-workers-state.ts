import { useCallback, useRef, useState } from "react";
import type { WorkspaceStore } from "../store";
import { readSeenFailed, writeSeenFailed, type AskWorker } from "../worker-panel";

/**
 * Navigation v5: the workers badge's menu (open for the bot on screen), the failed workers whose log you opened (the badge stops showing them as
 * failed), and the worker "Ask <owner>" shows as a reference in that owner's input box. A worker opens in the main area, like a left-column click.
 */
export function useWorkersState(store: WorkspaceStore) {
  const [workersMenu, setWorkersMenu] = useState<string | null>(null);
  // ⌘⇧W on a watched worker: the menu to keep open once the chat is back (the move would otherwise close it).
  const workersMenuPending = useRef<string | null>(null);
  const [seenFailed, setSeenFailed] = useState<ReadonlySet<string>>(() => readSeenFailed());
  const seeWorker = useCallback((workerId: string) => setSeenFailed((seen) => {
    if (seen.has(workerId)) return seen;
    const next = new Set(seen).add(workerId);
    writeSeenFailed(next);
    return next;
  }), []);
  // "Ask <owner>": the worker shown as a reference in that owner's input box until you send or ×.
  const [askAbout, setAskAbout] = useState<{ botId: string; worker: AskWorker; ownerName: string } | null>(null);
  // The badge and ⌘⇧W open or close the menu; ⌘⇧W on a worker shown in the main area goes back to the chat with the menu open.
  const toggleWorkers = useCallback(() => {
    const shown = store.getView().chat?.botId;
    if (!shown) return;
    if (store.getView().subagent) { workersMenuPending.current = shown; store.watch(null); setWorkersMenu(shown); return; }
    setWorkersMenu((open) => (open === shown ? null : shown));
  }, [store]);
  return { workersMenu, setWorkersMenu, workersMenuPending, seenFailed, seeWorker, askAbout, setAskAbout, toggleWorkers };
}
