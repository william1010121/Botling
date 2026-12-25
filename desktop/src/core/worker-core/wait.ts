// A worker's wait (app_wait): a worker that started a long job hands the check to the app and ends its run. The app
// runs the check as a wait routine (routine-wait.ts, no model call), then wakes that worker in its own session with what
// the check printed. This file holds what the ledger keeps of it and the tool's arguments.
import { z } from "zod";
import { anyNumber } from "../any-number";

/** What a worker's record keeps while the app waits for it. */
export interface WorkerWait {
  /** Its wait routine (scheduled-routines.json). */
  routine: string;
  label: string;
  /** The deadline, epoch ms. */
  until: number;
  /** The run that asked: only that run's end holds its report back. */
  run: number;
  handover?: string;
}

/** app_wait's arguments, checked. */
export interface WaitRequest {
  label: string;
  command: string;
  /** How often to check, as the routine's cron line. */
  cron: string;
  until: number;
  handover?: string;
}

/** Where the app keeps a worker's waits (the bot's routines); absent: this worker core cannot wait. */
export interface WorkerWaits {
  /** Persists the wait; returns its routine id. Throws the refusal (nothing saved). */
  create(worker: { id: string; run: number }, request: WaitRequest): string;
  cancel(routine: string): void;
}

export const WAIT_DEFAULT_EVERY = 5;
export const WAIT_DEFAULT_MINUTES = 24 * 60;
const WAIT_MAX_MINUTES = 14 * 24 * 60;

/** What a worker reads once its wait is registered. */
export const WAIT_REGISTERED = "The app is waiting now and costs nothing meanwhile. End your turn: say in a sentence what you started and what you will do when it finishes; "
  + "this is not sent to your owner. When the check reports, the app resumes you here, or, if your prompt cache is cold by then, gives its output, "
  + "your report and your hand-over to your owner for a fresh worker. "
  + "Another message meanwhile does not end the wait; a new app_wait replaces it.";

function line(value: unknown, name: string, max: number): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > max || /[\p{Cc}\u2028\u2029]/u.test(text)) throw new Error(`${name} must be one nonempty line of at most ${max} characters. Nothing is waiting.`);
  return text;
}

function minutes(value: unknown, name: string, fallback: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} must be a whole number from 1 to ${max}. Nothing is waiting.`);
  return value;
}

export function parseWaitArgs(args: Record<string, unknown>, now: number): WaitRequest {
  const label = line(args.label, "label", 80);
  const command = line(args.command, "command", 1_000);
  const every = minutes(args.every_minutes, "every_minutes", WAIT_DEFAULT_EVERY, 60);
  const max = minutes(args.max_minutes, "max_minutes", WAIT_DEFAULT_MINUTES, WAIT_MAX_MINUTES);
  const handover = args.handover === undefined || args.handover === null || args.handover === "" ? undefined : line(args.handover, "handover", 1_000);
  return { label, command, cron: every === 60 ? "0 * * * *" : `*/${every} * * * *`, until: now + max * 60_000, ...(handover ? { handover } : {}) };
}

const SavedWait = z.object({
  routine: z.string().min(1), label: z.string(), until: z.number(),
  run: anyNumber.catch(0), handover: z.string().min(1).optional().catch(undefined),
});

/** A saved `wait`, or undefined when it is not one. */
export function readWorkerWait(value: unknown): WorkerWait | undefined {
  const w = SavedWait.safeParse(value).data;
  return w
    ? { routine: w.routine, label: w.label.slice(0, 200), until: w.until, run: w.run,
      ...(w.handover ? { handover: w.handover.slice(0, 1_000) } : {}) }
    : undefined;
}
