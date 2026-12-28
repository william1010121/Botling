import { ignore } from "../error-text";
import { reportTag } from "../worker-core";
import { MARK_ENV } from "../process/leftovers";
import * as Effect from "effect/Effect";
import { NOTE_AGY_INSERT, NOTE_AGY_RESTART, NOTE_AGY_WORKER_INSERT, agyWorkersBusy } from "../prompt-arch/notes";
import { agySignInEnv } from "../agy-quota-api";
import { registerAgyPermissions, updateAgyPermissions, forgetAgyPermissions } from "./agy-permissions";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import type { AgyConfig } from "./agy";
import type { HeadHandlers } from "./head";
import type { WorkerCoreFactory } from "../worker-core";
import { agyWorkerRuntimeEnabled } from "./agy-capabilities";
import { agyHotSettingsEnabled, type HotSettings } from "./hot-settings";
import { createAgyWorkerHead } from "./agy-worker-router";
import { AgyWorkers, agyWorkerHost } from "./agy-workers";
import type { WorkerInfo, WorkerOwner, WorkerOwnerResult, WorkerSendResult } from "./workers";
import type { HeadItem } from "./codex";
import type { ChartResources } from "../chart-skill";
import { AgyMcpBridge, verifyAgyFileHelper, type AgyBackgroundCommands } from "./agy-mcp";
import { agySpawnArgs, buildAgy15PolicyHooks, isAgy15Command, resolveAgyFileHelper } from "./agy-worker-policy";
import { waitForExit } from "../process/supervision";
import { processTreeAdapter, type ManagedProcess, type ProcessTreeAdapter, type TerminateResult } from "../process/tree";
import { HEAD_CAPABILITIES, type HeadAdapter } from "./head-adapter";
import { writeAgySkills } from "./agy-acp-skills";
import { verifyAcpRuntime } from "./agy-acp-verify";
import { AgyAcpProtocol } from "./agy-acp-protocol";
import { ndjsonLines } from "./ndjson";

/**
 * Prepended to every turn the main chat head sends to Antigravity, whose built-in persona ignores the system rule. Never shown or
 * archived: it is added inside the head, after the app has stored the turn.
 */
/**
 * What heads the words that ride on a tool result of the turn under way (`AgyAcpHead.offerInsert`): ACP has no way to put
 * words into a running prompt, but every tool the head calls is Botling's own bridge (ACP_TOOLS). Never shown or archived.
 */
export const AGY_INSERT_NOTE = NOTE_AGY_INSERT;
/**
 * How long offered words wait for a tool result to carry them before the turn is cancelled and sent again with them
 * (`AgyAcpHead.insertStalled`): 20 s with no tool call means the model is writing its answer or thinking, and would read
 * them only after the turn. A tool still at work (or an approval open) carries them when it returns: checked again every
 * `recheckMs`, never cancelled (run_command answers within 120 s, a longer command going on in the background). Mutable for tests only.
 */
export const agyInsertTiming = { waitMs: 20_000, recheckMs: 2_000 };
/** Heads a turn sent again after it was cancelled for words that no tool result carried (`insertStalled`). */
export const AGY_RESTART_NOTE = NOTE_AGY_RESTART;
export const AGY_WORKER_INSERT_NOTE = NOTE_AGY_WORKER_INSERT;
// Leave room for the callers' five-second deadline to observe the terminal notification.
const ACP_EXIT_DEADLINE_MS = 4_000;
export const AGY_GROUP_UNCONFIRMED = "ACP process group unconfirmed. Stop the remaining process before continuing.";
// Per-turn reminder for Antigravity main heads: natural Markdown, no filler, report page only when asked/agreed.
export const AGY_REPLY_REMINDER = "(Reply rule: lead with the answer in natural Markdown (short answers stay concise; longer answers use clear headings, lists or tables); "
  + "no opening praise or filler; make a report page only when the user asks for it or agrees after you ask in the chat; "
  + "after dispatching workers say only how many and what for, in one sentence.)";
