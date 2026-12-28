// Botling 3's client to botlingd: talks to botlingd over its local Unix socket through the front-end link
// (src/fe-link), and the renderer adapter turns the server's streams into the events and views the renderer knows.
// The server's asks of the window (`shell.*`) are answered by main's `app(op, args)` and `seal(op, text)`.
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import { sandboxFlags } from "../core/shot-command";
import { dirname, join } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { fromPromise } from "../core/effect/from-promise";
import { runPromise } from "../core/effect/runtime";
import {
  PROTOCOL_VERSION, errorResponse, okResponse,
  type Command, type CommandType, type EventEnvelope, type ResponseEnvelope, type ResultOf,
} from "../contract";
import { errorText } from "../core/error-text";
import type { Message } from "../protocol";
import { FeLink, systemClock, type Clock, type Dial, type FeLinkOptions, type FeStorage } from "../fe-link";
import { SESSION_ENDED } from "../fe-link/link-streams";

export type AppOp = "screenshot" | "quit" | "installRelease";

export interface CoreClientOptions {
  script: string;
  env: Record<string, string>;
  onEvent: (event: EventEnvelope) => void;
  /** The server can answer requests after the handshake, including on reattach. */
  onAttached?: () => void;
  audit: (entry: string) => void;
  /**
   * Startup milestones: "core.spawn" (the socket opened), "core.ready" (the server's welcome), "snapshot.sent" and
   * "snapshot.received" (a `chat.snapshot` asked of the server and answered), "snapshot.offline" (a view read from disk
   * answered instead) and "snapshot.live" (the first live answer). Each call may repeat. "snapshot.received" says what
   * arrived between asking and answering, and how long this process's own event loop was held at most: a long transfer
   * with a short hold was waiting on the server's side.
   */
  milestone?: (name: "core.spawn" | "core.ready" | "snapshot.offline" | "snapshot.sent" | "snapshot.received" | "snapshot.live", detail?: Record<string, number>) => void;
  /** The core found another Botling core on its data folder and exited: it is not restarted. */
  dataDirInUse?: () => void;
  /** Seals or opens a plugin secret (safeStorage); throws when it cannot. */
  seal?: (op: "seal" | "open", text: string) => string;
  /** The plugin host's utility-process entry (out/host/host-utility.mjs); main never runs another file for it. */
  hostScript?: string;
  /** The core's process ledger (`<data>/core/children.json`): plugins' process groups are kept there too. */
  ledgerFile?: string;
  /**
   * The core's asks of the app (botling.dev and core/self-update.ts): a picture of the main window, quitting for a developer
   * build's install, or installing the newer release.
   */
  app?: (op: AppOp, args: Record<string, string>) => Promise<{ ok: boolean; file?: string; error?: string; data?: unknown }>;
}
import { offlineSource } from "./offline-snapshot";
import { botlingdHolder, stopBotlingd } from "./stop-botlingd";
import { OLD_SERVER_COMMAND_MESSAGE, oldServerRefusal } from "./adapter-types";
import { RendererAdapter, type LinkPort } from "./renderer-adapter";
import { BundleRefusedError, MAX_BUNDLE_BYTES, type BundleFetcher } from "../contract/bundle-ref";
import type { RequestVia } from "../contract/request-via";
import { unixDial } from "../fe-link/unix-dial";
import { INHERITED_IMPORT_VARS } from "../server/inherited-env";
import { isPackagedElectron } from "../server/packaged-electron";

/** The frontend's version told in `hello` (an update is asked for when the server needs a newer one). */
export const FE_VERSION = typeof __BOTLING_BUILD_VERSION__ === "string"
  ? __BOTLING_BUILD_VERSION__ : (require("../../package.json") as typeof import("../../package.json")).version;
declare const __BOTLING_BUILD_VERSION__: string;

export interface ServerPaths {
  /** botlingd's data folder (server.db, the socket, the token). */
  serverDir: string;
  socket: string;
  token: string;
  /** The front end's own durable state (outbox, cursors). */
  feStorage: string;
}

/**
 * Where botlingd lives for this app (step 9 must use the same): `<app data>/server/` holds `botlingd.sock` and
 * `botlingd.token` (mode 0600, ≥ 16 characters, §6.1). `BOTLING_SERVER_DATA_DIR` / `BOTLING_SERVER_SOCKET` move them
 * (a macOS socket path is at most 104 bytes). The front end's outbox is `<app data>/electron/fe-link.sqlite`.
 */
