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

export type Place = { id: string | null; focus: boolean; reading: boolean; top: number; quote: number };

/** A stored place as this panel writes it, or null for anything else. */
export function readPlace(value: unknown): Place | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id : raw.id === null ? null : undefined;
  if (id === undefined) return null;
  const offset = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  return { id, focus: raw.focus === true, reading: raw.reading === true, top: offset(raw.top), quote: offset(raw.quote) };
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
      if (!last || place.id !== last.id || place.focus !== last.focus || place.reading !== last.reading) return save();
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
 * Whether the user last opened or folded a ticket's progress, kept per ticket: one choice made while a question runs
 * (`run`), one made on an answered question (`done`). A running question is open and an answered one folded unless
 * the user chose otherwise, so a question folds by itself when it is answered, and stays open once the user opens it
 * again. A click before the storage answers wins for that ticket; a failing storage keeps the choices for this mount.
 */
export type ProgressChoice = { run?: boolean; done?: boolean };

export function progressMemory(storage: Storage | undefined, botId: string, loaded: () => void) {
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
      if (typeof done === "boolean") choice.done = done;
      choices.set(id, choice);
      changed = true;
    }
    if (changed) loaded();
  }, () => { /* not kept: the defaults */ });
  /** Whether ticket `id`'s progress is open, for a running (`done` false) or an answered question. */
  const open = (id: string, done: boolean) => choices.get(id)?.[done ? "done" : "run"] ?? !done;
  /** The user clicked: flips it and writes every ticket's choices. */
  function toggle(id: string, done: boolean) {
    const next = !open(id, done);
    choices.set(id, { ...choices.get(id), [done ? "done" : "run"]: next });
    touched.add(id);
    const value = Object.fromEntries(choices);
    Promise.resolve().then(() => storage?.set(key, value)).catch(() => { /* kept for this mount only */ });
  }
  return { open, toggle };
}
