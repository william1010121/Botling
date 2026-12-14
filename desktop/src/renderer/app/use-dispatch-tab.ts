import { useCallback, useRef, useState } from "react";
import type { TaskFilter } from "../dispatch-model";

export interface DispatchMemory {
  filter: TaskFilter;
  folded: Set<string>;
  expanded?: string;
  scroll: number;
  treeScroll: number;
  treeSearch?: string;
}

// A transient desktop page. Opening a different project's overview never selects its chat,
// acknowledges its unread reports or writes a tab preference.
export function useDispatchTab(botId: string | undefined, watching: string | null) {
  const [visit, setVisit] = useState<{ botId?: string; watching: string | null; root: string; memory: DispatchMemory }>();
  const memories = useRef(new Map<string, DispatchMemory>());
  const open = useCallback((root: string) => {
    const memory = memories.current.get(root) ?? { filter: { path: root }, folded: new Set<string>(), scroll: 0, treeScroll: 0 };
    memories.current.set(root, memory);
    setVisit({ botId, watching, root, memory });
  }, [botId, watching]);
  const close = useCallback(() => setVisit(undefined), []);
  const current = visit?.botId === botId && visit?.watching === watching ? visit : undefined;
  if (visit && !current) setVisit(undefined);
  return { current, open, close };
}