export function serverPaths(env: Record<string, string | undefined>): ServerPaths {
  const appData = env.BOTLING_APP_DATA_DIR || (env.BOTLING_DATA_DIR ? dirname(env.BOTLING_DATA_DIR) : ".");
  const serverDir = env.BOTLING_SERVER_DATA_DIR || join(appData, "server");
  return {
    serverDir,
    socket: env.BOTLING_SERVER_SOCKET || join(serverDir, "botlingd.sock"),
    token: join(serverDir, "botlingd.token"),
    feStorage: join(appData, "electron", "fe-link.sqlite"),
  };
}

/**
 * The environment the window starts botlingd with: its own, Electron as Node when unpackaged (or plain `--botlingd`
 * when packaged, because the `runAsNode` fuse stays off), the server's data folder, and never the variables that would
 * make it import 1.x/2.x data (M1 demo bug 4: importing is M6's explicit step; botlingd also drops them itself,
 * server/inherited-env.ts).
 */
export function botlingdLaunchEnv(
  env: Record<string, string | undefined>,
  paths: ServerPaths,
  options: { packaged?: boolean } = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if ((INHERITED_IMPORT_VARS as readonly string[]).includes(key)) continue;
    if (options.packaged && key === "ELECTRON_RUN_AS_NODE") continue;
    out[key] = value;
  }
  if (options.packaged) {
    Object.assign(out, { BOTLING_DATA_DIR: paths.serverDir });
  } else {
    Object.assign(out, { ELECTRON_RUN_AS_NODE: "1", BOTLING_DATA_DIR: paths.serverDir, BOTLING_PLUGIN_HOST: "node" });
  }
  if (env.BOTLING_SERVER_SOCKET) out.BOTLING_SERVER_SOCKET = env.BOTLING_SERVER_SOCKET;
  return out;
}

export function botlingdLaunchSpec(
  env: Record<string, string | undefined>,
  paths: ServerPaths,
  options: { packaged?: boolean; execPath?: string; script?: string; argv?: readonly string[] } = {},
): { program: string; args: string[]; env: Record<string, string> } {
  const packaged = options.packaged ?? isPackagedElectron();
  const program = options.execPath ?? process.execPath;
  const launchEnv = botlingdLaunchEnv(env, paths, { packaged });
  const sandbox = sandboxFlags(options.argv);
  if (packaged) return { program, args: [...sandbox, "--botlingd", "start"], env: launchEnv };
  if (!options.script) throw new Error("botlingd script path is required when unpackaged");
  return { program, args: [options.script, "start"], env: launchEnv };
}

/** The server build beside a core build: `<out>/server/main.cjs` beside `<out>/core/main.cjs`. */
export function serverScriptFor(coreScript: string): string {
  return join(dirname(dirname(coreScript)), "server", "main.cjs");
}

export interface ServerClientDeps {
  dial?: Dial;
  storage?: () => FeStorage | Promise<FeStorage>;
  /** Starts botlingd when nothing listens on the socket (default: `<server script> start` or `--botlingd start` when packaged, detached). */
  launch?: () => void;
  readToken?: () => string | undefined;
  clock?: Clock;
  feVersion?: string;
  /** FeLink timing overrides (tests). */
  link?: Partial<FeLinkOptions>;
  /** Overrides Electron packaged detection (tests). */
  packaged?: boolean;
  /** Overrides child_process.spawn (tests). */
  spawn?: typeof spawn;
  /** M7-09b: reads a plugin's web bundle by its row's reference (default: the file botlingd keeps under its data folder, else a ticket over the session with bytes from the server's loopback listener); `null`: none, `plugins.web` is the only source. */
  bundles?: ((link: LinkPort) => BundleFetcher) | null;
}

const BUNDLE_REF = /^sha256:([0-9a-f]{64})$/;

/**
 * A plugin's web part by its row's reference, read from botlingd's own data folder (`<serverDir>/plugin-bundles/<hex>`, kept by the server
 * under the hash as its name). The window's session is a local one, and a local session does not serve `content.ticket` (it drops the ask, so
 * the ticket fetcher alone never answers and every plugin panel stays blank). The bytes are the hash's or nothing (opened without following a
 * link, the same file the one stat saw, read back and hashed); a file that is not there (another server's bundle) goes to `fallback`.
 */
