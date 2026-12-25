// The right pane's rows (`waits.view`): this chat's workers that run or wait, and its own running background commands, with
// the newest line of the output the engine reported for each. Read only when the open pane asks; nothing is run or stored.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { WaitRow } from "../../contract/waits";
import type { Bot } from "../bot";
import type { BackgroundTask } from "../background-tasks";
import { cleanLine, tailLines } from "../live-sources/progress";
import { fromSwiftDate } from "../store/records";
import { STALL_MS } from "./running";

/** The most read from the end of an output file. */
const TAIL_BYTES = 8 * 1024;
const ROW_LIMIT = 60;
/** A change time not taken from the file is shown once it says something: unchanged this long. */
const SHOW_AFTER_MS = 60_000;
/** Antigravity's command status file (agy-mcp.ts): a header that is rewritten, then the output. */
const STATUS_HEADER = "status: ";
const STATUS_MARKER = "--- output (head and tail) ---\n";

interface Tail { line: string; mark: string; modified: number; rewritten: boolean }

/** The end of `path`: a regular file, not a link, never blocking. Null: it cannot be read. */
async function readTail(path: string): Promise<Tail | null> {
  let file: Awaited<ReturnType<typeof open>>;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const info = await file.stat();
    if (!info.isFile()) return null;
    const read = async (from: number, length: number) => {
      const bytes = Buffer.alloc(length);
      const { bytesRead } = await file.read(bytes, 0, length, from);
      return bytes.subarray(0, bytesRead).toString("utf8");
    };
    const rewritten = (await read(0, Math.min(info.size, STATUS_HEADER.length))) === STATUS_HEADER;
    const from = Math.max(0, info.size - TAIL_BYTES);
    let text = await read(from, info.size - from);
    if (rewritten) {
      const at = text.indexOf(STATUS_MARKER);
      if (at >= 0) text = text.slice(at + STATUS_MARKER.length);
    }
    const line = tailLines(text).map(each => cleanLine(each)).findLast(Boolean) ?? "";
    return { line, mark: createHash("sha1").update(text).digest("hex"), modified: info.mtimeMs, rewritten };
  } catch {
    return null;
  } finally {
    await file.close().catch(() => {});
  }
}

export type WaitsHost = Readonly<Pick<Bot, "records" | "members">> & { readonly subagentRowBook: Pick<Bot["subagentRowBook"], "subagentRows"> };

interface Seen { mark: string; at: number; exact: boolean }

export class BotWaits {
  /** For a rewritten status file, whose own time says nothing: its output as last read, and since when. */
  private readonly seen = new Map<string, Seen>();

  constructor(private readonly bot: WaitsHost, private readonly now: () => number = Date.now) {}

  async rows(): Promise<WaitRow[]> {
    const found: { row: WaitRow; file?: string }[] = [];
    const workers = new Set<string>();
    for (const worker of this.bot.subagentRowBook.subagentRows()) {
      if (worker.subBot || (worker.status !== "running" && !worker.wait)) continue;
      workers.add(worker.id);
      const member = this.bot.members.find(one => one.subagents.get(worker.id));
      const record = member?.subagents.get(worker.id);
      const base = { id: worker.id, kind: "worker" as const, name: cleanLine(worker.title, 200), startedAt: worker.startedAt };
      const on = worker.status === "running" ? worker.waitingOn : undefined;
      if (worker.status !== "running" && worker.wait) {
        found.push({ row: { ...base, real: true, on: { type: "check", text: cleanLine(worker.wait.label) },
          ...(worker.wait.lastCheck !== null ? { lastCheck: worker.wait.lastCheck } : {}), ...(worker.wait.broken ? { broken: true as const } : {}) } });
      } else if (on) {
        // A satellite's worker reports a path on its own machine: never read here.
        const file = record && !member!.subagents.satelliteOf?.(worker.id) ? member!.subagents.waitOutputOf(record) : undefined;
        found.push({ row: { ...base, startedAt: on.since, real: true,
          on: { type: on.kind === "monitorRunning" ? "monitor" : on.kind, text: cleanLine(on.title) } }, ...(file ? { file } : {}) });
      } else {
        const step = record?.steps.findLast(one => !!one.title.trim());
        found.push({ row: { ...base, real: false, on: { type: "working", text: step ? cleanLine(step.title) : "" } } });
      }
    }
    for (const message of this.bot.records) {
      const tasks = Array.isArray(message.backgroundTasks) ? message.backgroundTasks as (BackgroundTask | null)[] : [];
      for (const task of tasks) {
        if (task?.status !== "running" || (task.kind !== "command" && task.kind !== "monitor")) continue;
        // A listed worker's own command is that worker's row.
        if (task.owner && workers.has(task.owner.id)) continue;
        const name = cleanLine(task.title || task.detail || "", 200);
        found.push({ row: { id: `task:${message.id}:${task.id}`, kind: "command", name, real: true,
          on: { type: task.kind, text: cleanLine(task.detail || task.title || "") }, startedAt: Math.round(fromSwiftDate(task.startedAt)) },
          ...(task.outputFile ? { file: task.outputFile } : {}) });
      }
    }
    // What really waits comes first.
    found.sort((a, b) => Number(b.row.real) - Number(a.row.real));
    const shown = found.slice(0, ROW_LIMIT);
    await Promise.all(shown.map(async ({ row, file }) => { if (file) await this.output(row, file); }));
    const kept = new Set(shown.map(({ row, file }) => `${row.id}\n${file}`));
    for (const key of this.seen.keys()) if (!kept.has(key)) this.seen.delete(key);
    return shown.map(({ row }) => row);
  }

  private async output(row: WaitRow, path: string): Promise<void> {
    const tail = await readTail(path);
    if (!tail) return;
    const now = this.now();
    row.output = true;
    if (tail.line) row.line = tail.line;
    let changed: number | undefined = tail.modified;
    if (tail.rewritten) {
      const key = `${row.id}\n${path}`, before = this.seen.get(key);
      const seen: Seen = !before ? { mark: tail.mark, at: tail.line ? now : row.startedAt, exact: !tail.line }
        : before.mark === tail.mark ? before : { mark: tail.mark, at: now, exact: true };
      this.seen.set(key, seen);
      changed = seen.exact || now - seen.at >= SHOW_AFTER_MS ? seen.at : undefined;
    }
    if (changed === undefined) return;
    row.changedAt = Math.round(changed);
    if (now - changed >= STALL_MS) row.stalled = true;
  }
}

const BY_BOT = new WeakMap<Bot, BotWaits>();
/** The bot's rows, made on first use. */
export function waitsOf(bot: Bot): BotWaits {
  let made = BY_BOT.get(bot);
  if (!made) BY_BOT.set(bot, made = new BotWaits(bot));
  return made;
}
