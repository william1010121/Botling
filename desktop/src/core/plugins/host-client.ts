// The core's side of the plugin host (PluginHost.swift's `PluginHostClient`): it runs the existing
// Node plugin host (Web/host/src/host.ts, bundled to out/host/host.mjs) for every enabled plugin with a
// program part, and talks to it with one JSON-RPC message per line on stdin/stdout.
//
// The host is NOT the trusted core. It is a separate process in its own process group, started with
// a small allow-listed environment (no BOTLING_* variables, no core paths, no secrets of other
// plugins: each plugin's own secrets reach it only in that plugin's spec), in the plugin-data folder,
// with stderr captured and capped. Everything it sends is checked (shape, size, which methods may
// be called at all) before the core acts on it; what a request may do is decided in index.ts.
// If it dies it is started again after 300 ms and the plugins are loaded again; the plugins whose
// code it was running are blamed (three times in ten minutes turns one off).
import { mkdirSync } from "node:fs";
import { z } from "zod";
import { processTreeAdapter, type ManagedProcess } from "../process/tree";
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

const HostMessage = z.strictObject({
  id: z.number().int().nonnegative().optional(),
  method: z.string().max(200).optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string().max(20_000) }).optional(),
});
type HostMessage = z.infer<typeof HostMessage>;

/** The longest line the host may send (a reply text, a command's result). */
const MAX_LINE = 4 * 1024 * 1024;

/** Environment variables a plugin's program part may see (beside CCB_PLUGIN_HOST). */
const PASSED_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_[A-Z]+|TZ|TMPDIR|TEMP|TMP|SYSTEMROOT|APPDATA|LOCALAPPDATA|USERPROFILE|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy)$/;

export type Outcome = { send: string } | { stoppedBy: string };

export class PluginHostClient {
  running = false;
  beforeSendHooks = 0;
  afterReplyHooks = 0;
  commands: string[] = [];
  /** The methods each plugin exposed to its frames and web part (`ui.expose`), as the host last said. */
  exposed = new Map<string, Set<string>>();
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
  /** A one-shot report host rechecks its closed profile when the new child asks to load. */
  beforeLoad: (() => void) | null = null;

