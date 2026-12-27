// The core's side of the plugin host (PluginHost.swift's `PluginHostClient`): it runs the existing
// Node plugin host (Web/host/src/host.ts, bundled to out/host/host.mjs) for every enabled plugin with a
// program part, and talks to it with one JSON-RPC message per line on stdin/stdout.
//
// The host is NOT the trusted core. It is a separate process in its own process group, started with
// a small allow-listed environment (no BOTLING_* variables, no core paths, no secrets of other
// plugins: each plugin's own secrets reach it only in that plugin's spec), in the plugin-data folder,
// with plugin stderr excluded from core logs. Everything it sends is checked (shape, size, which methods may
// be called at all) before the core acts on it; what a request may do is decided in index.ts.
// If it dies it is started again after 300 ms and the plugins are loaded again; the plugins whose
// code it was running are blamed (three times in ten minutes turns one off).
import { mkdirSync } from "node:fs";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { z } from "zod";
import { ndjsonLines, type NdjsonSplitter } from "../agent/ndjson";
import { processTreeAdapter, type ManagedProcess } from "../process/tree";
import { HostConnection, sleepUnref } from "./host-connection";
import { TICKETS_PLUGIN } from "./catalog";
import type { HostSpec } from "./registry";

export interface HostCommand {
  /** Node, or Electron run as Node (development). Unused when `launch` is given. */
  command: string;
  prefixArgs?: string[];
  env?: Record<string, string>;
  /**
   * Starts the host some other way: under Electron, main runs it as a utility process (so a packaged
   * build needs no Node of its own) and hands the core a message port to it (core/plugins/utility-host.ts).
   */
  launch?: HostLauncher;
}

/** What the host client needs of a running host, however it was started. */
export interface HostProcess {
  pid: number;
  /** Writes one protocol line (with its newline). */
  write(line: string): void;
  /** Ends it (and, for a Node child, its process group) and resolves once it is gone. */
  terminate(graceMs: number): Promise<unknown>;
}
export interface HostHandlers {
  data(chunk: string): void;
  stderr(chunk: string): void;
  exit(code: number | null, signal: string | null): void;
  error(error: Error): void;
}
export type HostLauncher = (script: string, cwd: string, env: Record<string, string>, handlers: HostHandlers) => HostProcess;

export interface HostTiming { hook: number; call: number; load: number; ready: number; restartDelay: number }
export const DEFAULT_TIMING: HostTiming = { hook: 5_000, call: 60_000, load: 30_000, ready: 5_000, restartDelay: 300 };

// Allow the utility launcher time for its graceful and forced kill before bounding the wait for exit.
const UTILITY_EXIT_TIMEOUT = 5_000;
const LOAD_ATTEMPTS = 3;
const LOAD_PROBE_DELAY = 60_000;

const HostMessage = z.strictObject({
  id: z.number().int().nonnegative().optional(),
  method: z.string().max(200).optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string().max(20_000) }).optional(),
});
type HostMessage = z.infer<typeof HostMessage>;

/** The longest line the host may send, in bytes (a reply text, a command's result). A longer one fails outstanding requests. */
const MAX_LINE = 4 * 1024 * 1024;

/** Environment variables a plugin's program part may see (beside CCB_PLUGIN_HOST). */
const PASSED_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_[A-Z]+|TZ|TMPDIR|TEMP|TMP|SYSTEMROOT|APPDATA|LOCALAPPDATA|USERPROFILE|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy)$/;

export type Outcome = { send: string } | { stoppedBy: string };

const waitWhile = Effect.fn("PluginHost.waitWhile")(function* (waiting: () => boolean, timeout: number) {
  const deadline = (yield* Clock.currentTimeMillis) + timeout;
  while (waiting() && (yield* Clock.currentTimeMillis) < deadline) yield* Effect.sleep(20);
});