export class AgyAcpHead implements HeadAdapter {
  readonly engine = "agy" as const;
  readonly capabilities = HEAD_CAPABILITIES.agy;
  private process?: ManagedProcess;
  private bridge?: AgyMcpBridge;
  private workers?: AgyWorkers;
  private queue: { text: string; uuid: string; images: string[]; taskId?: string; taskRun?: number; chart?: ChartResources }[] = [];
  private sending = false;
  /** Words offered into the turn under way, for its next tool result; `insertOpen` while a turn can still take them. */
  private inserts: { id: string; text: string }[] = [];
  private insertOpen = false;
  private commandEnded?: () => void;
  /** What its run_command left running (agy-workers.ts holds a worker's report for it). */
  readonly backgroundCommands: AgyBackgroundCommands = {
    running: () => this.bridge?.backgroundRunning() ?? [], takeEnded: () => this.bridge?.takeEnded() ?? [], onEnd: listener => { this.commandEnded = listener; },
  };
  private insertTimer?: ReturnType<typeof setTimeout>;
  /** Words taken for a cancel-and-resend (`insertStalled`), and the cancelled attempt's end, held back from the app. */
  private restarting?: { texts: string[]; result?: HeadItem };
  private reportTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private awaitingSpawn = false;
  private watchExit?: () => void;
  private closingDependents?: Promise<void>;
  private protocol?: AgyAcpProtocol;
  private expected = false;
  private failure = "";
  private exitedResolve!: () => void;
  readonly exited = new Promise<void>(resolve => this.exitedResolve = resolve);
  running = false;
  /**
   * `tree`: where its process is spawned (a recorder's tee around the real one); default processTreeAdapter().
   * `wiring`: its bot's member core and worker entry (absent: a core of its own, its items through `onItem`). `restart`: an
   * explicit restart's time; its workers go on once this conversation is open, which `taken` tells (until then the next head has it).
   */
  constructor(readonly config: AgyConfig, private handlers: Omit<HeadHandlers, "onItem"> & { onItem(item: HeadItem): void }, private tree?: ProcessTreeAdapter,
    private wiring: { core?: WorkerCoreFactory; sink?(item: HeadItem): void; restart?: { since: number; taken(): void } } = {}) {}
  get completionDependencies() { return this.workers?.completionDependencies ?? []; }
  /** Its workers' core, for a plugin's worker (`pluginWorkerPort`); none before it starts or without app workers. */
  get session() { return this.workers; }
  get pid() { return this.process?.pid ?? -1; }
  start() {
    if (this.process) throw new Error("ACP process already started.");
    try { this.startRuntime(); }
    catch(error) { updateAgyPermissions(this,{state:"error",message:(error as Error).message}); throw error; }
  }
  private startRuntime() {
    if (this.config.worker && !agyWorkerRuntimeEnabled()) throw new Error("Antigravity app workers are disabled pending live lifecycle validation.");
    registerAgyPermissions(this, {
      sessionId: this.config.sessionId,
      mode: this.config.bypassPermissions === true ? "yolo" : "default",
      state: "negotiating",
      message: "Starting Antigravity; mode is not active yet.",
    }, () => {
      this.protocol?.close(); this.bridge?.revoke(); this.stopped = true;
      this.requestStop(500);
    });
    try { verifyAcpRuntime(this.config.command); } catch (error) { updateAgyPermissions(this, {state:"error",message:(error as Error).message}); throw error; }
    const helperPath = resolveAgyFileHelper(this.config.command);
    verifyAgyFileHelper(helperPath, this.config.cwd);
    if (!this.config.acpHome || !isAbsolute(this.config.acpHome)) throw new Error("ACP requires a private Botling profile.");
    const home = this.config.acpHome;
    const is15 = isAgy15Command(this.config.command);
    mkdirSync(join(home, "antigravity-acp"), { recursive: true, mode: 0o700 });
    const cwd = realpathSync(this.config.cwd);
    mkdirSync(join(home, "config"), { recursive: true, mode: 0o700 });
    const hooksJson = is15
      ? JSON.stringify(buildAgy15PolicyHooks({ worker: this.config.worker === true, full: this.config.bypassPermissions === true }))
      : "{}";
    writeFileSync(join(home, "config/hooks.json"), hooksJson, { mode: 0o600 });
    writeFileSync(join(home, "config/mcp_config.json"), "{}", { mode: 0o600 });
    writeAgySkills(home, this.config.skillRoots ?? []);
    // App-owned profile only. Never import the user's CLI/global hooks, policies, or allow caches.
    writeFileSync(join(home, "antigravity-acp/settings.json"), JSON.stringify({ auth: { type: "oauth-personal" } }), { mode: 0o600 });
    writeFileSync(join(home, "antigravity-acp/trusted_workspaces.json"), JSON.stringify({ trusted: [], untrusted: [cwd] }), { mode: 0o600 });
    // The sign-in as a file in this profile (not the Keychain), so Botling can read the quota (agy-quota-api.ts).
    const signIn = agySignInEnv(home);
    const env: NodeJS.ProcessEnv = { ...signIn.env, GEMINI_HOME: home, ...(is15 ? { AGY_CLI_DISABLE_AUTO_UPDATE: "1" } : {}) };
    for (const key of ["HOME", "USER", "PATH", "TMPDIR", "LANG"]) if (process.env[key]) env[key] = process.env[key];
    if (this.config.env?.[MARK_ENV]) env[MARK_ENV] = this.config.env[MARK_ENV];
    const mcpServers = this.connectTools(cwd, home, helperPath);
    void mcpServers.catch(() => {});
    try {
      this.process = (this.tree ?? processTreeAdapter()).spawn(this.config.command, agySpawnArgs(this.config.command, home, this.config.addDirs), { cwd, env });
    } catch (error) {
      signIn.release();
      void this.closeDependents().catch(() => {});
      throw error;
    }
    const child = this.process.child;
    this.protocol = new AgyAcpProtocol(this.config, value => {
      if (!child.stdin.writable) throw new Error("ACP input closed.");
      child.stdin.write(JSON.stringify(value) + "\n");
    }, item => this.protocolItem(item), error => this.transportFailed(error.message),
      {
        localToolEvents: true,
        mcpServers,
        onAllow: (title, args) => this.bridge?.grant(title, args),
        chartPermission: (name, args) => this.bridge?.chartPermission(name, args),
        ruleTool: (name, args) => this.bridge?.ruleTool(name, args),
        revoke: () => this.bridge?.revoke(),
        onPolicy: (state, message) => {
          if (state === "active") this.bridge?.beginTurn();
          updateAgyPermissions(this, { state, message });
        },
      });
    this.attachTransport(this.process, signIn.release);
    try { if (this.pid > 0) this.config.processStarted?.(this.pid); }
    catch {
      // Hand the now-stopped head back to its owner, so that a registration
      // failure cannot allow a second head to spawn over an unconfirmed group.
      this.transportFailed("Cannot register ACP process for cleanup.");
    }
  }