export function localBundleFetcher(serverDir: string, fallback?: BundleFetcher): BundleFetcher {
  const dir = join(serverDir, "plugin-bundles");
  return async (request) => {
    const match = BUNDLE_REF.exec(request.ref);
    const bytes = match ? readBundleFile(join(dir, match[1]!), request.ref) : null;
    if (!bytes) {
      if (fallback) return fallback(request);
      throw new Error("the web part is not on this machine");
    }
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw new BundleRefusedError("the web part is not UTF-8 text"); }
  };
}

function readBundleFile(path: string, ref: string): Buffer | null {
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.size > MAX_BUNDLE_BYTES) return null;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const open = fstatSync(fd);
      if (!open.isFile() || open.ino !== before.ino || open.dev !== before.dev) return null;
      const bytes = readFileSync(fd);
      return bytes.byteLength <= MAX_BUNDLE_BYTES && `sha256:${createHash("sha256").update(bytes).digest("hex")}` === ref ? bytes : null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

const SHELL_OPS: Record<string, AppOp> = {
  "shell.screenshot": "screenshot", "shell.install": "installRelease", "shell.quit": "quit",
};
const LAUNCH_EVERY_MS = 10_000;
const STOP_TIMEOUT_MS = 3_000;

/** The client main.ts made (one per window process): content-install.ts asks the server through it. */
let active: ServerClient | null = null;
export function activeServerClient(): ServerClient | null { return active; }

export class ServerClient {
  private link: FeLink | null = null;
  private adapter: RendererAdapter | null = null;
  private opening: Promise<void> | null = null;
  private lifetime: Scope.Closeable | null = null;
  private closing: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;
  private restartRequested = false;
  private counter = 0;
  private lastLaunch = -Infinity;
  /** A release install has stopped botlingd (`stopServerForInstall`): a failed dial starts none. */
  private installing = false;
  private stopped = false;
  readonly paths: ServerPaths;
  /** botlingd is its own process, not a child of the window: no pid here. */
  readonly pid: number | undefined = undefined;
  readonly hostPids: number[] = [];
  readonly pluginGroups: number[] = [];

  constructor(private readonly options: CoreClientOptions, private readonly deps: ServerClientDeps = {}) {
    this.paths = serverPaths(options.env);
    active = this;
  }

  /** The content path's local part (§9A.4): `content.find` / `content.open` on the link. Rejects while detached. */
  content(message: Parameters<FeLink["content"]>[0]): ReturnType<FeLink["content"]> {
    if (!this.link) return Promise.reject(new Error("The Botling server link is not open."));
    return this.link.content(message);
  }

  newReq(): string {
    return this.link ? this.link.newReq() : `detached.${++this.counter}`;
  }

  attachedServerId(): string | null {
    return this.link?.attachedServerId() ?? null;
  }

  /** `welcome.views` of the server attached now; null without one. */
  get views(): Readonly<Record<string, unknown>> | null {
    return this.link?.views ?? null;
  }

  get script(): string { return this.options.script; }
  private get clock(): Clock { return this.deps.clock ?? systemClock; }

  /** Opens the link (the window starts at once; the renderer shows "connecting" until the server answers). */
  start(): void {
    if (this.stopped && (this.opening || this.closing)) {
      this.restartRequested = true;
      return;
    }
    if (this.link || this.opening) return;
    this.stopped = false;
    this.stopping = null;
    const scope = Scope.makeUnsafe();
    this.lifetime = scope;
    this.opening = runPromise(Scope.provide(this.open(), scope)).catch(async (error) => {
      await this.release(scope);
      this.options.audit(`server link did not open: ${String((error as Error)?.message ?? error)}`);
    }).finally(() => {
      this.opening = null;
      this.restartIfRequested();
    });
  }

  /** The attached release, read from this app's own lock; null when a socket set by hand may lead anywhere. */
  private lockRelease(): string | null {
    return this.options.env.BOTLING_SERVER_SOCKET ? null : botlingdHolder(this.paths.serverDir)?.version ?? null;
  }

  /** The release that dropped the link on `waits.view` (a 4.0.0 built before it had one): not asked again. */
  private noWaits: string | null = null;

  /** `oldServerRefusal`, and what this server has already dropped the link on. */
  private readonly refusal: typeof oldServerRefusal = (cmd, views) =>
    cmd.type === "waits.view" && this.noWaits !== null && this.lockRelease() === this.noWaits ? OLD_SERVER_COMMAND_MESSAGE
      : oldServerRefusal(cmd, views, () => this.lockRelease());

  /** Waits for `start()`'s link to be open (tests). */
  async ready(): Promise<void> {
    while (this.opening || (this.restartRequested && this.closing)) await (this.opening ?? this.closing);
  }

