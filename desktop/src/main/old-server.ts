// A botlingd left over from an older release. An update (or an install by hand) replaces the window; botlingd runs on by
// itself and the new window attaches to it. The window then replaces it: at once when nothing is at work, else once the
// work is done, or when the user says. Only the stop is done here: the window's link starts the new one, as always.
//
// Which server: this app's own data folder's (the lock there names it; never a satellite's or another machine's), and
// only when its version is strictly older than the window's. An equal version is left alone whatever it was built from,
// and so is a newer one, or one whose version cannot be read.
import type { BotView, Command, DoctorView, OldServiceView } from "../contract";
import { errorText } from "../core/error-text";
import { compareVersions, parseVersion } from "./updates";

export type ServerWork = NonNullable<OldServiceView["work"]>;

export function olderVersion(server: string, window: string): boolean {
  const theirs = parseVersion(server);
  const mine = parseVersion(window);
  return !!theirs && !!mine && compareVersions(theirs, mine) < 0;
}

/** A bot is at work in a turn, and while it starts, writes its notes or hands over. */
const BUSY_PHASES: ReadonlySet<BotView["phase"]> = new Set(["starting", "tidying", "switching"]);
const COMMANDS: ReadonlySet<string> = new Set(["command", "monitor"]);
/** The first release whose servers answer `waits.view` and update engine programs; an older one drops the link on a command it does not know. */
const WAITS_SINCE = "4.0.0";

/** What a stop of the server would interrupt, read with commands 3.x already had; null when it does not answer. */
export async function serverWork(ask: (cmd: Command) => Promise<unknown>, version: string): Promise<ServerWork | null> {
  try {
    const { bots } = await ask({ type: "chat.snapshot" }) as { bots: BotView[] };
    const work: ServerWork = { bots: 0, workers: 0, commands: 0 };
    for (const bot of bots) {
      // A turn the network cut off is carried on from memory alone (`outage`): a restart would lose it.
      if (bot.working || bot.connection || BUSY_PHASES.has(bot.phase)) work.bots += 1;
      work.workers += bot.subagents;
      // A Claude worker that has reported keeps its process while its background command runs, also when the bot sleeps.
      // The look reads what is there and wakes nothing. 3.x: only an awake bot's chat says what runs.
      if (!olderVersion(version, WAITS_SINCE)) work.commands += await waitingCommands(ask, bot);
      else if (bot.phase !== "asleep") work.commands += await chatCommands(ask, bot.id);
    }
    const updates = olderVersion(version, WAITS_SINCE) ? 0 : await engineUpdates(ask);
    if (updates > 0) work.updates = updates;
    return work;
  } catch { return null; }
}

/** The bot's own running commands, and those a worker that has reported left running (running workers are counted). */
async function waitingCommands(ask: (cmd: Command) => Promise<unknown>, bot: BotView): Promise<number> {
  const { waits } = await ask({ type: "waits.view", botId: bot.id, peek: true }) as { waits: { id: string; on: { type: string } }[] };
  // A worker waiting for its job (app_wait) goes on waiting after a restart: not work to hold it for.
  const counted = new Set(bot.subagentRows.filter((row) => row.status === "running" || row.wait).map((row) => row.id));
  return waits.filter((row) => COMMANDS.has(row.on.type) && !counted.has(row.id)).length;
}

/** Engine programs it is updating (4.0.0 updates Claude Code only, under a name of its own): a stop cuts the installer off. */
async function engineUpdates(ask: (cmd: Command) => Promise<unknown>): Promise<number> {
  const { updates, claudeUpdate } = await ask({ type: "doctor.view" }) as { updates?: DoctorView["updates"]; claudeUpdate?: { state: string } };
  return [...Object.values(updates ?? {}), claudeUpdate].filter((update) => update?.state === "running").length;
}

async function chatCommands(ask: (cmd: Command) => Promise<unknown>, botId: string): Promise<number> {
  const { chat } = await ask({ type: "chat.snapshot", botId }) as { chat: { messages: { backgroundTasks?: { id: string; kind: string; status: string }[] }[] } | null };
  const running = (chat?.messages ?? []).flatMap((message) => message.backgroundTasks ?? []).filter((task) => task.status === "running" && COMMANDS.has(task.kind));
  return new Set(running.map((task) => task.id)).size;
}