  private attachTransport(managed: ManagedProcess, releaseSignIn: () => void) {
    const child = managed.child;
    this.running = true;
    this.awaitingSpawn = true;
    child.once("spawn", () => {
      this.awaitingSpawn = false;
      if (!this.stopped) void this.protocol?.start().then(() => this.drain()).catch(() => {});
    });
    child.stdin.on("error", () => {
      if (!this.stopped) this.transportFailed("ACP input closed.");
    });
    // Official ACP stderr can contain OAuth entry URLs; never expose it in chat/logs.
    child.stderr.resume();
    const lines = ndjsonLines({
      maxLineBytes: 8 * 1024 * 1024,
      onOversize: () => this.transportFailed("ACP frame exceeds limit."),
      onLine: line => {
        if (!line.trim()) return;
        try { this.protocol?.receive(JSON.parse(line)); }
        catch { this.transportFailed("Invalid ACP JSON."); }
      },
    });
    child.stdout.on("data", (chunk: Buffer) => lines.push(chunk));
    let status: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let close!: () => void;
    const closed = new Promise<void>((resolve) => { close = resolve; });
    this.watchExit = () => {
      this.watchExit = undefined;
      this.stopped = true;
      // Start on leader exit or requested stop, even when descendants hold the
      // pipes open or the leader never exits. Keep reading final stdout until close.
      void this.reportExit(closed, () => status, releaseSignIn).catch(() => this.cleanupIncomplete());
    };
    const report = (code: number | null, signal: NodeJS.Signals | null) => {
      if (status || !this.running) return;
      status = { code, signal };
      close();
      this.watchExit?.();
    };
    child.once("exit", () => this.watchExit?.());
    child.once("error", () => { this.failure ||= "Unable to start verified ACP runtime."; report(null, null); });
    child.once("close", report);
  }

