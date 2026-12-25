// The program part's half of draft.js: it keeps the words the Note tab has not saved yet, and saves them when the tab
// stops (it was removed, or could not save). Never over a newer note: a save is always based on the version the words
// were typed on, and words that are refused are kept and offered when the tab opens the note again.
import type { BotlingApi } from "../../../plugin-sdk/host";

/** Quiet time before the program part saves: longer than the tab's own save (SAVE_MS), which goes first, and than
 *  the time between two drafts (DRAFT_MAX_MS). */
export const DRAFT_SAVE_MS = 3000;

type Held = { text: string; base: number; ed: string };

export function draftKeeper(api: BotlingApi, saveAfter = DRAFT_SAVE_MS) {
  const pending = new Map<string, Held & { timer: ReturnType<typeof setTimeout> }>();
  // The tab's own saves (version before -> after): words sent before the tab heard of a save are still based on it.
  const saved = new Map<string, { ed: string; next: Map<number, number> }>();
  const queues = new Map<string, Promise<unknown>>();
  const memory = new Map<string, Held | null>(); // kept words, also when the storage fails

  let storageWarned = false;

  const key = (botId: string) => `draft:${botId}`;
  const kept = (botId: string): Held | null => {
    if (memory.has(botId)) return memory.get(botId)!;
    const value = api.storage?.get?.(key(botId)) as Partial<Held> | null | undefined;
    return value && typeof value.text === "string" && typeof value.base === "number" ? { text: value.text, base: value.base, ed: String(value.ed ?? "") } : null;
  };
  const keep = (botId: string, value: Held | null) => {
    if (!value && !kept(botId)) return;
    memory.set(botId, value);
    try { api.storage?.set?.(key(botId), value); } catch {
      // Kept in memory. Said once, without the words.
      if (!storageWarned) { storageWarned = true; console.warn("botling.note: unsaved words could not be stored; kept in memory only"); }
    }
  };
  const queue = <T>(botId: string, run: () => Promise<T>): Promise<T> => {
    const next = (queues.get(botId) ?? Promise.resolve()).then(run, run);
    queues.set(botId, next.catch(() => {}));
    return next;
  };
  const drop = (botId: string) => {
    clearTimeout(pending.get(botId)?.timer);
    pending.delete(botId);
  };

  async function save(botId: string, text: string, base: number | undefined, ed: string) {
    const own = saved.get(botId);
    let from = base;
    while (from !== undefined && own?.ed === ed && own.next.has(from)) from = own.next.get(from);
    const result = await api.notes.write(botId, text, from === undefined ? {} : { base: from });
    if (result.saved) {
      if (base !== undefined && base !== result.mtime) {
        const chain = own?.ed === ed ? own : { ed, next: new Map<number, number>() };
        chain.next.set(base, result.mtime);
        if (from !== base) chain.next.set(from!, result.mtime);
        saved.set(botId, chain);
      }
      // Only the tab that holds the kept words (it was offered them) settles them.
      if (kept(botId)?.ed === ed) keep(botId, null);
    } else if (result.text !== text && base !== undefined) keep(botId, { text, base, ed });
    return result;
  }

  function settle(botId: string): Promise<void> {
    const held = pending.get(botId);
    if (!held) return queue(botId, async () => {});
    drop(botId);
    return queue(botId, async () => {
      try { await save(botId, held.text, held.base, held.ed); } catch { keep(botId, { text: held.text, base: held.base, ed: held.ed }); }
    });
  }

  return {
    /** The tab's words as they are now, based on version `base`. */
    draft(botId: string, text: string, base: number, ed: string) {
      const before = pending.get(botId);
      if (before && before.ed !== ed) void settle(botId);
      else clearTimeout(before?.timer);
      pending.set(botId, { text, base, ed, timer: setTimeout(() => void settle(botId), saveAfter) });
    },
    /** The tab's own save of the whole note: it carries everything sent before it. */
    write(botId: string, text: string, base: number | undefined, ed: string) {
      // Another tab's waiting words are saved first, not dropped.
      if (pending.has(botId) && pending.get(botId)!.ed !== ed) void settle(botId);
      else drop(botId);
      return queue(botId, async () => {
        try {
          return await save(botId, text, base, ed);
        } catch (error) {
          if (base !== undefined) keep(botId, { text, base, ed });
          throw error;
        }
      });
    },
    /** The tab opened the note: what waits is saved first; the answer is the words still not in it, now the tab's to settle. */
    async open(botId: string, ed: string): Promise<{ text: string; base: number } | null> {
      await settle(botId);
      const held = kept(botId);
      if (!held) return null;
      keep(botId, { ...held, ed });
      return { text: held.text, base: held.base };
    },
    /** The user took the other version. */
    discard(botId: string) {
      drop(botId);
      keep(botId, null);
    },
    /** The program part goes (an update, the app closing): what waits is kept for the next open. */
    dispose() {
      for (const [botId, held] of pending) keep(botId, { text: held.text, base: held.base, ed: held.ed });
      for (const botId of [...pending.keys()]) drop(botId);
    },
  };
}