export interface OldServerDeps {
  /** This build's version, from the same place botlingd takes its own. */
  window: string;
  /** The version of this app's own botlingd this window is attached to; null: none, or not known. */
  attached(): string | null;
  /** A release is being installed: that has its own stop. */
  busy(): boolean;
  work(version: string): Promise<ServerWork | null>;
  /** Stops botlingd cleanly (SIGTERM, then a wait); throws when it is still running. */
  stop(): Promise<void>;
  note(text: string): void;
}

/** The window's own `OldServer`: `install` is the one-install-at-a-time gate, `busy` whether it is taken. */
export function oldServerOf(
  core: { attachedBotlingd(): string | null; ask(cmd: Command): Promise<unknown>; stopServerForInstall(): Promise<() => void> },
  main: { window: string; busy(): boolean; install(action: () => Promise<void>): Promise<void>; note(text: string): void },
): OldServer {
  return new OldServer({
    window: main.window,
    attached: () => core.attachedBotlingd(),
    busy: () => main.busy(),
    work: (version) => serverWork((cmd) => core.ask(cmd), version),
    // Allowed again at once: the window's link then starts the new one.
    stop: () => main.install(async () => { (await core.stopServerForInstall())(); }),
    note: (text) => main.note(text),
  });
}

export class OldServer {
  private state: OldServiceView | null = null;
  /** By itself once in this window's life: a botlingd that comes back old (an older window started it, the new one did
   *  not start) is left for the user's press, so two windows never stop each other's server in turns. */
  private auto = true;
  private quiet = 0;
  private seen = false;
  private running: Promise<void> | null = null;

  constructor(private readonly deps: OldServerDeps) {}

  /** What the sidebar and Settings show; null when there is nothing to say. */
  view(): OldServiceView | null { return this.state; }

  /** Looked at on each attach and every few seconds. */
  check(): Promise<void> { return this.running ?? this.alone(() => this.look()); }

  /** The user's press: what is at work is interrupted. */
  async restart(): Promise<void> {
    while (this.running) await this.running;
    await this.alone(async () => { if (this.outdated() !== null) await this.replace(); });
    if (this.state?.error) throw new Error(this.state.error);
  }

  private alone(step: () => Promise<void>): Promise<void> {
    return this.running = step().finally(() => { this.running = null; });
  }

  /** The attached server's version when it is one to replace; clears what was shown when it is not. */
  private outdated(): string | null {
    const version = this.deps.attached();
    if (version !== null && olderVersion(version, this.deps.window)) return version;
    this.state = null;
    this.seen = false;
    this.quiet = 0;
    return null;
  }

  private async look(): Promise<void> {
    if (this.deps.busy()) return;
    const version = this.outdated();
    if (version === null) return;
    const work = await this.deps.work(version);
    const idle = work !== null && work.bots + work.workers + work.commands + (work.updates ?? 0) === 0;
    this.quiet = idle ? this.quiet + 1 : 0;
    // Nothing at work when first seen: at once. After work, two quiet looks in a row: between two turns there is a gap.
    const now = idle && (!this.seen || this.quiet >= 2);
    this.seen = true;
    this.state = { version, work, auto: this.auto, error: this.state?.error ?? null };
    if (now && this.auto) await this.replace();
  }

  private async replace(): Promise<void> {
    const version = this.deps.attached();
    const work = this.state?.work ?? null;
    this.auto = false;
    this.seen = false;
    this.quiet = 0;
    try {
      await this.deps.stop();
      this.deps.note(`botlingd ${version} stopped: this window is ${this.deps.window}`);
      this.state = null;
    } catch (error) {
      const why = errorText(error).slice(0, 500);
      this.deps.note(`botlingd ${version} not replaced: ${why}`);
      if (version !== null) this.state = { version, work, auto: false, error: why };
    }
  }
}