  private readonly open = Effect.fn("desktop.serverClient.open")({ self: this }, function* () {
    // The storage factory and initial durable write cannot be cancelled. A late acquisition into a
    // closed window scope releases the link before startup can publish it or dial.
    const link = yield* Effect.acquireRelease(
      fromPromise(() => this.openLink()),
      (link) => fromPromise(() => link.close()).pipe(Effect.catch(() =>
        Effect.sync(() => this.options.audit("server link storage did not close")),
      )),
    );
    if (this.stopped) return;
    const port = link as unknown as LinkPort;
    const bundles = this.deps.bundles === null ? undefined : this.deps.bundles
      ? this.deps.bundles(port)
      : localBundleFetcher(this.paths.serverDir);
    const offline = offlineSource(this.paths.serverDir, join(dirname(this.paths.feStorage), "last-shown.json"), this.options.env.BOTLING_LANGUAGES);
    const adapter = new RendererAdapter({ offline, refusal: this.refusal, link: port, emit: (envelope) => this.options.onEvent(envelope), clock: this.clock, audit: this.options.audit,
      ...(bundles ? { bundles } : {}), ...(this.options.milestone ? { milestone: (name) => this.milestone(name) } : {}) });
    yield* Effect.addFinalizer(() => Effect.sync(() => adapter.stop()));
    const scope = yield* Effect.scope;
    const runSync = Effect.runSyncWith(yield* Effect.context<never>());
    let welcomed = false;
    const unsubscribe = link.on((event) => {
      if (event.type === "state") {
        const firstWelcome = event.status.attached && !welcomed;
        welcomed = event.status.attached;
        if (firstWelcome) this.options.milestone?.("core.ready");
      }
      if (event.type === "attached" && event.attached) this.options.onAttached?.();
      if (event.type === "message") {
        runSync(Effect.forkIn(this.onServerMessage(event.message), scope, { startImmediately: true }));
      }
    });
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    if (this.stopped) return;
    this.link = link;
    this.adapter = adapter;
    adapter.start();
    if (!this.stopped) link.start();
  });

  /** What arrived while the first snapshot was on its way. */
  private transfer: { frames: number; bytes: number; delay: IntervalHistogram } | null = null;
  private measured = false;

  private milestone(name: "snapshot.offline" | "snapshot.sent" | "snapshot.received" | "snapshot.live"): void {
    if (name === "snapshot.sent" && !this.measured) {
      this.measured = true;
      const delay = monitorEventLoopDelay({ resolution: 10 });
      delay.enable();
      this.transfer = { frames: 0, bytes: 0, delay };
    }
    if (name === "snapshot.received" && this.transfer) {
      const { frames, bytes, delay } = this.transfer;
      this.transfer = null;
      delay.disable();
      this.options.milestone?.(name, { frames, bytes, mainLoopMaxMs: Math.round(delay.max / 1e6) });
      return;
    }
    this.options.milestone?.(name);
  }

  private async openLink(): Promise<FeLink> {
    const readToken = this.deps.readToken ?? (() => this.readTokenFile());
    const baseDial = this.deps.dial ?? unixDial({ path: this.paths.socket, onError: (error) => this.onDialError(error) });
    const dial: Dial = (handlers) => baseDial({
      open: () => { this.options.milestone?.("core.spawn"); handlers.open(); },
      frame: (frame) => {
        if (this.transfer) { this.transfer.frames += 1; this.transfer.bytes += frame.length; }
        handlers.frame(frame);
      },
      close: handlers.close,
    });
    const storage = this.deps.storage ? await this.deps.storage() : await this.defaultStorage();
    try {
      return await FeLink.open({
        storage, dial, deviceId: "desktop", feVersion: this.deps.feVersion ?? FE_VERSION, clock: this.clock,
        // The local socket: botlingd is usually back within seconds of a restart, so retry at 500 ms for the first minute.
        reconnectFastMs: 500, reconnectFastWindowMs: 60_000,
        // Asked again as each command is written, so one queued for a newer botlingd never reaches an older one.
        unsendable: this.refusal, ...this.deps.link,
        // botlingd writes a new token at startup, so read it at each hello.
        get token() { return readToken(); },
      });
    } catch (error) {
      await storage.close().catch(() => this.options.audit("server link storage did not close"));
      throw error;
    }
  }

