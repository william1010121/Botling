// The right pane's rows (`waits.view`): this chat's workers that run or wait, and its own running background commands, with
// the newest line of the output the engine reported for each. Read only when the open pane asks; nothing is run or stored.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { WaitRow } from "../../contract/waits";
import { isWorkerType } from "../agent/workers";
import type { Bot } from "../bot";
import type { BackgroundTask } from "../background-tasks";
import { cleanLine, rowProgress, tailLines } from "../live-sources/progress";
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

interface Tail { line: string; progress: WaitRow["progress"]; mark: string; modified: number; rewritten: boolean }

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
    return { line, progress: rowProgress(text).progress, mark: createHash("sha1").update(text).digest("hex"), modified: info.mtimeMs, rewritten };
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

  /** The background work the bot has on record: its replies', and its turn under way's (kept there until it ends), each once. */
  private tasks(): BackgroundTask[] {
    const all = [...this.bot.members.flatMap(member => member.turn?.tasks ?? []),
      ...this.bot.records.flatMap(message => Array.isArray(message.backgroundTasks) ? message.backgroundTasks as (BackgroundTask | null)[] : [])];
    const byId = new Map<string, BackgroundTask>();
    for (const task of all) if (task?.status === "running" && !byId.has(task.id)) byId.set(task.id, task);
    return [...byId.values()];
  }

  /** `peek`: the rows alone, no output file read (the pane is not open). */
  async rows(peek = false): Promise<WaitRow[]> {
    const tasks = this.tasks();
    const agents = new Set(tasks.filter(task => task.kind === "agent" && !task.owner).map(task => task.id));
    const found: { row: WaitRow; file?: string }[] = [];
    const workers = new Set<string>();
    for (const worker of this.bot.subagentRowBook.subagentRows()) {
      if (worker.subBot) continue;
      if (worker.status !== "running" && !worker.wait) {
        // It has reported, and a command of its own still runs: asked of the live process, so a stored record makes no row.
        // Claude's only: Antigravity ends its commands with the run.
        const left = this.bot.members.map(one => one.claudeWorkerHost?.adapter.stillRunning(worker.id)).find(Boolean);
        if (!left) continue;
        workers.add(worker.id);
        const last = this.bot.members.find(one => one.subagents.get(worker.id))?.subagents.get(worker.id)?.steps.findLast(one => one.kind === "text" && !!one.title.trim());
        found.push({ row: { id: worker.id, kind: "worker", name: cleanLine(worker.title, 200), startedAt: left.since, real: true, ...(last ? { said: cleanLine(last.title) } : {}),
          on: { type: left.kind === "monitor" ? "monitor" : "command", text: cleanLine(left.title) } }, ...(left.outputFile ? { file: left.outputFile } : {}) });
        continue;
      }
      workers.add(worker.id);
      const member = this.bot.members.find(one => one.subagents.get(worker.id));
      const record = member?.subagents.get(worker.id);
      const base = { id: worker.id, kind: "worker" as const, name: cleanLine(worker.title, 200), startedAt: worker.startedAt };
      const on = worker.status === "running" ? worker.waitingOn : undefined;
      const notes = member?.subagents.notesOf(worker.id);
      const words = record?.steps.findLast(one => one.kind === "text" && !!one.title.trim());
      const said = words ? { said: cleanLine(words.title) } : {};
      // What its app_progress says: registered in this run, or in the one that left the wait.
      const registered = notes?.progress;
      const progress: Partial<Pick<WaitRow, "label" | "command" | "unreadable" | "progress" | "line">> = registered ? { label: cleanLine(registered.label, 80), command: cleanLine(registered.command),
        ...(registered.failed ? { unreadable: true as const } : {}),
        // With no number to draw, what the command printed is shown as it is.
        ...(registered.progress ? { progress: registered.progress } : registered.line ? { line: registered.line } : {}) } : {};
      if (worker.status !== "running" && worker.wait) {
        // A check of an earlier wait says nothing of this one.
        const check = notes?.check && notes.check.routine === record?.wait?.routine ? notes.check : undefined;
        // The registered number goes first; with none, the check's, which then no unreadable command hides.
        const counted = registered?.progress ?? check?.progress;
        const line = counted ? undefined : registered?.line ?? check?.line;
        const { line: _line, unreadable, ...own } = progress;
        found.push({ row: { ...base, ...said, real: true, on: { type: "check", text: cleanLine(worker.wait.label) },
          ...(check?.command ? { command: check.command } : {}), ...own,
          ...(unreadable && !counted ? { unreadable } : {}),
          ...(counted ? { progress: counted } : line ? { line } : {}),
          ...(worker.wait.lastCheck !== null ? { lastCheck: worker.wait.lastCheck } : {}), ...(worker.wait.broken ? { broken: true as const } : {}) } });
        continue;
      }
      if (on) {
        // A satellite's worker reports a path on its own machine: never read here.
        const file = record && !member!.subagents.satelliteOf?.(worker.id) ? member!.subagents.waitOutputOf(record) : undefined;
        // A retry and an earlier process ending are only listed: they do not open the pane by themselves.
        found.push({ row: { ...base, ...said, ...progress, startedAt: on.since, real: on.kind !== "apiRetry" && on.kind !== "process",
          on: { type: on.kind === "monitorRunning" ? "monitor" : on.kind, text: cleanLine(on.title) } }, ...(file ? { file } : {}) });
      } else {
        // Registering a progress command is no step to show: its title is that raw command.
        const step = record?.steps.findLast(one => one.kind !== "text" && one.kind !== "message" && !!one.title.trim() && !one.tool?.endsWith("app_progress"));
        const about = notes?.described && notes.described.step === step?.id ? notes.described.words : undefined;
        const command = step?.tool === "Bash" && !step.done && step.detail ? { command: cleanLine(step.detail) } : {};
        // A sub-agent the bot itself put in the background is something it waits for; a worker of its own is just at work.
        const awaited = agents.has(worker.id) && !isWorkerType(record?.type);
        found.push({ row: { ...base, ...said, ...command, ...progress, real: awaited, on: { type: awaited ? "agent" : "working", text: about ?? (step ? cleanLine(step.title) : "") } } });
      }
    }
    for (const task of tasks) {
      if (task.kind !== "command" && task.kind !== "monitor") continue;
      // A listed worker's own command is that worker's row.
      if (task.owner && workers.has(task.owner.id)) continue;
      // A Monitor's chip names its owner session for diagnosis (bot/tasks.ts): a row says the description alone.
      const title = (task.title ?? "").replace(/^Coordinator monitor: /, ""), detail = (task.detail ?? "").replace(/^Owner session: \S*\n?/, "");
      const monitor = task.kind === "monitor";
      // Its description is the row's name; the command itself stays in the tooltip.
      found.push({ row: { id: `task:${task.id}`, kind: "command", name: cleanLine(title || detail, 200), real: true,
        ...(!monitor && detail ? { command: cleanLine(detail) } : {}),
        on: { type: task.kind, text: monitor || title ? "" : cleanLine(detail) }, startedAt: Math.round(fromSwiftDate(task.startedAt)) },
        ...(task.outputFile ? { file: task.outputFile } : {}) });
    }
    // What really waits comes first.
    found.sort((a, b) => Number(b.row.real) - Number(a.row.real));
    const shown = found.slice(0, ROW_LIMIT);
    if (peek) return shown.map(({ row }) => ({ ...row, unread: true as const }));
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
    // What the worker's own progress command says goes first, also when it could not be read.
    if (tail.line && !(row.label && row.line)) row.line = tail.line;
    if (tail.progress && !row.label) row.progress = tail.progress;
    let changed: number | undefined = tail.modified;
    if (tail.rewritten) {
      const key = `${row.id}\n${path}`, before = this.seen.get(key);
      const seen: Seen = !before ? { mark: tail.mark, at: now, exact: false }
        : before.mark === tail.mark ? before : { mark: tail.mark, at: now, exact: true };
      this.seen.set(key, seen);
      changed = seen.exact || now - seen.at >= SHOW_AFTER_MS ? seen.at : undefined;
    }
    if (changed === undefined) return;
    row.changedAt = Math.round(changed);
    // Only a time the file or its engine gave can say it is stuck; one watched from here says how long was seen, no more.
    if (!tail.rewritten && now - changed >= STALL_MS) row.stalled = true;
  }
}

const BY_BOT = new WeakMap<Bot, BotWaits>();
/** The bot's rows, made on first use. */
export function waitsOf(bot: Bot): BotWaits {
  let made = BY_BOT.get(bot);
  if (!made) BY_BOT.set(bot, made = new BotWaits(bot));
  return made;
}
