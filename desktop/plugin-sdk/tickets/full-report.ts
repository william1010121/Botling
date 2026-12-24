// The full report of a ticket, and what the tab reads beside the attached report: earlier reports kept in
// `T-xx/versions/<name>/` before a full report replaces report.md, the reports of merged tickets under `T-xx/merged/`,
// and the ticket the chat pane asked the tab to open.
import { lstatSync, mkdirSync, readdirSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../storage";
import { readFile } from "./files";
import { readFull, writeFull, type FullReport } from "./full-file";
import { change, directory, idSchema, projectRoot, ticketDir, type ReportFolder } from "./store";

const REPORT_FILES = ["report.md", "report.html"] as const;
const VERSION_NAME = /^\d{8}-\d{9}(?:-\d+)?$/;
const PART_NAME = /^(T-\d{2,10})(?:-\d+)?$/;
const FILE_LIMIT = 2 * 1024 * 1024;

const isDir = (path: string) => !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
const fileTime = (path: string) => {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() ? stat.mtimeMs : null;
};
const names = (path: string) => {
  try { return isDir(path) ? readdirSync(path) : []; }
  catch { return []; }
};

/** When the report in `dir` (and its cards) was last written; null without one. */
export function reportTime(dir: string): number | null {
  const own = REPORT_FILES.map(name => fileTime(join(dir, name))).find(time => time !== null);
  if (own === undefined || own === null) return null;
  const cards = join(dir, "cards");
  return Math.max(own, ...names(cards).map(name => fileTime(join(cards, name)) ?? 0));
}

/** The folder of each merged ticket in `parts`' order (a number merged twice has two), or null. */
export function partFolders(folder: string, id: string, parts: readonly string[]): (string | null)[] {
  if (!parts.length) return [];
  const found = new Map<string, string[]>();
  const walk = (dir: string, depth: number) => {
    const merged = join(dir, "merged");
    for (const name of names(merged).sort()) {
      const own = PART_NAME.exec(name)?.[1], at = join(merged, name);
      if (!own || !isDir(at)) continue;
      found.set(own, [...found.get(own) ?? [], at]);
      if (depth < 8) walk(at, depth + 1);
    }
  };
  walk(join(folder, ".bot", "tickets", idSchema.parse(id)), 0);
  return parts.map(part => found.get(part)?.shift() ?? null);
}

/** Kept reports, newest first. */
export function versionsOf(dir: string): { name: string; at: string; full: boolean }[] {
  const base = join(dir, "versions");
  return names(base).filter(name => VERSION_NAME.test(name)).sort().reverse().slice(0, 30).flatMap(name => {
    const time = isDir(join(base, name)) ? reportTime(join(base, name)) : null;
    return time === null ? [] : [{ name, at: new Date(time).toISOString(), full: fileTime(join(base, name, "full")) !== null }];
  });
}

const same = (path: string, identity: { dev: number; ino: number }, message: string) => () => {
  const now = lstatSync(path, { throwIfNoEntry: false });
  if (!now || now.dev !== identity.dev || now.ino !== identity.ino) throw new Error(message);
};

/**
 * The folder a report other than the attached one is read from: `part:<n>` (the n-th merged ticket, `parts` in chat's
 * order) or `version:<name>`. Null when it is not there.
 */
export function reportFolder(folder: string, id: string, from: string, parts: readonly string[]): ReportFolder | null {
  const root = projectRoot(folder), own = ticketDir(root, id, false);
  if (!own) return null;
  const part = /^part:(\d{1,3})$/.exec(from), version = /^version:(.+)$/.exec(from)?.[1];
  const path = part ? partFolders(root, id, parts)[Number(part[1])]
    : version && VERSION_NAME.test(version) && isDir(join(own.path, "versions")) ? join(own.path, "versions", version) : null;
  const stat = path ? lstatSync(path, { throwIfNoEntry: false }) : undefined;
  return path && stat?.isDirectory() ? { path, check: same(path, stat, "Report directory changed.") } : null;
}

/** Copies the attached report and its cards to `versions/`, before a full report takes its place. */
function keep(dir: string, full: boolean, at: Date) {
  const file = REPORT_FILES.find(name => fileTime(join(dir, name)) !== null);
  if (!file) return;
  const base = join(dir, "versions");
  directory(base, true);
  const stamp = at.toISOString().replace(/[-:.TZ]/g, "").replace(/^(\d{8})(\d{9})$/, "$1-$2");
  let name = stamp;
  for (let n = 2; lstatSync(join(base, name), { throwIfNoEntry: false }); n++) name = `${stamp}-${n}`;
  const to = join(base, name);
  mkdirSync(to);
  const copy = (from: string, target: string) => {
    const text = readFile(from, FILE_LIMIT, () => {});
    if (text === null) return;
    const time = statSync(from);
    writeFileAtomic(target, text);
    // The copy keeps the time the report was written.
    utimesSync(target, time.atime, time.mtime);
  };
  const cards = join(dir, "cards");
  if (isDir(cards)) {
    mkdirSync(join(to, "cards"));
    for (const card of names(cards)) if (card.endsWith(".html") && fileTime(join(cards, card)) !== null) copy(join(cards, card), join(to, "cards", card));
  }
  copy(join(dir, file), join(to, file));
  if (full) writeFileAtomic(join(to, "full"), "");
}

/**
 * A full report is about to be written on the first of `tickets`: the report it has is kept, and the tab shows it under
 * way. Asked again while one is under way (the tab's press, then the coordinator's export), nothing is kept twice.
 */
export function beginFullReport(folder: string, tickets: readonly string[], delivery?: FullReport["delivery"]): Promise<void> {
  const [first] = tickets;
  if (!first) return Promise.reject(new Error("No ticket."));
  return change(folder, store => {
    const dir = ticketDir(store.root, first, false);
    if (!dir) throw new Error(`There is no ticket ${first}.`);
    const full = readFull(dir.path), pending = full && !full.writtenAt && !full.dismissed ? full : null;
    const at = new Date();
    if (!pending) keep(dir.path, !!full?.writtenAt, at);
    writeFull(dir.path, {
      version: 1, requestedAt: pending?.requestedAt ?? at.toISOString(), tickets: [...tickets],
      ...(delivery ?? pending?.delivery ? { delivery: delivery ?? pending!.delivery } : {}),
    });
  });
}

/** How the tab's request reached the coordinator, or the user taking the progress line away. */
export function updateFullReport(folder: string, id: string, fields: Pick<Partial<FullReport>, "delivery" | "dismissed">): Promise<void> {
  return change(folder, store => {
    const dir = ticketDir(store.root, id, false);
    const full = dir && readFull(dir.path);
    if (dir && full) writeFull(dir.path, { ...full, ...fields });
  });
}

const FOCUS = ".focus.json";
/** A press older than this opens nothing: the tab was not there to take it. */
const FOCUS_MS = 60_000;

/** The chat pane's arrow: the ticket the tab is to open. */
export function askFocus(folder: string, id: string): Promise<void> {
  return change(folder, store => {
    directory(join(store.root, ".bot", "tickets"), true);
    writeFileAtomic(join(store.root, ".bot", "tickets", FOCUS), JSON.stringify({ id: idSchema.parse(id), at: Date.now() }) + "\n");
  });
}

/** The ticket asked for, once. */
export function takeFocus(folder: string): string | null {
  const path = join(projectRoot(folder), ".bot", "tickets", FOCUS);
  try {
    const raw = readFile(path, 1024, () => {});
    if (raw === null) return null;
    unlinkSync(path);
    const { id, at } = JSON.parse(raw) as { id?: unknown; at?: unknown };
    return typeof at === "number" && Date.now() - at < FOCUS_MS && idSchema.safeParse(id).success ? id as string : null;
  } catch { return null; }
}
