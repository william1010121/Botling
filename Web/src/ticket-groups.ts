// How the chat pane and the 研究工單 tab group one list of tickets. No Node: both pages bundle it.

/** 進行中, 等你, 有結論, in this order. */
export const STATE_GROUPS = ["open", "waiting", "done"] as const;

/** A group's tickets with each child under its parent, when the parent is in the same group. */
export function ticketTree<T extends { id: string; parent: string | null }>(rows: readonly T[]): { item: T; depth: number }[] {
  const here = new Set(rows.map(row => row.id));
  const out: { item: T; depth: number }[] = [];
  const add = (item: T, depth: number) => {
    out.push({ item, depth });
    for (const child of rows.filter(row => row.parent === item.id)) add(child, Math.min(depth + 1, 4));
  };
  for (const item of rows.filter(row => !row.parent || !here.has(row.parent))) add(item, 0);
  return out;
}