export class PluginHostClient {
  running = false;
  beforeSendHooks = 0;
  afterReplyHooks = 0;
  commands: string[] = [];
  /** The methods each plugin exposed to its frames and web part (`ui.expose`), as the host last said. */
  exposed = new Map<string, Set<string>>();
  /** Subset of `exposed` explicitly declared read-only (`{ readOnly: true }`), as the host last said. */
  readOnlyExposed = new Map<string, Set<string>>();
  /** The events some plugin listens for (`events.on`), as the host last said. */
  events = new Set<string>();
  problem: string | null = null;
  restarts = 0;
  /** The host asks the core for something (bots.list, routines.add, …). */
  onRequest: (method: string, params: unknown) => Promise<unknown> = async (method) => { throw new Error(`Unknown method "${method}".`); };
  /** The host tells the core something (notify, bots.send, …). */
  onNotification: (method: string, params: unknown) => void = () => {};
  /** A program part threw, or the host died while running it (`fatal`: it failed to load at all). */
  onPluginFailure: (plugin: string | null, message: string, fatal: boolean) => void = () => {};
  /** Registered hooks or commands changed. */
  onRegistered: () => void = () => {};
  /**
   * Asked right before the host starts again after it exited (M5-18a): the plugins' files may have changed since the
   * last `update`, so what it runs is decided again (it may call `update`, which then starts the host itself).
   */
  beforeRestart: (() => void) | null = null;

  private specs: HostSpec[] = [];
  /** The plugins the host's last load ran (not the ones that failed). */
  private loaded = new Set<string>();
  /** Loads asked of the host so far (the newest one's answer says what runs). */
  private loads = 0;
  private loadExhausted = false;
  private connection: HostConnection | null = null;
  private closing: Promise<void> | null = null;
  private shuttingDown: Promise<void> | null = null;
  /** Splits the connection's stdout into lines; a fresh one per connection, and again when it closes. */
  private lines: NdjsonSplitter | null = null;
  private nextId = 1;
  private stopping = false;
  private shutDown = false;
  private restartWait: AbortController | null = null;

  constructor(
    private readonly script: string,
    private readonly node: HostCommand | null,
    private readonly cwd: string,
    private readonly log: (line: string) => void = () => {},
    readonly timing: HostTiming = DEFAULT_TIMING,
    private readonly onPid: (pid: number, alive: boolean) => void = () => {},
    private readonly owner?: string,
  ) {}

  get pid(): number | null { return this.connection?.process.pid ?? null; }

  /** Runs exactly these plugins; with none, the host does not run at all. */
  update(specs: HostSpec[]) {
    const connection = this.connection;
    // A failed termination leaves the old generation registered until it can be confirmed gone.
    // Even an unchanged registry update can retry that confirmation.
    if (connection && !connection.connected) {
      this.specs = specs;
      if (!this.shutDown && !this.closing) this.closeInBackground(connection);
      return;
    }
    if (JSON.stringify(specs) === JSON.stringify(this.specs) && (this.connection || !specs.length)) return;
    this.specs = specs;
    if (!specs.length) this.stop();
    else if (!this.connection) this.start();
    else if (this.running || this.loadExhausted) void this.load();
  }

  /**
   * Ends the running host and starts a fresh one for `specs` (M5-18a: a plugin lost its grant or its granted code; Node
   * cannot unload an ES module, so an unload would leave that module's own timers and sockets running).
   */
  replace(specs: HostSpec[]) {
    this.specs = specs;
    if (this.connection) this.stop();
    else if (specs.length) this.start();
  }

  stop() {
    this.stopping = true;
    this.cancelRestart();
    if (this.connection) this.closeInBackground(this.connection);
    else this.clearRegistration();
  }

  private clearRegistration() {
    this.running = false;
    this.loadExhausted = false;
    this.beforeSendHooks = 0;
    this.afterReplyHooks = 0;
    this.commands = [];
    this.exposed.clear();
    this.readOnlyExposed.clear();
    this.events.clear();
    this.loaded.clear();
  }

  /** Ends it and waits (quitting). */
  shutdown(): Promise<void> {
    this.stopping = true;
    this.shutDown = true;
    this.cancelRestart();
    const connection = this.connection;
    if (!connection) return Promise.resolve();
    return this.shuttingDown ??= this.shutdownConnection(connection);
  }