  private specs: HostSpec[] = [];
  /** The plugins the host's last load ran (not the ones that failed). */
  private reportRenderer = false;
  private loaded = new Set<string>();
  /** Loads asked of the host so far (the newest one's answer says what runs). */
  private loads = 0;
  private process: HostProcess | null = null;
  private buffer = "";
  private stderr = "";
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private blame = new Map<number, string>();
  private nextId = 1;
  private stopping = false;
  private shutDown = false;
  private restartTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly script: string,
    private readonly node: HostCommand | null,
    private readonly cwd: string,
    private readonly log: (line: string) => void = () => {},
    readonly timing: HostTiming = DEFAULT_TIMING,
    private readonly onPid: (pid: number, alive: boolean) => void = () => {},
    private readonly owner?: string,
  ) {}

  get pid(): number | null { return this.process?.pid ?? null; }

  /** Runs exactly these plugins; with none, the host does not run at all. */
  update(specs: HostSpec[]) {
    if (JSON.stringify(specs) === JSON.stringify(this.specs) && (this.process || !specs.length)) return;
    this.specs = specs;
    if (!specs.length) this.stop();
    else if (!this.process) this.start();
    else if (this.running) void this.load();
  }

  /**
   * Ends the running host and starts a fresh one for `specs` (M5-18a: a plugin lost its grant or its granted code; Node
   * cannot unload an ES module, so an unload would leave that module's own timers and sockets running).
   */
  replace(specs: HostSpec[]) {
    this.specs = specs;
    if (this.process) this.stop();
    else if (specs.length) this.start();
  }

  stop() {
    this.stopping = true;
    this.running = false;
    this.beforeSendHooks = 0;
    this.afterReplyHooks = 0;
    this.commands = [];
    this.exposed.clear();
    this.events.clear();
    this.loaded.clear();
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    const process = this.process;
    if (process) void process.terminate(1_000);
  }

  /** Ends it and waits (quitting). */
  async shutdown() {
    this.stopping = true;
    this.shutDown = true;
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    const process = this.process;
    if (!process) return;
    try { await this.request("shutdown", {}, null, 1_000); } catch { /* it goes anyway */ }
    await process.terminate(1_000);
  }

  async waitUntilReady(timeout = this.timing.ready): Promise<boolean> {
    const deadline = Date.now() + timeout;
    while (!this.running && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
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

  /** Whether the host runs `plugin` now (it has loaded it, and a tag or call for it is heard). */
  runs(plugin: string): boolean {
    return this.running && this.loaded.has(plugin);
  }

  runsReport(): boolean {
    return this.owner === "botling.report" && this.runs(this.owner) && this.reportRenderer;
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
    } else if (this.specs.length && !this.stopping) {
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
    if (Date.now() - waitStarted > 50) this.log(`plugin host: ${plugin}.${method} waited ${Date.now() - waitStarted} ms for the plugin to load`);
    if (this.running && this.loaded.has(plugin) && !this.exposed.get(plugin)?.has(method)) throw new Error(`Plugin "${plugin}" does not handle "${method}".`);
    return this.request("web", { plugin, method, params, from }, plugin, this.timing.call);
  }

  /** Resolves once the host runs `plugin`, it is no longer meant to, or `timeout` ms went by. */
  async whenLoaded(plugin: string, timeout: number) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && !this.stopping && this.specs.some((spec) => spec.name === plugin) && !(this.running && this.loaded.has(plugin))) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  request(method: string, params: unknown, plugin: string | null = null, timeout = this.timing.hook): Promise<unknown> {
    if (!this.process) return Promise.reject(new Error("The plugin host is not running."));
    const id = this.nextId++;
    if (plugin) this.blame.set(id, plugin);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.finish(id, new Error(`The plugin host did not answer within ${timeout / 1000} s.`)), timeout);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  private finish(id: number, outcome: Error | { value: unknown }) {
    this.blame.delete(id);
    const waiter = this.pending.get(id);
    if (!waiter) return;
    this.pending.delete(id);
    clearTimeout(waiter.timer);
    if (outcome instanceof Error) waiter.reject(outcome);
    else waiter.resolve(outcome.value);
  }

  // ------------------------------------------------------------------------------------------
  // The process

  private environment(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined && PASSED_ENV.test(key)) env[key] = value;
    return { ...env, ...(this.node?.env ?? {}), CCB_PLUGIN_HOST: "1" };
  }

  private start() {
    if (!this.node) {
      this.problem = "Node not found, so plugins' program parts can't run.";
      return;
    }
    this.problem = null;
    this.stopping = false;
    this.shutDown = false;
    mkdirSync(this.cwd, { recursive: true });
    let child: HostProcess;
    const handlers: HostHandlers = {
      data: (chunk) => { if (this.process === child) this.read(chunk); },
      stderr: (chunk) => { this.stderr = (this.stderr + chunk).slice(-8_000); },
      exit: (code, signal) => this.exited(child, code, signal),
      error: (error) => { this.problem = `The plugin host failed: ${error.message}`; },
    };
    try {
      child = this.node.launch
        ? this.node.launch(this.script, this.cwd, this.environment(), handlers)
        : this.spawnNode(this.node, handlers);
    } catch (error) {
      this.problem = `The plugin host failed to start: ${(error as Error).message}`;
      return;
    }
    if (child.pid < 0) {
      this.problem = "The plugin host failed to start.";
      return;
    }
    this.process = child;
    this.buffer = "";
    if (!this.node.launch) this.onPid(child.pid, true);
    this.log(`plugin host started pid ${child.pid}${this.node.launch ? " (utility process)" : ""}`);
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
      terminate: (graceMs) => managed.terminate({ graceMs }),
    };
  }

  private exited(child: HostProcess, code: number | null, signal: string | null) {
    if (!this.node?.launch) this.onPid(child.pid, false);
    if (child !== this.process) return;
    const blamed = new Set(this.blame.values());
    this.process = null;
    this.running = false;
    this.loaded.clear();
    this.events.clear();
    for (const id of [...this.pending.keys()]) this.finish(id, new Error("The plugin host exited."));
    if (this.stopping) {
      if (!this.shutDown && this.specs.length) this.restart();
      return;
    }
    const status = signal ?? code ?? "?";
    this.log(`plugin host exited (${status})${this.stderr ? `: ${this.stderr.slice(-400)}` : ""}`);
    if (!blamed.size) this.onPluginFailure(this.owner ?? null, `The plugin host exited (${status})`, false);
    for (const plugin of blamed) this.onPluginFailure(plugin, `The plugin host crashed while running it (${status})`, false);
    if (this.stopping) return;
    this.restarts++;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.process && !this.stopping && this.specs.length) this.restart();
    }, this.timing.restartDelay);
    this.restartTimer.unref?.();
  }

  private restart() {
    this.beforeRestart?.();
    if (!this.process && !this.shutDown && this.specs.length) this.start();
  }

  private write(message: HostMessage) {
    this.process?.write(JSON.stringify(message) + "\n");
  }

  private read(chunk: string) {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE && !this.buffer.includes("\n")) {
      this.log("plugin host: a line longer than 4 MB was dropped");
      this.buffer = "";
      return;
    }
    let at: number;
    while ((at = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      if (line.trim() && line.length <= MAX_LINE) this.receive(line);
    }
  }

  private receive(line: string) {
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
        const asker = this.process;
        const answer = (reply: HostMessage) => { if (this.process === asker) this.write(reply); };
        void Promise.resolve()
          .then(() => this.onRequest(message.method!, message.params ?? null))
          .then((result) => answer({ id, result: result ?? null }))
          .catch((error) => answer({ id, error: { message: String((error as Error)?.message ?? error).slice(0, 2_000) } }));
      } else {
        this.notified(message.method, message.params ?? null);
      }
    } else if (message.id !== undefined) {
      this.finish(message.id, message.error ? new Error(message.error.message) : { value: message.result ?? null });
    }
  }

  private notified(method: string, params: unknown) {
    const value = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "ready":
        void this.load();
        return;
      case "registered": {
        const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
        this.beforeSendHooks = count(value.beforeSend);
        this.afterReplyHooks = count(value.afterReply);
        this.commands = Array.isArray(value.commands) ? value.commands.filter((id): id is string => typeof id === "string").slice(0, 500).map((id) => id.slice(0, 200)) : [];
        const exposed = value.exposed && typeof value.exposed === "object" ? Object.entries(value.exposed as Record<string, unknown>).slice(0, 500) : [];
        this.events = new Set(Array.isArray(value.events) ? value.events.filter((name): name is string => typeof name === "string").slice(0, 50).map((name) => name.slice(0, 100)) : []);
        this.exposed = new Map(exposed.map(([plugin, methods]) => [plugin, new Set(Array.isArray(methods) ? methods.filter((method): method is string => typeof method === "string").slice(0, 500) : [])]));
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

  private async load() {
    let result: unknown;
    const asked = this.specs;
    try { this.beforeLoad?.(); }
    catch { this.update([]); return; }
    const load = ++this.loads;
    const loadStarted = Date.now();
    try {
      result = await this.request("load", { plugins: asked }, null, this.timing.load);
    } catch (error) {
      this.log(`plugin host: loading failed: ${(error as Error).message}`);
      return;
    }
    const failed = (result as { failed?: unknown })?.failed;
    this.log(`plugin host: loaded in ${Date.now() - loadStarted} ms; per plugin ${JSON.stringify((result as { timings?: unknown })?.timings ?? {})}`);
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
        this.log(`plugin host: ${name}'s older code failed after newer code was asked for (not recorded): ${typeof why === "string" ? why.slice(0, 500) : ""}`);
        continue;
      }
      loaded.delete(name);
      this.onPluginFailure(name, `The program part failed to load: ${typeof why === "string" ? why.slice(0, 2_000) : ""}`, true);
    }
    // Cleanups of unloaded plugins that threw, rejected or hung (the host's plugin kernel); logged, never counted as crashes.
    const unloadFailed = (result as { unloadFailed?: unknown })?.unloadFailed;
    for (const failure of Array.isArray(unloadFailed) ? unloadFailed : []) {
      const { name, message } = (failure ?? {}) as { name?: unknown; message?: unknown };
      this.log(`plugin host: a cleanup of ${typeof name === "string" ? name : "?"} failed: ${typeof message === "string" ? message.slice(0, 500) : ""}`);
    }
    if (this.stopping) return;
    if (latest) this.reportRenderer = (result as { reportRenderer?: unknown })?.reportRenderer === true;
    this.loaded = loaded;
    this.running = true;
    const early = this.early.splice(0).filter((event) => Date.now() - event.at < 30_000);
    for (const { name, data } of early) this.event(name, data);
    this.onRegistered();
    // What changed while it loaded (a plugin's settings set as it started): loaded again, with that.
    if (this.specs !== asked && JSON.stringify(this.specs) !== JSON.stringify(asked)) void this.load();
  }
}
