// What the research tickets panel remembers on this device, in the frame's per-device shell storage (`ccb.storage`,
// panel-page.ts / shell/storage.ts, this plugin's namespace only): whether the question tree is folded (one layout for
// the device, `RAIL_KEY`), and per project the last place: the ticket that was open (or none: the list or the board),
// the view, reading mode and scroll offsets (`PLACE_KEY + botId`, one small value each).

type Storage = { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<unknown> };

/** Whether the question tree is folded: one layout for this device, like the app's own left column (`railCollapsed`). */
export const RAIL_KEY = "railCollapsed";

/**
 * The fold survives tickets, tabs, chats and restarts. `fold()` marks a click; a click made before the storage answers
 * wins over the stored value, so `read` then calls `folded` only when no click came first. A failing storage keeps
 * the tree open (read) or the fold for this mount only (write).
 */
export function foldMemory(storage: Storage | undefined, folded: () => void) {
  let touched = false;
  const read = Promise.resolve().then(() => storage?.get(RAIL_KEY)).then(value => {
    if (!touched && value === true) folded();
  }, () => { /* not kept: the tree starts open */ });
  return {
    read,
    /** A click: `changed` when the fold now differs, which is then written. */
    fold(next: boolean, changed: boolean) {
      touched = true;
      if (changed) Promise.resolve().then(() => storage?.set(RAIL_KEY, next)).catch(() => { /* kept for this mount only */ });
    },
  };
}

/** The key prefix; the project's bot id follows, so each project has its own place. */
export const PLACE_KEY = "lastTicket:";
/** Scrolling settles this long before the place is written, so the storage gets one write, not one per scroll event. */
export const PLACE_SAVE_MS = 300;

export type Place = { id: string | null; focus: boolean; reading: boolean; top: number; quote: number; byTopic?: true };

/** A stored place as this panel writes it, or null for anything else. */
export function readPlace(value: unknown): Place | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id : raw.id === null ? null : undefined;
  if (id === undefined) return null;
  const offset = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  return { id, focus: raw.focus === true, reading: raw.reading === true, top: offset(raw.top), quote: offset(raw.quote), ...(raw.byTopic === true ? { byTopic: true as const } : {}) };
}

/**
 * Reads the project's place once, then writes `current()` whenever it changes: a new ticket, view or reading mode at
 * once (the frame can be unmounted with no warning: switching to the chat removes it, and its dispose never runs), a
 * scroll after PLACE_SAVE_MS of quiet. A pending scroll is written when the page is hidden (`pagehide`, best effort) or
 * the panel closes. Nothing is written before the read has answered (or failed), so a default drawn meanwhile never
 * overwrites the stored place; an unchanged place is not written again. A failing storage keeps it for this mount only.
 */
export function placeMemory(storage: Storage | undefined, botId: string, current: () => Place) {
  const key = PLACE_KEY + botId;
  let known = false, closed = false, written = "", last: Place | null = null, timer = 0;
  const read = Promise.resolve().then(() => storage?.get(key)).then(readPlace, () => null).then(place => {
    known = true;
    if (place) { written = JSON.stringify(place); last = place; }
    return place;
  });
  function save() {
    clearTimeout(timer);
    timer = 0;
    const place = current(), text = JSON.stringify(place);
    if (text === written) return;
    written = text;
    last = place;
    Promise.resolve().then(() => storage?.set(key, place)).catch(() => { /* kept for this mount only */ });
  }
  /** A scroll waiting for quiet is written now. */
  function flush() { if (timer) save(); }
  addEventListener("pagehide", flush);
  return {
    /** The stored place, or null (none, not a place, or the storage failed). */
    read,
    /** Something may have changed: the ticket, view or reading mode is written now, only the scroll waits. */
    remember() {
      if (!known || closed) return;
      const place = current();
      if (!last || place.id !== last.id || place.focus !== last.focus || place.byTopic !== last.byTopic || place.reading !== last.reading) return save();
      clearTimeout(timer);
      timer = window.setTimeout(save, PLACE_SAVE_MS);
    },
    /** The panel closes: a pending write happens now, later ones not at all. */
    close() {
      flush();
      closed = true;
      removeEventListener("pagehide", flush);
    },
  };
}

/** The key prefix of the progress folds; the project's bot id follows (ticket ids are per project). */
export const PROGRESS_KEY = "progressOpen:";

/**
 * Whether the user opened or folded a ticket's progress: one choice per ticket for its running question (`run`), and the
 * answered questions the user opened (`done`, their numbers). A running question is open and an answered one folded
 * unless the user chose otherwise, so a question folds by itself when it is answered and stays open once the user opens
 * it again. A click before the storage answers wins for that ticket; a failing storage keeps the choices for this mount.
 * Each write drops the tickets `known()` no longer lists.
 */