  private async shutdownConnection(connection: HostConnection) {
    if (connection.connected) {
      try { await this.request("shutdown", {}, null, 1_000); } catch { /* it goes anyway */ }
    }
    await this.close(connection);
  }

  async waitUntilReady(timeout = this.timing.ready): Promise<boolean> {
    await Effect.runPromise(waitWhile(() => !this.running && !this.loadExhausted, timeout));
    return this.running;
  }

  // ------------------------------------------------------------------------------------------
  // Hooks and calls

  /** Plugins may change or stop a message you send; no answer in time: it goes as it is. */
  async beforeSend(bot: unknown, text: string): Promise<Outcome> {
    if (this.beforeSendHooks <= 0 || !this.running) return { send: text };
    let result: unknown;
    try { result = await this.request("beforeSend", { bot, text }); } catch { return { send: text }; }
    const value = result as { cancel?: unknown; by?: unknown; text?: unknown } | null;
    if (value?.cancel === true) return { stoppedBy: typeof value.by === "string" ? value.by.slice(0, 200) : "" };
    return { send: typeof value?.text === "string" ? value.text.slice(0, 200_000) : text };
  }

  /** Plugins may change a bot's reply before it shows. */
  async afterReply(bot: unknown, text: string): Promise<string> {
    if (this.afterReplyHooks <= 0 || !this.running) return text;
    try {
      const result = await this.request("afterReply", { bot, text }) as { text?: unknown } | null;
      return typeof result?.text === "string" ? result.text.slice(0, 200_000) : text;
    } catch {
      return text;
    }
  }

  /** Tells plugins listening with `bots.onReply`. */
  replied(bot: unknown, text: string) {
    if (this.running) this.write({ method: "reply", params: { bot, text } });
  }

  /** Meant to run something and not yet loaded (and not given up on): a load is on its way. */
  get loading(): boolean {
    return this.specs.length > 0 && !this.running && !this.loadExhausted && !this.stopping && !this.problem;
  }

  /** Whether the host runs `plugin` now (it has loaded it, and a tag or call for it is heard). */
  runs(plugin: string): boolean {
    return this.running && this.loaded.has(plugin);
  }

  /** Whether the host last said `plugin` declared `method` as `{ readOnly: true }` (a host that ended: nothing is). */
  isReadOnlyExposed(plugin: string, method: string): boolean {
    return this.readOnlyExposed.get(plugin)?.has(method) === true;
  }

  /** Hands a reply's tag to the plugin that declared it (`replyTags.on`); dropped while the host is not running. */
  replyTag(plugin: string, bot: unknown, tag: { tag: string; attributes: Record<string, string>; body: string }) {
    if (this.running) this.write({ method: "replyTag", params: { plugin, bot, tag: tag.tag, attributes: tag.attributes, body: tag.body } });
  }

  /**
   * Tells plugins listening with `events.on`; nothing is sent while none listens for `name`. While the
   * host is starting (or starting again) what happens is kept, at most 100 events for 30 s, and told
   * once the plugins have loaded: the first chat you open as Botling starts is not lost on them.
   */
  event(name: string, data: unknown) {
    if (this.running) {
      if (this.events.has(name)) this.write({ method: "event", params: { name, data } });
    } else if (this.specs.length && !this.stopping && !this.loadExhausted) {
      this.early.push({ name, data, at: Date.now() });
      if (this.early.length > 100) this.early.shift();
    }
  }

  /**
   * An event that must not be lost or told twice (`workerReport`): written only to a host that runs and listens for it,
   * and never kept for later (`early` would tell it again with the replay). false: not told; the caller keeps it owed.
   */
  deliver(name: string, data: unknown): boolean {
    if (!this.running || !this.events.has(name)) return false;
    this.write({ method: "event", params: { name, data } });
    return true;
  }

  private early: { name: string; data: unknown; at: number }[] = [];

