// Read-only historical replay of worker cards kept in older chat.json records (`ChatRecord.workerCards`).
// No new worker cards are created or started; this module only reads, validates, and projects stored cards
// so existing chats render cleanly without errors.
import { lstatSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

/** The most cards of one chat line read back from chat.json. */
const CARDS_READ_MAX = 1_000;
/** Components of one report kept on a card. */
export const CARD_SHOWS_MAX = 10;
/** How long a historical card waited for a component before marking it late. */
export const CARD_WAIT_MAX_MS = 30 * 60_000;

export type WorkerCardStatus = "starting" | "running" | "done" | "failed" | "stopped" | "interrupted";
const STATUSES: ReadonlySet<string> = new Set<WorkerCardStatus>(["starting", "running", "done", "failed", "stopped", "interrupted"]);

/** A component of a stored card report: its name, JSON data, and optional script command. */
export interface CardShow { name: string; data: string; at?: number; command?: string; refresh?: number }

/** What a historical card worker asked Maintainer for. */
export interface CardWant { kind: "need" | "usage"; name: string; request: string }

/** One historical card, as chat.json keeps it. */
export interface WorkerCardRecord {
  /** Its own id (a lower-case UUID). */
  id: string;
  title: string;
  /** What the worker was asked. */
  prompt: string;
  /** Where in the reply's text it is drawn (UTF-16); absent: after the text. */
  at?: number;
  /** The worker's task id. */
  taskId?: string;
  status: WorkerCardStatus;
  /** The worker's run the card shows (0 until it starts). */
  run: number;
  /** The words of the latest finished run's report. */
  text?: string;
  shows?: CardShow[];
  /** Why it did not start, or how its run ended badly. */
  error?: string;
  wants?: CardWant;
  asked?: boolean;
  askedAt?: number;
  rejected?: string;
  rejectedTold?: boolean;
  invalid?: string;
  invalidRun?: number;
  invalidTold?: boolean;
  model?: string;
  earlier?: string[];
}

const UNNAMED_CARD_ASK = "chart-request-";
const EARLIER_MAX = 20;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** The cards of a stored record, the valid ones only (a record from another build keeps its message). */
export function readCards(value: unknown): WorkerCardRecord[] {
  if (!Array.isArray(value)) return [];
  const cards: WorkerCardRecord[] = [];
  for (const each of value.slice(0, CARDS_READ_MAX)) {
    if (!isObject(each) || typeof each.id !== "string" || !ID.test(each.id) || typeof each.title !== "string" || typeof each.prompt !== "string") continue;
    if (typeof each.status !== "string" || !STATUSES.has(each.status) || typeof each.run !== "number" || !Number.isInteger(each.run) || each.run < 0) continue;
    const shows = Array.isArray(each.shows) ? each.shows.flatMap((show): CardShow[] => (isObject(show) && typeof show.name === "string" && typeof show.data === "string"
      ? [{ name: show.name, data: show.data, ...(typeof show.at === "number" && Number.isInteger(show.at) && show.at >= 0 ? { at: show.at } : {}),
        ...(typeof show.command === "string" && show.command && show.command.length <= 2_000 ? { command: show.command } : {}),
        ...(typeof show.refresh === "number" && Number.isInteger(show.refresh) && show.refresh >= 1 && show.refresh <= 3600 ? { refresh: show.refresh } : {}) }] : [])).slice(0, CARD_SHOWS_MAX) : [];
    const wants: CardWant | null = isObject(each.wants) && typeof each.wants.name === "string" && typeof each.wants.request === "string" && each.wants.name && each.wants.request
      ? { kind: each.wants.kind === "need" ? "need" : each.wants.kind === "usage" ? "usage" : each.wants.name.startsWith(UNNAMED_CARD_ASK) ? "need" : "usage", name: each.wants.name.slice(0, 100), request: each.wants.request.slice(0, 4_000) } : null;
    cards.push({
      id: each.id, title: each.title, prompt: each.prompt, status: each.status as WorkerCardStatus, run: each.run,
      ...(typeof each.at === "number" && Number.isInteger(each.at) && each.at >= 0 ? { at: each.at } : {}),
      ...(typeof each.taskId === "string" && each.taskId ? { taskId: each.taskId } : {}),
      ...(typeof each.text === "string" ? { text: each.text } : {}),
      ...(shows.length ? { shows } : {}),
      ...(typeof each.error === "string" && each.error ? { error: each.error } : {}),
      ...(wants ? { wants, ...(each.asked === true ? { asked: true, ...(typeof each.askedAt === "number" && Number.isFinite(each.askedAt) ? { askedAt: each.askedAt } : {}) } : {}) } : {}),
      ...(typeof each.rejected === "string" && each.rejected ? { rejected: each.rejected.slice(0, 2_000), ...(each.rejectedTold === true ? { rejectedTold: true } : {}) } : {}),
      ...(typeof each.invalid === "string" && each.invalid ? { invalid: each.invalid.slice(0, 2_000), ...(typeof each.invalidRun === "number" && Number.isInteger(each.invalidRun) && each.invalidRun >= -1 ? { invalidRun: each.invalidRun } : {}), ...(each.invalidTold === true ? { invalidTold: true } : {}) } : {}),
      ...(typeof each.model === "string" && each.model ? { model: each.model.slice(0, 40) } : {}),
      ...(Array.isArray(each.earlier) && each.earlier.some((id) => typeof id === "string" && id) ? { earlier: each.earlier.filter((id): id is string => typeof id === "string" && !!id).slice(-EARLIER_MAX) } : {}),
    });
  }
  return cards;
}

/** A card's waiting state for historical replay: "component" while waiting, "late" after `CARD_WAIT_MAX_MS`. */
export function cardWaiting(card: Pick<WorkerCardRecord, "status" | "wants" | "asked" | "askedAt">, now: number): "component" | "late" | undefined {
  if (card.status !== "done" || !card.wants || !card.asked) return undefined;
  return typeof card.askedAt === "number" && now - card.askedAt > CARD_WAIT_MAX_MS ? "late" : "component";
}

/**
 * A card's text as two parts: the worker's words, and the ⚠ warning appended at the end (only when the card says
 * a command was rejected or a component's JSON was still wrong).
 */
export function splitCardWarning(card: Pick<WorkerCardRecord, "text" | "rejected" | "invalid">): { words: string; warning?: string } {
  const text = card.text ?? "";
  if (!card.rejected && !card.invalid) return { words: text };
  const join = text.lastIndexOf("\n\n⚠ ");
  if (join >= 0) return { words: text.slice(0, join), warning: text.slice(join + 2) };
  return text.startsWith("⚠ ") ? { words: "", warning: text } : { words: text };
}

/** The real path of `path`, or of its nearest existing ancestor with the rest of the name put back. */
function realOrNearest(path: string): string {
  let at = resolve(path);
  const rest: string[] = [];
  for (let depth = 0; depth < 64; depth++) {
    try { return join(realpathSync.native(at), ...rest.reverse()); } catch { /* not there yet, or a link that leads nowhere */ }
    try { lstatSync(at); return "\0unresolved"; } catch { /* not there yet: its parent */ }
    const parent = resolve(at, "..");
    if (parent === at) break;
    rest.push(basename(at));
    at = parent;
  }
  return resolve(path);
}

/** The only commands a historical card keeps: a script under the card scripts folder, run by python3, node or bash with plain arguments. Null otherwise. */
export function cardScriptCommand(command: string, rules: { scriptsDir: string; folder: string }): string | null {
  const text = command.trim();
  if (!text || text.length > 2_000 || /[\u0000-\u001f\u007f]/.test(text)) return null;
  const parsed = /^(python3?|node|bash|sh) +([^\s"'`;&|<>$()\\*?{}!#~]+)((?: +[A-Za-z0-9_./=:,@%+-]+)*)$/.exec(text);
  if (!parsed) return null;
  const path = parsed[2]!;
  if (path.split("/").includes("..")) return null;
  const full = resolve(isAbsolute(path) ? path : resolve(rules.folder, path));
  const root = resolve(rules.scriptsDir);
  if (!full.startsWith(`${root}${sep}`) || parsed[3]!.split(" ").some((arg) => arg.split("/").includes(".."))) return null;
  const inside = relative(resolve(rules.folder), root);
  const realRoot = inside && !inside.startsWith("..") && !isAbsolute(inside) ? join(realOrNearest(rules.folder), inside) : realOrNearest(root);
  return realOrNearest(full).startsWith(`${realRoot}${sep}`) ? text : null;
}