  private async reportExit(closed: Promise<void>, status: () => { code: number | null; signal: NodeJS.Signals | null } | undefined, releaseSignIn: () => void) {
    const confirmed = () => this.groupConfirmedGone();
    const cleanup = Promise.allSettled([this.closeDependents(), this.stopProcess(500)]);
    const completed = await Effect.runPromise(Effect.gen(function* () {
      yield* Effect.promise(() => closed);
      yield* Effect.promise(() => cleanup);
      yield* waitForExit(confirmed, 100);
      return true;
    }).pipe(Effect.timeoutOrElse({ duration: ACP_EXIT_DEADLINE_MS, orElse: () => Effect.succeed(false) })));
    const groupUnconfirmed = !confirmed();
    if (groupUnconfirmed) this.failure = AGY_GROUP_UNCONFIRMED;
    else if (!completed || (await cleanup).some((result) => result.status === "rejected")) this.cleanupIncomplete();
    this.protocol?.close();
    this.closeInserts();
    clearTimeout(this.reportTimer);
    this.reportTimer = undefined;
    releaseSignIn();
    this.running = false;
    if (this.failure) updateAgyPermissions(this,{state:"error",message:this.failure});
    else forgetAgyPermissions(this);
    const native = status();
    this.exitedResolve();
    this.handlers.onExit({
      code: groupUnconfirmed || !completed ? 1 : native?.code ?? null,
      signal: native?.signal ?? null,
      stderr: this.failure,
      expected: completed && !groupUnconfirmed && this.expected,
      silent: completed && !groupUnconfirmed,
      ...(groupUnconfirmed ? { groupUnconfirmed: true } : {}),
    });
  }

  get retiring(): boolean { return this.stopped; }

  groupConfirmedGone(): boolean {
    try { return this.gone() === true; }
    catch { return false; }
  }

  private cleanupIncomplete() {
    this.failure ||= "ACP cleanup incomplete.";
    updateAgyPermissions(this, { state: "error", message: this.failure });
  }

  private transportFailed(message: string) {
    this.failure ||= message;
    this.stopped = true;
    this.protocol?.close();
    this.watchExit?.();
  }

  private closeDependents(): Promise<void> {
    return this.closingDependents ??= Promise.allSettled([this.workers?.close(), this.bridge?.close()]).then((results) => {
      if (results.some((result) => result.status === "rejected")) {
        this.closingDependents = undefined;
        this.cleanupIncomplete();
        throw new Error(this.failure);
      }
    });
  }

