// A worker's own background command that ends after its turn: what its end notification says, and the bounded end of
// its output. claude wakes the model for that notification itself; a `UserPromptSubmit` hook may block that turn
// (real CLI 2.1.358: no model call, the process and its other commands stay), and the app hands the result on instead.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/** The hook's block reason: the empty result the CLI gives for a blocked turn carries it, so it is not taken for a report. */
export const HELD_WAKE_REASON = "Botling holds this background notice (its result goes on without this worker's turn).";
/** Whether a result is that empty one (a report that merely quotes the reason is not). */
export const isHeldWake = (text: string) => text.startsWith("UserPromptSubmit operation blocked by hook") && text.includes(HELD_WAKE_REASON);
/** How much of a command's output the note shows. */
const TAIL = 1_500;

/** What the app keeps in a worker's record while its background commands matter past its turn: after a restart it is said, not lost. */
/** `report`: the finished report still held for that work, ready to be said as it is. */
export interface Watched { running: string[]; ended: string[]; report?: string }
/** The worker core, as an adapter hands a late result to it (`WorkerCore.watching` / `lateWork`). */
export interface LateHost {
  watching(id: string, watched: Watched | null): void;
  /** A note to the owner of a worker still at work (`WorkerCore.tellOwner`); false: not taken. */
  tellOwner(id: string, message: string): boolean;
  lateWork(id: string, note: string | ((stopped: boolean) => string), resume?: string): boolean | Promise<boolean>;
}
/** How soon a result its worker's core could not take (at work, its report being handed over) is offered again. */
export const LATE_RETRY_MS = 5_000;

/** Hands `note` over once, offered again until taken; `done` runs then. `closed`: stop (the watched record says it at the next start). */
export function handLate(host: LateHost, id: string, note: string | ((stopped: boolean) => string), resume: string | (() => string | undefined) | undefined,
  closed: () => boolean, done: () => void): void {
  const again = () => { setTimeout(offer, LATE_RETRY_MS).unref?.(); };
  const offer = () => {
    if (closed()) return;
    try {
      // Read at each offer: what is true can change while it waits.
      const taken = host.lateWork(id, note, typeof resume === "function" ? resume() : resume);
      if (taken instanceof Promise) void taken.then((ok) => (ok ? done() : again()), again);
      else if (taken) done(); else again();
    } catch { again(); }
  };
  offer();
}

export interface EndNotice { id: string; summary: string; outputFile: string | null }

/** The notices of a prompt that is claude's own `<task-notification>` turn; null: it is anything else. */
export function endNotices(prompt: unknown): EndNotice[] | null {
  if (typeof prompt !== "string" || !prompt.trimStart().startsWith("<task-notification>")) return null;
  const notices: EndNotice[] = [];
  for (const [, block] of prompt.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const tag = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block!)?.[1]?.trim() || null;
    const id = tag("tool-use-id");
    if (!id) return null;
    notices.push({ id, summary: (tag("summary") ?? tag("status") ?? "ended").replace(/\s+/g, " ").slice(0, 500), outputFile: tag("output-file") });
  }
  return notices.length ? notices : null;
}

/** The last bytes of a command's output file (a regular file, read through one descriptor); null: it cannot be read. */
export function outputTail(file: string, limit = TAIL): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const buffer = Buffer.alloc(Math.min(stat.size, limit * 4));
    const read = readSync(fd, buffer, 0, buffer.length, stat.size - buffer.length);
    const text = buffer.toString("utf8", 0, read).trimEnd();
    return text.length > limit || stat.size > read ? `…${text.slice(-limit)}` : text;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** One ended command in a note: what ended, where its output is, and the end of it. */
export function endedLines(summary: string, outputFile: string | null, tail = outputFile ? outputTail(outputFile) : null): string {
  return `- ${summary}${outputFile ? `\n  Output file: ${outputFile}` : ""}${tail ? `\n  Output (tail):\n${tail}` : ""}`;
}
