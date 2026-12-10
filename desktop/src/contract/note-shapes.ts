export const NOTE_PLUGIN = "botling.note";

export interface NoteRoute {
  /** "<fork key>/<name>" (a second route of one name in the same fork: "…/<name>#2"). */
  key: string;
  name: string;
  /** The line of its `<!-- route: … -->` (0-based). */
  line: number;
  /** The line its text stops before (the next route, the fork's end branch, an outer route's end or the end of the file). */
  end: number;
  forks: NoteFork[];
}

export interface NoteFork {
  /** Its name, after the key of the route it is in ("<route key>/<name>"; a second fork of one name there: "…#2"). */
  key: string;
  name: string;
  /** The line of its `<!-- branch: … -->`. */
  line: number;
  /** The line of its `<!-- end branch -->`; null: it has none and runs to the end of the route around it or the file. */
  end: number | null;
  routes: NoteRoute[];
}

export interface NoteCard {
  /** `note/<16 hex>-<n>`: from its name and command, the nth such card in the note; the same card keeps it while the note changes around it. */
  key: string;
  /** Its first and last line (0-based). */
  line: number;
  endLine: number;
  name: string;
  /** Its own `command="…"`; null without (an empty one still runs its component's Command: `notes.cards` says which). */
  command: string | null;
  /** refresh="10m" in seconds (1 s to 1 h); null without one or past an hour. */
  refresh: number | null;
  /** The JSON inside it ("null" when empty). */
  data: string;
  /** Every attribute, names lowercased (width="full", id, …). */
  attributes: Record<string, string>;
  /** Its text exactly as the note has it. */
  source: string;
  /** The key of the innermost route it is in; null: shared. */
  route: string | null;
}

/** A step of where an item sits: the fork and the route of it the item is in. */
export interface NotePathStep { fork: string; forkId: string; route: string; routeId: string }