export type ProgressChoice = { run?: boolean; done?: number[] };

export function progressMemory(storage: Storage | undefined, botId: string, loaded: () => void, known: () => Iterable<string>) {
  const key = PROGRESS_KEY + botId;
  const choices = new Map<string, ProgressChoice>(), touched = new Set<string>();
  Promise.resolve().then(() => storage?.get(key)).then(value => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    let changed = false;
    for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
      if (touched.has(id) || !/^T-\d{1,9}$/.test(id) || !raw || typeof raw !== "object") continue;
      const { run, done } = raw as Record<string, unknown>;
      const choice: ProgressChoice = {};
      if (typeof run === "boolean") choice.run = run;
      if (Array.isArray(done)) choice.done = done.filter((n): n is number => Number.isInteger(n) && n > 0);
      choices.set(id, choice);
      changed = true;
    }
    if (changed) loaded();
  }, () => { /* not kept: the defaults */ });
  /** Whether question `n` of ticket `id` shows its progress open, running (`done` false) or answered. */
  const open = (id: string, n: number, done: boolean) =>
    done ? choices.get(id)?.done?.includes(n) ?? false : choices.get(id)?.run ?? true;
  /** The user clicked: flips it and writes the choices of the tickets that still exist. */
  function toggle(id: string, n: number, done: boolean) {
    const choice = { ...choices.get(id) };
    if (done) {
      const rest = (choice.done ?? []).filter(m => m !== n);
      choice.done = open(id, n, true) ? rest : [...rest, n];
    } else choice.run = !open(id, n, false);
    choices.set(id, choice);
    touched.add(id);
    const live = new Set(known());
    for (const ticket of choices.keys()) if (!live.has(ticket)) choices.delete(ticket);
    const value = Object.fromEntries(choices);
    Promise.resolve().then(() => storage?.set(key, value)).catch(() => { /* kept for this mount only */ });
  }
  return { open, toggle };
}

/** The key prefix of the unsent drafts; the project's bot id follows. One value: ticket id ("" = a new ticket) → draft. */
export const DRAFTS_KEY = "drafts:";
/** The least time between two writes: under the page's pace for a frame's calls (10 a second). */
export const DRAFT_GAP_MS = 150;

/**
 * The text boxes' unsent words, kept until sent or emptied: the app removes the panel with no warning, so each change is
 * written as it is made (at most one write per DRAFT_GAP_MS; a waiting one goes when the frame loses focus or a
 * shortcut is pressed). `stored()` are the ones from before, `edited` this mount's (an empty one removes the stored).
 * Nothing is written before the read has answered, so it never drops another ticket's draft.
 */
export function draftMemory<D extends { text: string }>(storage: Storage | undefined, botId: string, edited: Map<string | null, D>, valid: (value: unknown) => D | null, loaded: () => void) {
  const key = DRAFTS_KEY + botId, kept = new Map<string | null, D>();
  let known = false, last = 0, timer = 0;
  const read = Promise.resolve().then(() => storage?.get(key)).then(value => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [id, raw] of Object.entries(value)) { const draft = valid(raw); if (draft) kept.set(id || null, draft); }
    }
    // Only a table that was read is written over: after a failed read a write would wipe the other tickets' drafts.
    known = true;
  }, () => { /* not kept */ }).then(() => { loaded(); if (edited.size) save(); });
  function write(retry: boolean) {
    clearTimeout(timer);
    timer = 0;
    last = Date.now();
    const all = new Map([...kept, ...edited]);
    const value = Object.fromEntries([...all].filter(([, draft]) => draft.text).map(([id, draft]) => [id ?? "", draft]));
    Promise.resolve().then(() => storage?.set(key, value)).catch(() => { if (retry && !timer) timer = window.setTimeout(write, 1000, false); });
  }
  /** A draft changed: written now, or as soon as the pace allows. */
  function save() {
    if (!known || timer) return;
    const wait = last + DRAFT_GAP_MS - Date.now();
    if (wait <= 0) write(true);
    else timer = window.setTimeout(write, wait, true);
  }
  const flush = () => { if (timer) write(true); };
  const onKey = (event: KeyboardEvent) => { if (event.metaKey || event.ctrlKey || event.altKey) flush(); };
  addEventListener("blur", flush);
  addEventListener("keydown", onKey, true);
  return {
    read, save,
    /** Written at once, whatever the pace: a send's request id is kept before the send. */
    saveNow() { if (known) write(true); },
    stored: (id: string | null) => kept.get(id),
    /** Sent: the ticket's box starts empty again. */
    forget(id: string | null) { kept.delete(id); edited.delete(id); if (known) write(true); },
    close() { flush(); removeEventListener("blur", flush); removeEventListener("keydown", onKey, true); },
  };
}