  command(id: string, args: unknown[] = []): Promise<unknown> {
    return this.request("command", { id, args }, this.owner ?? id.split(".")[0] ?? null, this.timing.call);
  }

  /**
   * A frame's or web part's `call` to its own program part: only a method it exposed. The chat page
   * loads web parts as soon as it opens, often before the host has started and loaded the program
   * parts (slower on a busy computer): a call for a plugin the host is meant to run waits for that
   * load (at most the load's own limit) instead of failing.
   */
  async webCall(plugin: string, method: string, params: unknown, from: "frame" | "chat"): Promise<unknown> {
    const waitStarted = Date.now();
    await this.whenLoaded(plugin, this.timing.load);
    if (Date.now() - waitStarted > 50) this.log(`plugin host: a web call waited ${Date.now() - waitStarted} ms for the plugin to load`);
    if (!this.runs(plugin) || this.stopping) throw new Error(`Plugin "${plugin}" is not loaded.`);
    if (!this.exposed.get(plugin)?.has(method)) throw new Error(`Plugin "${plugin}" does not handle "${method}".`);
    return this.request("web", { plugin, method, params, from }, plugin, this.timing.call);
  }

  /** Resolves once the host runs `plugin`, it is no longer meant to, or `timeout` ms went by. */
  whenLoaded(plugin: string, timeout: number): Promise<void> {
    return Effect.runPromise(waitWhile(() => !this.loadExhausted && !this.stopping && this.specs.some((spec) => spec.name === plugin) && !this.runs(plugin), timeout));
  }

  request(method: string, params: unknown, plugin: string | null = null, timeout = this.timing.hook): Promise<unknown> {
    const connection = this.connection;
    if (!connection?.connected) return Promise.reject(new Error("The plugin host is not running."));
    const id = this.nextId++;
    // Dispatch before returning to legacy callers. In particular, an update followed by another
    // update sends both loads in order; a grant check just above a call gets no new async gap.
    return Effect.runPromise(connection.request(id, plugin, method, timeout, () => {
      connection.process.write(JSON.stringify({ id, method, params }) + "\n");
    }));
  }

  // ------------------------------------------------------------------------------------------
  // The process

