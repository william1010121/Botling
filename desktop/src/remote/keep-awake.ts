// Keeps the Mac from idle sleep while remote v1 has a use for it (docs/remote-v1.md): `caffeinate -i -w <agent pid>`
// runs while a bot is working or a paired device is connected, and for `graceMs` after. macOS only. It changes no power
// setting, and closing the lid still sleeps. `-w` ends caffeinate with the agent, also when the agent is killed.
import { spawn as spawnProcess } from "node:child_process";
import type { BotView } from "../contract";

const CAFFEINATE = "/usr/bin/caffeinate";
/** On battery a Mac may sleep after one idle minute: work that begins is seen well inside that. */
const POLL_MS = 20_000;
/**
 * Held this long after the last reason: longer than the gaps between a worker's end and its bot's next turn, and than a
 * phone that switched apps for a moment takes to come back. Short enough to cost little battery.
 */
const GRACE_MS = 180_000;
const KILL_MS = 5_000;

/** A bot, or one of its workers, is at work. */
export function anyWorking(bots: Array<Pick<BotView, "working" | "subagentRows">>): boolean {
  return bots.some((bot) => bot.working || bot.subagentRows.some((row) => row.status === "running"));
}

/** What of a child process is used (tests give a fake). `pid` is absent when it could not be started. */
export interface AwakeProcess {
  pid?: number;
  kill(signal?: NodeJS.Signals): unknown;
  on(event: "exit" | "error", listener: (detail?: unknown) => void): unknown;
  unref?(): void;
}

export interface KeepAwakeOptions {
  /** Whether a paired device is connected now. */
  connected: () => boolean;
  /** Whether any bot is working; asked only when no device is connected. A failure is "no". */
  working: () => Promise<boolean>;
  log?: (text: string) => void;
  platform?: NodeJS.Platform;
  pid?: number;
  run?: (file: string, args: string[]) => AwakeProcess;
  now?: () => number;
  pollMs?: number;
  graceMs?: number;
}

export class KeepAwake {
  /** The one caffeinate there may be: kept until its exit is seen, so a second one never runs beside it. */
  private child: AwakeProcess | null = null;
  private ending = false;
  private killTimer: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private wantedAt: number | null = null;
  private checking = false;
  private again = false;
  private stopped = false;
  private failed = false;

  constructor(private readonly options: KeepAwakeOptions) {}

  private get mac(): boolean { return (this.options.platform ?? process.platform) === "darwin"; }

  start(): void {
    if (!this.mac || this.stopped || this.timer) return;
    this.timer = setInterval(() => this.poke(), this.options.pollMs ?? POLL_MS);
    this.timer.unref?.();
    this.poke();
  }

  /** Looks again now (a device connected, or the poll). */
  poke(): void {
    if (!this.mac || this.stopped) return;
    if (this.checking) { this.again = true; return; }
    this.checking = true;
    void this.check().finally(() => {
      this.checking = false;
      if (this.again) { this.again = false; this.poke(); }
    });
  }

  /** For good: the agent is ending. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.killTimer) clearTimeout(this.killTimer);
    this.timer = this.killTimer = null;
    if (this.child) { this.ending = true; this.child.kill("SIGTERM"); }
  }

  private async check(): Promise<void> {
    let wanted = this.options.connected();
    if (!wanted) wanted = await this.options.working().catch(() => false);
    // A device may have connected while the bots were read.
    wanted ||= this.options.connected();
    if (this.stopped) return;
    const now = (this.options.now ?? Date.now)();
    if (wanted) this.wantedAt = now;
    if (this.wantedAt !== null && now - this.wantedAt < (this.options.graceMs ?? GRACE_MS)) this.hold();
    else this.release();
  }

  private hold(): void {
    if (this.child) return;
    const args = ["-i", "-w", String(this.options.pid ?? process.pid)];
    const run = this.options.run ?? ((file, list): AwakeProcess => spawnProcess(file, list, { stdio: "ignore" }));
    let child: AwakeProcess;
    // A runner that throws (spawn can, as well as emit `error`) must not end the agent; the next poll tries again.
    try { child = run(CAFFEINATE, args); } catch (error) { this.report(error); return; }
    this.child = child;
    this.ending = false;
    const gone = () => {
      if (this.child !== child) return;
      this.child = null;
      if (this.killTimer) clearTimeout(this.killTimer);
      this.killTimer = null;
      // Ended while still wanted, or before it ran: the next poll starts one again.
    };
    child.on("exit", gone);
    child.on("error", (error) => {
      this.report(error);
      // With a pid it is running (an error from a signal): only its exit frees the place.
      if (child.pid === undefined) gone();
    });
    child.unref?.();
  }

  /** A failed start or signal, said once. */
  private report(error: unknown): void {
    if (!this.failed) this.options.log?.(`remote: keep awake: ${error instanceof Error ? error.message : String(error)}`);
    this.failed = true;
  }

  private release(): void {
    const child = this.child;
    if (!child || this.ending) return;
    this.ending = true;
    child.kill("SIGTERM");
    this.killTimer = setTimeout(() => { this.killTimer = null; if (this.child === child) child.kill("SIGKILL"); }, KILL_MS);
    this.killTimer.unref?.();
  }
}