  private async defaultStorage(): Promise<FeStorage> {
    mkdirSync(dirname(this.paths.feStorage), { recursive: true });
    // Imported here so the module loads (and tests run) without node:sqlite until a real link opens.
    const { SqliteFeStorage } = await import("../fe-link/sqlite-storage");
    return new SqliteFeStorage(this.paths.feStorage);
  }

  private readTokenFile(): string | undefined {
    try { return readFileSync(this.paths.token, "utf8").trim() || undefined; } catch { return undefined; }
  }

  /** Nothing listens on the socket: start botlingd (at most once every 10 s), when its build is there. */
  private onDialError(error: NodeJS.ErrnoException): void {
    if (this.installing) return;
    if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") return;
    const now = this.clock.now();
    if (now - this.lastLaunch < LAUNCH_EVERY_MS) return;
    this.lastLaunch = now;
    if (this.deps.launch) { this.deps.launch(); return; }
    const packaged = this.deps.packaged ?? isPackagedElectron();
    const script = serverScriptFor(this.options.script);
    if (!packaged && !existsSync(script)) { this.options.audit(`botlingd is not running and ${script} is not built`); return; }
    mkdirSync(this.paths.serverDir, { recursive: true });
    const launch = botlingdLaunchSpec(this.options.env, this.paths, { packaged, script });
    try {
      const child = (this.deps.spawn ?? spawn)(launch.program, launch.args, { env: launch.env, detached: true, stdio: "ignore" });
      child.unref();
      this.options.audit(`started botlingd (pid ${child.pid ?? "?"})`);
    } catch (error) {
      this.options.audit(`botlingd did not start: ${String(error)}`);
    }
  }

  /**
   * The version of this app's own botlingd this window is attached to; null when it is not attached, or cannot know
   * whose it is (a socket set by hand may lead anywhere).
   */
  attachedBotlingd(): string | null {
    return this.link?.attached ? this.lockRelease() : null;
  }

  /** A read asked of the server itself: nothing of what the page holds (`request`'s adapter) changes. */
  ask(cmd: Command): Promise<unknown> {
    if (!this.link) return Promise.reject(new Error("The Botling server link is not open."));
    const refused = this.link.views && this.refusal(cmd, this.link.views);
    if (refused) return Promise.reject(new Error(refused));
    const release = this.attachedBotlingd();
    return this.link.request(cmd).catch((error) => {
      // The link ended with the question out, not an answer: how a server takes a command it does not know.
      if (cmd.type === "waits.view" && errorText(error) === SESSION_ENDED) this.noWaits = release;
      throw error;
    });
  }

  /**
   * Stops this app's botlingd cleanly ahead of a release install and keeps this window from starting it again; the
   * returned function allows that again (the install did not happen). Throws, having allowed it, when botlingd is still
   * running.
   */
  async stopServerForInstall(timeoutMs?: number): Promise<() => void> {
    this.installing = true;
    const allow = () => { this.installing = false; };
    try {
      // Attached to a server whose lock names none: something runs that could not be stopped.
      if (!await stopBotlingd(this.paths.serverDir, timeoutMs) && this.link?.attached) {
        throw new Error("Botling's background service could not be found to stop it, so nothing was changed.");
      }
    } catch (error) {
      allow();
      throw error;
    }
    this.options.audit("botlingd stopped for an update");
    return allow;
  }