  private environment(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined && PASSED_ENV.test(key)) env[key] = value;
    return { ...env, ...(this.node?.env ?? {}), CCB_PLUGIN_HOST: "1" };
  }

  private start() {
    this.cancelRestart();
    if (!this.node) {
      this.problem = "Node not found, so plugins' program parts can't run.";
      return;
    }
    this.loadExhausted = false;
    this.problem = null;
    this.stopping = false;
    this.shutDown = false;
    this.shuttingDown = null;
    mkdirSync(this.cwd, { recursive: true });
    const node = this.node;
    let connection: HostConnection | undefined;
    const handlers: HostHandlers = {
      data: (chunk) => { if (connection?.connected) this.read(connection, chunk); },
      stderr: () => { /* Plugin output may contain secrets. */ },
      exit: (code, signal) => { if (connection?.connected) this.exited(connection, code, signal); },
      error: (error) => { if (connection?.connected) this.problem = `The plugin host failed: ${error.message}`; },
    };
    try {
      connection = Effect.runSync(HostConnection.acquire(() => {
        const child = node.launch
          ? node.launch(this.script, this.cwd, this.environment(), handlers)
          : this.spawnNode(node, handlers);
        if (child.pid < 0) throw new Error("It did not return a process.");
        return child;
      }, (pid) => { if (!node.launch) this.onPid(pid, false); }, node.launch ? UTILITY_EXIT_TIMEOUT : undefined));
    } catch (error) {
      this.problem = `The plugin host failed to start: ${(error as Error).message}`;
      return;
    }
    this.connection = connection;
    this.lines = this.splitterFor(connection);
    if (!node.launch) this.onPid(connection.process.pid, true);
    this.log(`plugin host started pid ${connection.process.pid}${node.launch ? " (utility process)" : ""}`);
  }

  /** The host as a Node child in its own process group (headless cores, BOTLING_NODE_PATH). */
  private spawnNode(node: HostCommand, handlers: HostHandlers): HostProcess {
    const managed: ManagedProcess = processTreeAdapter().spawn(node.command, [...(node.prefixArgs ?? []), this.script], { cwd: this.cwd, env: this.environment() });
    if (managed.pid < 0) {
      managed.child.on("error", () => {});
      return { pid: -1, write: () => {}, terminate: async () => {} };
    }
    managed.child.stdout.setEncoding("utf8");
    managed.child.stdout.on("data", (chunk: string) => handlers.data(chunk));
    managed.child.stderr.setEncoding("utf8");
    managed.child.stderr.on("data", (chunk: string) => handlers.stderr(chunk));
    managed.child.stdin.on("error", () => {});
    managed.child.on("error", (error) => handlers.error(error));
    managed.child.on("exit", (code, signal) => handlers.exit(code, signal));
    return {
      pid: managed.pid,
      write: (line) => { const stdin = managed.child.stdin; if (!stdin.destroyed) stdin.write(line); },
      terminate: async (graceMs) => {
        const ended = await managed.terminate({ graceMs });
        if (ended.alive) throw new Error("The plugin host process group is still alive.");
      },
    };
  }

  private close(connection: HostConnection): Promise<void> {
    if (this.connection !== connection) return Promise.resolve();
    if (this.closing) return this.closing;
    this.cancelRestart();
    this.clearRegistration();
    this.lines = this.splitterFor(connection);
    // Scope.close does not wait for an already-started close. Share the first close result.
    this.closing = Effect.runPromise(connection.dispose()).then(() => {
      this.connection = null;
      this.closing = null;
      if (this.shutDown || !this.specs.length) return;
      if (this.stopping) this.restart();
      else this.scheduleRestart(this.timing.restartDelay, () => {
        if (!this.connection) this.restart();
      });
    }, () => {
      this.problem = "The plugin host did not stop.";
      this.closing = null;
      this.shuttingDown = null;
      this.log("plugin host: termination could not be confirmed");
      throw new Error(this.problem);
    });
    return this.closing;
  }

  private exited(connection: HostConnection, code: number | null, signal: string | null) {
    const blamed = connection.blamedPlugins();
    this.closeInBackground(connection);
    if (this.stopping) return;
    const status = signal ?? code ?? "?";
    this.log(`plugin host exited (${status})`);
    if (!blamed.size) this.onPluginFailure(this.owner ?? null, `The plugin host exited (${status})`, false);
    for (const plugin of blamed) this.onPluginFailure(plugin, `The plugin host crashed while running it (${status})`, false);
    if (!this.stopping) this.restarts++;
  }

  private closeInBackground(connection: HostConnection) {
    void this.close(connection).catch(() => { /* close reported the failure */ });
  }

  // A connected host can retry a load, a disconnected one can restart. Both stop on shutdown.
  private scheduleRestart(delay: number, resume: () => void) {
    const wait = this.restartWait = new AbortController();
    void Effect.runPromise(sleepUnref(delay), { signal: wait.signal }).then(() => {
      if (this.restartWait !== wait) return;
      this.restartWait = null;
      if (!this.stopping && this.specs.length) resume();
    }, () => { /* stopped during the delay */ });
  }

  private cancelRestart() {
    this.restartWait?.abort();
    this.restartWait = null;
  }

  private restart() {
    this.beforeRestart?.();
    if (!this.connection && !this.shutDown && this.specs.length) this.start();
  }

  private write(message: HostMessage) {
    if (this.connection?.connected) this.connection.process.write(JSON.stringify(message) + "\n");
  }

  private splitterFor(connection: HostConnection): NdjsonSplitter {
    return ndjsonLines({
      maxLineBytes: MAX_LINE,
      // A line that arrives after the connection ended is not acted on.
      onLine: (line) => { if (connection.connected) this.receive(connection, line); },
      onOversize: () => {
        if (!connection.connected) return;
        // A dropped line cannot be attributed to one request without parsing the over-limit message.
        this.log(`plugin host: a line longer than ${MAX_LINE / 1024 / 1024} MB was dropped`);
        // A large notification must not interrupt a valid load response on the next line.
        connection.failPending(new Error(`The plugin host sent a message larger than ${MAX_LINE / 1024 / 1024} MB.`), "load");
      },
    });
  }

  private read(connection: HostConnection, chunk: string) {
    (this.lines ??= this.splitterFor(connection)).push(chunk);
  }

  private receive(connection: HostConnection, line: string) {
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { return; }
    const parsed = HostMessage.safeParse(raw);
    if (!parsed.success) { this.log("plugin host: a malformed message was dropped"); return; }
    const message = parsed.data;
    if (message.method !== undefined) {
      if (message.id !== undefined) {
        const id = message.id;
        // The host asks the core for something: the core decides (index.ts), and answers once, to the process that
        // asked (M5-18c review: a host started after it died reuses the ids and would take the answer as its own).
        const answer = (reply: HostMessage) => { if (connection.connected) this.write(reply); };
        void Promise.resolve()
          .then(() => connection.connected ? this.onRequest(message.method!, message.params ?? null) : null)
          .then((result) => answer({ id, result: result ?? null }))
          .catch((error) => answer({ id, error: { message: String((error as Error)?.message ?? error).slice(0, 2_000) } }));
      } else {
        this.notified(message.method, message.params ?? null);
      }
    } else if (message.id !== undefined) {
      connection.finish(message.id, message.error ? new Error(message.error.message) : { value: message.result ?? null });
    }
  }

  private notified(method: string, params: unknown) {
    const value = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "ready":
        if (!this.loadExhausted && !this.restartWait) void this.load();
        return;
      case "registered": {
        const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
        this.beforeSendHooks = count(value.beforeSend);
        this.afterReplyHooks = count(value.afterReply);
        this.commands = Array.isArray(value.commands) ? value.commands.filter((id): id is string => typeof id === "string").slice(0, 500).map((id) => id.slice(0, 200)) : [];
        const parseMap = (raw: unknown) => {
          const entries = raw && typeof raw === "object" ? Object.entries(raw as Record<string, unknown>).slice(0, 500) : [];
          return new Map(entries.map(([plugin, methods]) => [
            plugin,
            new Set(Array.isArray(methods) ? methods.filter((m): m is string => typeof m === "string").slice(0, 500) : []),
          ]));
        };
        this.events = new Set(Array.isArray(value.events) ? value.events.filter((name): name is string => typeof name === "string").slice(0, 50).map((name) => name.slice(0, 100)) : []);
        this.exposed = parseMap(value.exposed);
        this.readOnlyExposed = parseMap(value.readOnlyExposed);
        this.onRegistered();
        return;
      }
      case "pluginError":
        this.onPluginFailure(typeof value.plugin === "string" ? value.plugin : null, typeof value.message === "string" ? value.message.slice(0, 2_000) : "", false);
        return;
      default:
        this.onNotification(method, params);
    }
  }

  private async load(attempt = 1) {
    const connection = this.connection;
    if (!connection?.connected || this.stopping) return;
    this.cancelRestart();
    // Background attempts must not reopen the 30 s wait for callers.
    if (attempt === 1) this.loadExhausted = false;
    let result: unknown;
    const asked = this.specs;
    const load = ++this.loads;
    const loadStarted = Date.now();
    try {
      const plugins = asked.map(spec => spec.name === TICKETS_PLUGIN && spec.appDataDir !== undefined
        ? { ...spec, researchTickets: true } : spec);
      result = await this.request("load", { plugins }, null, this.timing.load);
    } catch (error) {
      // A host RPC error can contain plugin secrets. Only print known transport diagnostics.
      const safe = [
        `The plugin host did not answer within ${this.timing.load / 1000} s.`,
        "The plugin host request could not be sent.", "The plugin host exited.", "The plugin host is not running.",
      ];
      const reason = error instanceof Error && safe.includes(error.message) ? error.message : "Remote load error (details redacted).";
      const names = JSON.stringify(asked.map(spec => spec.name));
      const phase = attempt > LOAD_ATTEMPTS ? "background" : `attempt ${attempt}/${LOAD_ATTEMPTS}`;
      this.log(`plugin host: loading failed after ${Date.now() - loadStarted} ms (${phase}); plugins ${names}; ${reason}`);
      if (!connection.connected || this.stopping || load !== this.loads) return;
      if (asked !== this.specs) return void this.load();
      if (attempt >= LOAD_ATTEMPTS) {
        this.loadExhausted = true;
        this.early.length = 0;
      }
      const delay = this.loadExhausted ? LOAD_PROBE_DELAY : this.timing.restartDelay * 2 ** (attempt - 1);
      this.scheduleRestart(delay, () => {
        if (!connection.connected || load !== this.loads) return;
        // Re-read grants and snapshots. The refresh can itself replace, disable or reload the host.
        try { this.beforeRestart?.(); }
        catch { this.update([]); return; }
        if (connection.connected && load === this.loads) void this.load(attempt + 1);
      });
      return;
    }
    if (!connection.connected) return;
    const failed = (result as { failed?: unknown })?.failed;
    const durations = (result as { timings?: unknown })?.timings;
    const timings = new Map<string, number>();
    if (durations && typeof durations === "object") {
      const values = durations as Record<string, unknown>;
      for (const { name } of asked) {
        const ms = Object.hasOwn(values, name) ? values[name] : undefined;
        if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) timings.set(name, ms);
      }
    }
    this.log(`plugin host: loaded in ${Date.now() - loadStarted} ms; per plugin ${JSON.stringify(Object.fromEntries(timings))}`);
    // An older load's answer can arrive after a newer one's: it does not say what runs now (the newer one did), and a
    // failure it reports of code it asked for counts only while that code is still asked for (a failure is recorded
    // against the plugin's current files, so the older code's failure would turn off the newer code).
    const latest = load === this.loads;
    const loaded = latest ? new Set(asked.map((spec) => spec.name)) : this.loaded;
    for (const failure of Array.isArray(failed) ? failed : []) {
      const name = (failure as { name?: unknown })?.name;
      const why = (failure as { message?: unknown })?.message;
      if (typeof name !== "string") continue;
      const tried = asked.find((spec) => spec.name === name);
      const now = this.specs.find((spec) => spec.name === name);
      if (tried && (!now || tried.fingerprint !== now.fingerprint || tried.main !== now.main)) {
        this.log(`plugin host: ${JSON.stringify(tried.name)}'s older code failed after newer code was asked for (not recorded)`);
        continue;
      }
      loaded.delete(name);
      this.onPluginFailure(name, `The program part failed to load: ${typeof why === "string" ? why.slice(0, 2_000) : ""}`, true);
    }
    // Cleanups of unloaded plugins that threw, rejected or hung (the host's plugin kernel); logged, never counted as crashes.
    const unloadFailed = (result as { unloadFailed?: unknown })?.unloadFailed;
    for (const failure of Array.isArray(unloadFailed) ? unloadFailed : []) {
      const { name } = (failure ?? {}) as { name?: unknown };
      const known = typeof name === "string" && asked.some((spec) => spec.name === name);
      this.log(`plugin host: a cleanup of ${known ? JSON.stringify(name) : "?"} failed`);
    }
    if (!connection.connected || this.stopping) return;
    if (load !== this.loads) return;
    this.loaded = loaded;
    this.loadExhausted = false;
    this.running = true;
    const early = this.early.splice(0).filter((event) => Date.now() - event.at < 30_000);
    for (const { name, data } of early) this.event(name, data);
    this.onRegistered();
    // What changed while it loaded (a plugin's settings set as it started): loaded again, with that.
    if (this.specs !== asked && JSON.stringify(this.specs) !== JSON.stringify(asked)) void this.load();
  }
}