  private async stopProcess(graceMs: number): Promise<TerminateResult> {
    return await this.process?.terminate({ graceMs }) ?? { killed: [], forced: false };
  }
  /** The protocol's items: the end of an attempt cancelled for a resend is held back (the turn goes on); another closes the offers. */
  private protocolItem(item: HeadItem) {
    if (item.kind === "result") {
      if (this.restarting) { this.restarting.result = item; return; }
      this.closeInserts();
    }
    if (item.kind === "init") {
      const provisional = this.config.sessionId;
      this.config.sessionId = item.sessionId;
      if (provisional !== item.sessionId) this.workers?.core.ownerRenamed(provisional, item.sessionId);
      updateAgyPermissions(this, {sessionId:item.sessionId});
    }
    this.handlers.onItem(item);
    if (item.kind === "init" && this.workers && this.wiring.restart) {
      this.wiring.restart.taken();
      void this.workers.resumeRestarted().catch((error: unknown) => ignore("agy-acp: resuming the workers a restart cut", error));
    }
  }
  /** A restart now would leave a worker's report neither read nor unread. */
  get restartBlocker(): string | undefined {
    return this.workers?.showingReport ? "Worker report delivery is uncertain. Inspect the original coordinator conversation before any retry." : undefined;
  }
  private connectTools(cwd:string, home:string, helperPath = resolveAgyFileHelper(this.config.command)) {
    if (!this.config.worker && agyWorkerRuntimeEnabled()) this.workers = new AgyWorkers(this.config, this.wiring.sink ?? this.handlers.onItem,
      (taskId, text, taskRun) => { this.queue.push({text, uuid:randomUUID(), images:[], taskId, taskRun}); queueMicrotask(() => { void this.drain(); }); },
      (config, handlers) => createAgyWorkerHead(config, handlers, (c,h) => new AgyAcpHead(c,h,this.tree)), this.wiring.core, this.wiring.restart?.since);
    this.bridge = new AgyMcpBridge(
      cwd,
      home,
      this.workers ? (name, args) => this.workers!.tool(name, args) : undefined,
      this.config.processStarted,
      helperPath,
      () => this.protocol?.fullPermissionActive === true,
      item => this.handlers.onItem(item),
      this.config.addDirs,
      this.config.worker === true ? this.config.workerNotify : undefined,
      this.config.browser ? (name, args) => this.config.browser!(name, args, this.config.worker === true ? "worker" : "coordinator") : undefined,
      this.config.worker === true ? undefined : this.config.routines,
      {},
      this.config.extraTools, this.config.worker === true,
      this.config.worker === true ? this.config.commandWaitMs : undefined,
      this.config.worker === true ? this.config.workerWait : undefined,
      this.config.worker === true && this.config.env?.[MARK_ENV] ? { [MARK_ENV]: this.config.env[MARK_ENV] } : {},
    );
    this.bridge.attach = () => this.takeInserts();
    this.bridge.onCommandEnd = () => this.commandEnded?.();
    this.bridge.wordsWaiting = () => this.insertOpen && !this.stopped && this.inserts.length > 0;
    return this.bridge.start().then(server => [server]);
  }
  send(text: string, uuid: string, images: string[] = [], options: { chart?: ChartResources } = {}) {
    if (!this.protocol || this.stopped) throw new Error("ACP not running.");
    const sent = this.config.worker ? text : `${AGY_REPLY_REMINDER}\n\n${text}`;
    this.queue.unshift({text: sent, uuid, images, chart: this.config.worker ? undefined : options.chart}); void this.drain();
  }
  private async drain() {
    if (this.sending || this.stopped || this.awaitingSpawn || !this.protocol) return;
    if (!this.queue.length) return;
    // A report that must wait keeps none behind it back (the tidy takes only its own worker's).
    const request = this.queue.find(q => this.mayGo(q));
    if (!request) {
      clearTimeout(this.reportTimer);
      this.reportTimer = setTimeout(() => { this.reportTimer = undefined; void this.drain(); }, 100);
      return;
    }
    clearTimeout(this.reportTimer); this.reportTimer = undefined;
    this.queue.splice(this.queue.indexOf(request), 1);
    const reports = request.taskId && request.taskRun !== undefined
      ? this.workers?.beginReportBatch(request.taskId, request.taskRun, this.waitingReports()) ?? [] : [];
    // A stale report is dropped; the bot may be holding its line for it (`reportsWaiting`), so it hears.
    if (request.taskId && !reports.length) { this.handlers.onItem(this.pendingItem()); void this.drain(); return; }
    this.sending = true;
    // A report turn never passes the bot's Delivery.compose: graphic mode's per-turn rule comes from here, read now.
    const rule = request.taskId && !this.config.worker ? this.config.graphicRule?.() ?? null : null;
    const graphic = rule !== null;
    const due = request.taskId && !this.config.worker ? this.config.dueNote?.() ?? null : null;
    if (request.taskId) {
      const claimed = new Map(reports.map(report => [report.id, report.run]));
      this.queue = this.queue.filter(q => !q.taskId || claimed.get(q.taskId) !== q.taskRun);
      const otherTaskIds = reports.slice(1).map(report => report.id);
      this.handlers.onItem({ kind: "backgroundTurn", taskId: request.taskId, run: request.taskRun, ...(otherTaskIds.length ? { otherTaskIds } : {}),
        ...(graphic ? { graphicMode: true as const } : {}) });
    }
    // Read as the turn goes out, not when it was queued: a worker may have reported in between.
    const atWork = this.stillAtWorkNote(request.taskId);
    this.inserts = []; this.insertOpen = true;
    const protocol = this.protocol;
    const submit = (text: string, id: string, images: string[], chart?: ChartResources) => {
      const access = chart && this.bridge?.chartPrompt(chart);
      return protocol.send(access ? `${text}\n\n${access.instruction}` : text, id, images, access?.activate);
    };
    try {
      const text = reports.length ? reports.map(report => reportTag(report, "checkpoint")).join("\n\n") : request.text;
      let sent = [atWork, rule ?? "", due ?? "", text].filter(Boolean).join("\n\n");
      let chart = request.chart;
      let completed = await submit(sent, request.uuid, request.images, chart);
      // Cancelled for words no tool result carried: the same turn again, the words added (a turn that ended on its
      // own meanwhile gets only the words). Its end is the turn's end.
      while (this.restarting && !this.stopped && this.protocol) {
        const { texts, result } = this.restarting; this.restarting = undefined;
        const words = `${this.insertNote()}\n${texts.join("\n\n")}`;
        const continuing = !result || result.kind !== "result" || result.how === "cancelled";
        sent = continuing ? `${AGY_RESTART_NOTE}\n\n${sent}\n\n${words}` : words;
        if (!continuing) chart = undefined;
        this.insertOpen = true;
        this.handlers.onItem({ kind: "textBlock" });
        completed = await submit(sent, randomUUID(), [], chart);
      }
      for (const report of reports) this.workers?.finishReport(report.id, report.run, completed === true);
    }
    catch (error) {
      for (const report of reports) this.workers?.finishReport(report.id, report.run, false);
      this.failure = (error as Error).message;
      await this.terminate();
    }
    finally {
      this.closeInserts(); this.bridge?.revoke(); this.sending = false;
      this.handlers.onItem(this.pendingItem());
      void this.drain();
    }
  }
  private pendingItem() { return {kind:"managedPending" as const,pending:!!this.workers?.hostedLive.length || this.queue.some(q=>!!q.taskId)}; }
  reportsWaiting(): boolean {
    return !this.stopped && this.queue.some(q => !!q.taskId && q.taskRun !== undefined && !!this.workers?.canReport(q.taskId, q.taskRun));
  }
  private mayGo({ taskId }: { taskId?: string }): boolean { return !taskId || (this.config.canStartReport?.(taskId) ?? true); }
  private waitingReports() {
    const waiting = new Map<string, number>();
    for (const request of this.queue) {
      if (!request.taskId || request.taskRun === undefined) break;
      if (!this.mayGo(request)) continue;
      waiting.set(request.taskId, request.taskRun);
    }
    return waiting;
  }