  /** The server's asks of the window (§6.3 `shell.*`): `shell.seal`/`shell.open` and the 2.x app ops, answered with `shell.done`. */
  private readonly onServerMessage = Effect.fnUntraced({ self: this }, function* (message: Message) {
    if (message.t === "shell.seal" || message.t === "shell.open") {
      let answer: { ok: boolean; error?: string; data?: unknown };
      if (!this.options.seal) answer = { ok: false, error: "This window cannot keep secrets." };
      else {
        try {
          answer = message.t === "shell.seal"
            ? { ok: true, data: { sealed: this.options.seal("seal", message.text) } }
            : { ok: true, data: { text: this.options.seal("open", message.sealed) } };
        } catch (error) {
          answer = { ok: false, error: String((error as Error)?.message ?? error) };
        }
      }
      const done = {
        t: "shell.done" as const, req: message.req, ok: answer.ok,
        ...(answer.error ? { error: answer.error.slice(0, 2_000) } : {}),
        ...(answer.data !== undefined ? { data: answer.data } : {}),
      };
      if (!this.link?.post(done)) this.options.audit(`${message.t}: the answer was not sent (link detached)`);
      return;
    }
    // A botlingd from before the bot browser tools were removed may still ask: refused at once, not left to time out.
    if (message.t === "shell.browser") {
      const refused = { t: "shell.done" as const, req: message.req, ok: false, error: "Bots can no longer use Botling's browser; restart Botling to finish updating." };
      if (!this.stopped && !this.link?.post(refused)) this.options.audit(`${message.t}: the answer was not sent (link detached)`);
      return;
    }
    const op = Object.hasOwn(SHELL_OPS, message.t) ? SHELL_OPS[message.t] : undefined;
    if (!op) return;
    const { req } = message as { req: string };
    let answer: { ok: boolean; file?: string; error?: string };
    const app = this.options.app;
    if (!app) answer = { ok: false, error: "This window cannot do that." };
    else {
      if (this.stopped) return;
      answer = yield* fromPromise(() => app.call(this.options, op, {})).pipe(Effect.catch((error) =>
        Effect.succeed({ ok: false, error: String((error as Error)?.message ?? error) }),
      ));
    }
    const done = {
      t: "shell.done" as const, req, ok: answer.ok,
      ...(answer.file ? { file: answer.file.slice(0, 4_096) } : {}),
      ...(answer.error ? { error: answer.error.slice(0, 2_000) } : {}),
    };
    if (this.stopped || !this.link?.post(done)) this.options.audit(`${message.t}: the answer was not sent (link detached)`);
  });

  /** Sends a command; resolves with the response (never rejects), as 2.x. */
  async request(cmd: Command, id = `main.${++this.counter}`, via?: RequestVia): Promise<ResponseEnvelope> {
    if (!this.adapter && this.opening && !this.stopped) await this.opening;
    if (!this.adapter || this.stopped) return errorResponse(id, { code: "core_unavailable", message: "The Botling server link is not open." });
    const answer = via !== undefined ? await this.adapter.request(cmd, via) : await this.adapter.request(cmd);
    return answer.ok ? okResponse(id, answer.result) : errorResponse(id, answer.error);
  }

  async call<T extends CommandType>(cmd: Extract<Command, { type: T }>): Promise<ResultOf<T>> {
    const response = await this.request(cmd);
    if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`);
    return response.result as ResultOf<T>;
  }

  /** 2.x cancelled a request in the core; a v3 read cannot be withdrawn and a slot is cancelled from its line (M2). */
  cancel(_id: string): void { /* nothing to do in M1 */ }

  /** The window closes; botlingd keeps running (bots go on working without a window). */
  async stop(): Promise<void> {
    this.restartRequested = false;
    if (this.stopped) { await this.stopping; return; }
    this.stopped = true;
    this.link = null;
    this.adapter = null;
    const scope = this.lifetime;
    this.lifetime = null;
    if (scope) await (this.stopping = this.waitForRelease(this.release(scope)));
  }

  private async waitForRelease(release: Promise<void>): Promise<void> {
    const clock = this.clock;
    let timer: unknown;
    try {
      const completed = await Promise.race([
        release.then(() => true),
        new Promise<false>((resolve) => { timer = clock.setTimeout(() => resolve(false), STOP_TIMEOUT_MS); }),
      ]);
      if (!completed) this.options.audit("server link shutdown timed out");
    } finally {
      if (timer !== undefined) clock.clearTimeout(timer);
    }
  }

  private release(scope: Scope.Closeable): Promise<void> {
    return this.closing ??= Effect.runPromise(Scope.close(scope, Exit.void)).finally(() => {
      this.closing = null;
      this.restartIfRequested();
    });
  }

  private restartIfRequested(): void {
    if (!this.restartRequested || this.opening || this.closing) return;
    this.restartRequested = false;
    this.start();
  }

  /** The restart checkpoint lived in the 2.x core; botlingd keeps its own work across window restarts. */
  async prepareRestart(_options: { onlyIfBusy?: boolean; timeoutMs?: number } = {}): Promise<boolean> { return false; }
  cancelRestart(): void { /* nothing armed */ }

  /** Release announcements went to the 2.x core's self-update; botlingd's updates are M6. */
  announceRelease(_release: { version: string; name: string; url: string; current: string; unavailable: string | null }): void {
    this.options.audit("release announcement not passed on (Botling 3 M1)");
  }

  /** For tests and diagnostics. */
  get linkForTests(): FeLink | null { return this.link; }
  get adapterForTests(): RendererAdapter | null { return this.adapter; }
}

void PROTOCOL_VERSION;

export { ServerClient as CoreClient };