  /**
   * Its own workers still at work (`reportingTask`, the one whose report this turn carries, left out). Without it a
   * turn says nothing of them, and the model took a worker it had just sent off for done: "already written", of a
   * file that held only the worker's write probe. Never shown or archived, like AGY_REPLY_REMINDER.
   */
  private stillAtWorkNote(reportingTask?: string): string {
    if (this.config.worker || !this.workers) return "";
    const busy = this.workers.list().filter(w => w.state === "running" && !w.owner && w.id !== reportingTask);
    if (!busy.length) return "";
    const names = busy.map(w => `"${w.name}" (task_id ${w.id})`).join(", ");
    return agyWorkersBusy(busy.length, names);
  }
  /**
   * Words for the turn under way (your message while it works; a worker's app_send_message): they ride on its next tool
   * result (a waiting run_command answers early for them, its command going on in the background), once (`inserted` with `id` says they did). false: no turn can take them now. A turn that ends without
   * another tool call drops them, unsaid: the sender's own queue keeps them for the next turn.
   */
  offerInsert(id: string, text: string): boolean {
    if (!this.insertOpen || this.stopped || !text.trim()) return false;
    this.inserts.push({ id, text });
    if (!this.insertTimer) this.armInsertTimer(agyInsertTiming.waitMs);
    this.bridge?.hurryCommands();
    return true;
  }
  private armInsertTimer(ms: number) {
    clearTimeout(this.insertTimer);
    this.insertTimer = setTimeout(() => { this.insertTimer = undefined; this.insertStalled(); }, ms);
  }
  /**
   * No tool result carried the words within agyInsertTiming.waitMs: the turn is cancelled (session/cancel) and sent
   * again with them (`drain`), as T3 Code steers ACP agents ("steering by interrupt-restart"). The words are taken here,
   * so no later tool result carries them too. A tool at work or an approval open carries them when it returns.
   */
  private insertStalled() {
    if (!this.insertOpen || this.stopped || !this.inserts.length || this.restarting || !this.protocol) return;
    if (this.bridge?.busy || this.protocol.approving) { this.armInsertTimer(agyInsertTiming.recheckMs); return; }
    const taken = this.inserts.splice(0);
    this.restarting = { texts: taken.map(insert => insert.text) };
    for (const { id } of taken) this.handlers.onItem({ kind: "inserted", id });
    this.protocol.interrupt();
  }
  private insertNote() { return this.config.worker ? AGY_WORKER_INSERT_NOTE : AGY_INSERT_NOTE; }
  /** Takes back words not delivered yet (false: none under that id). */
  withdrawInsert(id: string): boolean {
    const before = this.inserts.length;
    this.inserts = this.inserts.filter(insert => insert.id !== id);
    return this.inserts.length !== before;
  }
  private closeInserts() { this.insertOpen = false; this.inserts = []; this.restarting = undefined; clearTimeout(this.insertTimer); this.insertTimer = undefined; }
  /** The bridge's hook on each tool result: the words offered since the last one, said once. */
  private takeInserts(): string | undefined {
    if (!this.insertOpen || this.stopped || !this.inserts.length) return undefined;
    const taken = this.inserts.splice(0);
    clearTimeout(this.insertTimer); this.insertTimer = undefined;
    for (const { id } of taken) this.handlers.onItem({ kind: "inserted", id });
    return `${this.insertNote()}\n${taken.map(insert => insert.text).join("\n\n")}`;
  }
  answer(id: string, allow: boolean, input: Record<string, unknown>, message?: string) {
    if (id.startsWith("worker:")) this.workers?.answer(id,allow,input,message);
    else if (id.startsWith("agy-mcp:")) this.bridge?.answer(id,allow);
    else this.protocol?.answer(id, allow);
  }
  /** Nothing to hand on: ACP takes no rules, so each call is asked about and the app answers what a rule covers (`BotQuestions.ask`). */
  allow(_rules: string[]) {}
  // Stop ends the coordinator's turn only: app-managed workers are their own processes and carry on (workers.ts).
  interrupt(): string {
    this.closeInserts();
    clearTimeout(this.reportTimer);
    this.reportTimer = undefined;
    this.queue = this.queue.filter(q => !!q.taskId);
    this.protocol?.interrupt();
    void this.bridge?.cancel();
    if (!this.protocol?.initialized) this.requestStop(500);
    return randomUUID();
  }
  /** Its model and effort in place (`AgyAcpProtocol.applySettings`), where that is on; false: restart it instead. */
  canApplySettings(target: HotSettings): boolean {
    return agyHotSettingsEnabled() && !this.stopped && !this.sending && !!this.protocol?.canApplySettings(target);
  }
  async applySettings(target: HotSettings): Promise<boolean> {
    if (!this.canApplySettings(target)) return false;
    return this.protocol!.applySettings(target);
  }
  /** Stops one app-managed worker (not the head's turn); false when it is not at work. */
  async cancelWorker(id: string): Promise<boolean> { return (await this.workers?.cancelTask(id)) ?? false; }
  // WorkerHost (workers.ts): each worker is its own ACP process under this head.
  readonly workerHost = agyWorkerHost(() => this.workers);
  readonly workerHostKind = "agy-acp" as const;
  readonly steersRunning = false;
  listWorkers(): WorkerInfo[] { return this.workerHost.listWorkers(); }
  sendToWorker(id: string, text: string): WorkerSendResult | Promise<WorkerSendResult> { return this.workerHost.sendToWorker(id, text); }
  stopWorker(id: string, waitNote?: string): Promise<boolean> { return this.workerHost.stopWorker(id, waitNote); }
  setWorkerOwner(id: string, owner: WorkerOwner | null): WorkerOwnerResult { return this.workerHost.setWorkerOwner(id, owner); }
  finish() { this.requestStop(500); }
  private requestStop(graceMs: number) { void this.terminate(graceMs).catch(() => this.cleanupIncomplete()); }
  /** Whether its process tree is gone, checked now (no process: nothing to wait for; unknown: undefined). */
  gone(): boolean | undefined { return this.process ? this.process.gone?.() : true; }
  async terminate(graceMs = 1500): Promise<TerminateResult> {
    this.closeInserts();
    this.expected = true;
    this.stopped = true;
    clearTimeout(this.reportTimer);
    this.reportTimer = undefined;
    this.queue = [];
    this.protocol?.close();
    const cleanup = Promise.allSettled([this.closeDependents(), this.stopProcess(graceMs)]);
    this.watchExit?.();
    const [dependents, process] = await cleanup;
    if (dependents.status === "rejected" || process.status === "rejected") {
      this.cleanupIncomplete();
      throw new Error(this.failure);
    }
    return process.value;
  }
}
