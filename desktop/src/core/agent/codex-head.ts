// A bot's Codex head: one long-lived `codex app-server` over stdio, and which Codex thread each bot session is
// (split out of codex.ts, M7-S11; the protocol `CodexSession` stays there).
import { HtmlPreviewOutput } from "../app-tools/html-preview";
import { capabilitiesOf } from "./capabilities";
import { monitorUnconfirmed } from "../prompt-arch/notes";
import { claudeConfigFolder } from "../claude-files";
import { HEAD_CAPABILITIES, type HeadAdapter } from "./head-adapter";
import { inspectClaudeRestart } from "../claude-restart";
import { HTML_RENDER_CHART, HTML_RENDER_TOOL } from "../../contract/html-render";
import { SEND_PROGRESS_NOTE } from "../app-tools/registry";
import { MANAGED_TOOLS, MANAGED_TOOL_SIGNATURE, managedSignature,
  type ManagedInventory, type HeadItem, type CodexOutput, type WorkerDependency, type WorkerRecord } from "./codex-types";
import { CodexSession } from "./codex";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../durable/atomic";
import { processTreeAdapter, type ManagedProcess, type ProcessTreeAdapter, type TerminateResult } from "../process/tree";
import { childEnvironment } from "./runner";
import { codexLogsFile, codexRetryAt } from "./codex-retry-log";
import { cliStartError, resolveExecutable } from "../process/executable";
import type { HeadHandlers } from "./head";
import type { WorkerHost, WorkerInfo, WorkerOwner, WorkerOwnerResult, WorkerSendResult } from "./workers";
import { EditorTransport, type ComponentEditorAction, type ComponentEditorRoute } from "./component-editor";
import type { BotToolRunner } from "../bot-tools";
import type { HotSettings } from "./hot-settings";
import { loadMonitors, saveMonitors, type CommandMonitor } from "./monitors";
import type { WorkerCoreFactory } from "../worker-core";

/** The reply: the last message that is not commentary (the final answer); else the last one. */
export function reply(said: { text: string; phase: string | null }[]): string {
  return (said.findLast((s) => s.phase !== "commentary") ?? said.at(-1))?.text ?? "";
}

// ---------------------------------------------------------------------------------------------
// Which Codex thread each bot session is (`CodexThreads`): codex names its threads itself, while a
// bot names its session (a UUID) before it starts. Under <core>/codex-threads/, as 1.x.

// app_tickets is additive too (2026-12-24): a thread started without it, or with an earlier form of it, resumes on its fixed list.
// So is html_render's sentence on ticket charts, which a thread started before it does not have.
// A signature is the tool list, or `{ tools, revision }` when there are extra tools.
const withoutTickets = (signature: string) => {
  type Tool = { name: string; description?: string };
  const made = JSON.parse(signature) as Tool[] | { tools: Tool[] };
  const kept = (tools: Tool[]) => tools.filter(tool => tool.name !== "app_tickets")
    .map(tool => tool.name === HTML_RENDER_TOOL && tool.description ? { ...tool, description: tool.description.replace(HTML_RENDER_CHART, "") }
      : tool.name === "app_send_message" && tool.description ? { ...tool, description: tool.description.replace(SEND_PROGRESS_NOTE, "") } : tool);
  return JSON.stringify(Array.isArray(made) ? kept(made) : { ...made, tools: kept(made.tools) });
};

// app_read is additive. A coordinator that predates it can still resume its fixed tool list.
const PRE_READ_TOOL_SIGNATURE = JSON.stringify(MANAGED_TOOLS.filter(tool => tool.name !== "app_read"));
// From 2026-12-17 to 2026-12-19 app_read's text said it read only the bot's own files (.bot). A thread started then still
// resumes: its tools keep that text, and app_read reads its whole working folder again, as before.
const OWN_FILES_READ_TEXT = {
  description: "Read a UTF-8 text file or list one level of a directory among this bot's own files: its .bot folder (memory, archive, attachments, artifacts, workers' logs; not .bot/worktrees), or the main bot's and Maintainer's own folder. Files up to 1 MiB return at most 4096 Unicode characters per call. Directory entries are capped at 100 and may be truncated. Paths must stay there after resolving symlinks. Secret-like names are blocked.",
  path: "A path relative to this bot's folder (such as .bot/memory.md), or an absolute path inside its own files. Use .bot (the main bot: .) to list them.",
};
const OWN_FILES_READ_TOOL_SIGNATURE = JSON.stringify(MANAGED_TOOLS.map((tool) => {
  if (tool.name !== "app_read") return tool;
  const schema = tool.inputSchema as { properties: Record<string, Record<string, unknown>> };
  return { ...tool, description: OWN_FILES_READ_TEXT.description,
    inputSchema: { ...schema, properties: { ...schema.properties, path: { ...schema.properties.path, description: OWN_FILES_READ_TEXT.path } } } };
}));

export class CodexThreads {
  constructor(readonly folder: string) {}

  private file(session: string, suffix = "") {
    return join(this.folder, session.toLowerCase() + suffix);
  }

  thread(session: string): string | null {
    try {
      const text = readFileSync(this.file(session), "utf8").trim();
      return text || null;
    } catch {
      return null;
    }
  }

  save(thread: string, session: string) {
    mkdirSync(this.folder, { recursive: true });
    const old = this.thread(session);
    if (old && old !== thread) {
      // The old transcript stays findable when a tool change needed a new coordinator.
      const lineage = this.file(session, ".previous-threads");
      const known = existsSync(lineage) ? readFileSync(lineage, "utf8") : "";
      if (!known.split("\n").includes(old)) writeFileAtomic(lineage, `${known}${old}\n`);
    }
    writeFileAtomic(this.file(session), thread);
  }

  isManaged(session: string, thread: string, options: ManagedInventory = {}): boolean {
    try {
      const stamp = JSON.parse(readFileSync(this.file(session, ".managed"), "utf8"));
      if (stamp?.thread !== thread) return false;
      const same = (signature: string) => stamp.tools === signature || withoutTickets(stamp.tools) === withoutTickets(signature);
      if (options.extraTools?.length) return same(managedSignature(options));
      // The standard inventories are also valid for project bots. Additive tools arrive at the next thread/start.
      return [MANAGED_TOOL_SIGNATURE, OWN_FILES_READ_TOOL_SIGNATURE, PRE_READ_TOOL_SIGNATURE]
        .some(same);
    } catch {
      return false;
    }
  }

  markManaged(thread: string, session: string, inventory?: ManagedInventory) {
    mkdirSync(this.folder, { recursive: true });
    writeFileAtomic(this.file(session, ".managed"), JSON.stringify({ thread, tools: managedSignature(inventory) }));
  }

  workers(session: string): WorkerRecord[] {
    try {
      const value = JSON.parse(readFileSync(this.file(session, ".workers.json"), "utf8"));
      return Array.isArray(value)
        ? value.filter((row) => row && typeof row.id === "string" && typeof row.name === "string" && typeof row.instructions === "string" && typeof row.run === "number")
        : [];
    } catch {
      return [];
    }
  }

  saveWorkers(records: WorkerRecord[], session: string) {
    mkdirSync(this.folder, { recursive: true });
    writeFileAtomic(this.file(session, ".workers.json"), JSON.stringify(records));
  }
}

// ---------------------------------------------------------------------------------------------
// The process

export interface CodexHeadConfig extends ManagedInventory {
  /** The bot tools (core/bot-tools.ts: the Note and the other app-state tools): the coordinator's and its workers'. */
  browser?: BotToolRunner;
  restartWorkers?: WorkerRecord[];
  /** After an explicit restart (its time): the workers the ledger says it interrupted are checked and resumed. */
  restartRecovery?: number;
  /** The member's core (Bot: its worker ledger and projections); absent: codex-threads/<session>.workers.json. */
  workerCore?: WorkerCoreFactory;
  /** Where its workers' items go (Bot: its one worker entry); absent: `onItem` with the coordinator's. */
  workerSink?: (item: HeadItem) => void;
  strictResume?: boolean;
  restartTurn?: string;
  /** `codex`, or the fake app-server's interpreter for tests. */
  command: string;
  /** Plugins' skill folders (`CodexConfig.skillRoots`). */
  skillRoots?: string[];
  prefixArgs?: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  /** The bot's session (a UUID): the thread it names is kept in `threads`. */
  sessionId: string;
  resume: boolean;
  threads: CodexThreads;
  instructions: string;
  workerInstructions: string | null;
  workerNotify?: (args: Record<string, unknown>) => unknown;
  /** A standalone Codex worker's app_wait. */
  workerWait?: (args: Record<string, unknown>, ask?: boolean, tool?: "app_progress") => Promise<unknown>;
  workerInstructionsFor?: () => string;
  model?: string | null;
  workerModel?: string | null;
  effort?: string | null;
  workerEffort?: string | null;
  workerFast?: boolean | null;
  /** The bot's scheduled-routines.json, for `app_routines` (null: none). */
  routinesFile?: string | null;
  /** Codex's own reviewer answers escalations (default on). */
  autoMode?: boolean;
  /** Explicit opt-in: no approval prompts and no Codex sandbox. */
  bypassPermissions?: boolean;
  /** More folders it may write (its `--add-dir` folders; 1.x's `writableRoots`). */
  writableRoots?: string[];
  componentEditor?: ComponentEditorRoute | null;
  /** Register the separate Claude process with the app's existing process ledger. */
  editorStarted?: (pid: number) => void;
  /** Codex's log, read for when a retry goes (undefined: CODEX_HOME's logs_2.sqlite; null: never read). */
  retryLog?: string | null;
  /** `CodexConfig.graphicRule`: graphic mode's rule for its worker-report turns, read as each goes out. */
  graphicRule?: () => string | null;
  /** `CodexConfig.dueNote`. */
  dueNote?: () => string | null;
  /** `CodexConfig.drawingMethod`. */
  drawingMethod?: (path: string) => string | null;
}

/** One long-lived `codex app-server` for one bot session: `CodexSession` over its stdio. */
export class CodexHead implements HeadAdapter {
  readonly engine = "codex" as const;
  readonly capabilities = HEAD_CAPABILITIES.codex;
  /** The Maintainer's component editors: their own Claude processes. */
  private editors: EditorTransport;
  private process: ManagedProcess | null = null;
  private buffer = "";
  private stderrTail = "";
  private printed = false;
  private expected = false;
  private closed = false;
  private failure: string | null = null;
  /** Codex refused the restart's strict resume (`HeadExit.resumeRefused`). */
  private resumeRefused = false;
  private savedWorkers = "";
  private savedMonitors = "";
  readonly session: CodexSession;
  /** Which retry notification the log is being read for (a newer one wins). */
  private retryLookup: number | null = null;
  private exitedResolve!: () => void;
  readonly exited = new Promise<void>((resolve) => (this.exitedResolve = resolve));
  running = false;

  constructor(readonly config: CodexHeadConfig, private handlers: HeadHandlers & { onItem(item: HeadItem): void }, private adapter: ProcessTreeAdapter = processTreeAdapter()) {
    this.editors = new EditorTransport({
      item: (task, run, item) => this.perform(this.session.componentEditorItem(task, run, item)),
      failed: (task, run, reason, fresh) => this.perform(this.session.componentEditorFailed(task, run, reason, fresh)),
      started: (task, run, pid) => {
        this.perform(this.session.componentEditorStarted(task, run, pid));
        this.config.editorStarted?.(pid);
      },
    }, adapter);
    let resumeThread: string | null = null;
    if (config.resume) {
      const thread = config.workerNotify ? config.sessionId : config.threads.thread(config.sessionId);
      // Dynamic tools cannot change on resume. Preserve threads with a compatible inventory.
      if (thread && (!config.workerInstructions || config.threads.isManaged(config.sessionId, thread, {
        extraTools: config.extraTools, tabToolStamp: config.tabToolStamp,
      }))) resumeThread = thread;
    }
    if (config.workerNotify && config.resume && !resumeThread) throw new Error("Missing Codex worker thread mapping.");
    let restoredMonitors: CommandMonitor[] = [];
    try { if (!config.workerNotify) restoredMonitors = loadMonitors(config.threads.folder, config.sessionId); } catch { restoredMonitors = []; }
    const uncertain = restoredMonitors.filter((m) => m.wake === "dispatching" || m.wake === "uncertain").map((m) => m.id);
    const recovery = uncertain.length ? monitorUnconfirmed(uncertain.join(", ")) : "";
    this.session = new CodexSession({
      cwd: config.cwd, ...(config.skillRoots?.length ? { skillRoots: config.skillRoots } : {}), instructions: config.instructions + recovery, workerInstructions: config.workerInstructions, ...(config.workerInstructionsFor ? { workerInstructionsFor: config.workerInstructionsFor } : {}), resumeThread,
      extraTools: config.extraTools,
      model: config.model ?? null, workerModel: config.workerModel ?? null, effort: config.effort ?? null,
      workerNotify: config.workerNotify,
      workerWait: config.workerWait,
      asyncOutput: outputs => this.perform(outputs),
      workerEffort: config.workerEffort ?? null, workerFast: config.workerFast ?? null,
      restartWorkers: config.restartWorkers, restartRecovery: config.restartRecovery, strictResume:config.strictResume, restartTurn:config.restartTurn,
      restoredWorkers: config.workerInstructions && !config.workerCore ? config.threads.workers(config.sessionId) : [],
      workerCore: config.workerCore ? (options) => config.workerCore!(options, { codex: { threads: config.threads, session: config.sessionId } }) : undefined,
      routinesFile: config.routinesFile ?? null, ownerSession: config.sessionId, restoredMonitors,
      autoMode: config.autoMode ?? true,
      bypassPermissions: config.bypassPermissions === true,
      writableRoots: config.writableRoots ?? [],
      componentEditor: config.componentEditor,
      ...(config.graphicRule ? { graphicRule: config.graphicRule } : {}),
      ...(config.dueNote ? { dueNote: config.dueNote } : {}),
      ...(config.drawingMethod ? { drawingMethod: config.drawingMethod } : {}),
    });
    this.savedWorkers = JSON.stringify(this.session.workerRecords);
    this.savedMonitors = JSON.stringify(restoredMonitors);
  }

  get restartWorkers() { return this.session.restartWorkers; }
  get restartBlocker() { return this.session.restartBlocker; }
  get restartTurn() { return this.session.restartTurn; }

  get pid() {
    return this.process?.pid ?? -1;
  }

  start() {
    const env = childEnvironment(this.config.env);
    const managed = this.adapter.spawn(resolveExecutable(this.config.command, env), [...(this.config.prefixArgs ?? []), "app-server"], { cwd: this.config.cwd, env });
    this.process = managed;
    this.running = true;
    const child = managed.child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.read(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-8_000);
    });
    child.stdin.on("error", () => { /* EPIPE once it exited */ });
    let reported = false;
    const report = (code: number | null, signal: NodeJS.Signals | null, extra = "") => {
      if (reported) return;
      reported = true;
      this.running = false;
      this.closed = true;
      if (this.buffer.trim()) this.line(this.buffer.trim());
      this.buffer = "";
      this.stopEditors();
      this.exitedResolve();
      const stderr = [this.failure, this.stderrTail.trim(), extra].filter(Boolean).join("\n");
      // Its workers' turns went with it: their runs end (failed), and their reports wait in the journal for the next head.
      this.perform(this.session.exited(stderr));
      this.handlers.onExit({
        code: this.failure ? 1 : code, signal, stderr,
        expected: this.expected, silent: !this.printed, ...(this.resumeRefused ? { resumeRefused: true as const } : {}),
      });
    };
    child.once("error", (error) => report(null, null, cliStartError("codex", this.config.command, error)));
    child.once("close", (code, signal) => report(code, signal));
    this.perform(this.session.start());
  }

  /**
   * When the retry goes, from Codex's log (read-only, codex-retry-log.ts): a few tries over about
   * 25 s, as codex 0.163.0 writes its log rows in batches (seen about 10 s late). Found: the same
   * item again with `retryAt` (the bot takes it only while that attempt is still the one it shows).
   */
  private findRetryTime(item: Extract<HeadItem, { kind: "apiRetry" }>) {
    const file = this.config.retryLog === undefined ? codexLogsFile(childEnvironment(this.config.env)) : this.config.retryLog;
    if (!file) return;
    const since = Date.now() - 2_000;
    const lookup = this.retryLookup = (this.retryLookup ?? 0) + 1;
    const look = (waits: number[]) => {
      const [wait, ...later] = waits;
      if (wait === undefined) return;
      setTimeout(() => {
        if (this.closed || this.retryLookup !== lookup) return;
        void codexRetryAt({ file, thread: item.thread, attempt: item.attempt, since }).then((at) => {
          if (this.closed || this.retryLookup !== lookup) return;
          if (at === null) return look(later);
          this.handlers.onItem({ ...item, retryAt: at });
        });
      }, wait).unref?.();
    };
    look([500, 3_000, 4_000, 4_000, 4_000, 8_000]);
  }

  private read(chunk: string) {
    this.printed = true;
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.line(line);
    }
  }

  private line(line: string) {
    this.perform(this.session.receive(line));
  }

  /** Does what the session says, in order (writes keep their order). Worker records are saved first. */
  private perform(outputs: CodexOutput[]) {
    const records = this.session.workerRecords;
    const text = JSON.stringify(records);
    // With the member's core, its worker ledger is the record: the old journal is no longer written.
    if (text !== this.savedWorkers && this.config.workerInstructions && !this.config.workerCore) {
      this.config.threads.saveWorkers(records, this.config.sessionId);
      this.savedWorkers = text;
    }
    // A monitor's state is written before what it leads to is done (its command, its wake).
    const monitors = this.session.monitorRecords;
    const monitorText = JSON.stringify(monitors);
    const monitorsChanged = monitorText !== this.savedMonitors;
    if (monitorsChanged) {
      saveMonitors(this.config.threads.folder, this.config.sessionId, monitors);
      this.savedMonitors = monitorText;
    }
    for (const output of outputs) {
      switch (output.kind) {
        case "write":
          if (!this.closed && this.process) this.process.child.stdin.write(`${JSON.stringify(output.value)}\n`);
          break;
        case "item":
          if (output.worker && this.config.workerSink) { this.config.workerSink(output.item); break; }
          this.handlers.onItem(output.item);
          if (output.item.kind === "apiRetry") this.findRetryTime(output.item);
          break;
        case "thread": {
          if (this.config.workerNotify) { this.handlers.onItem({ kind: "init", sessionId: output.id }); break; }
          this.config.threads.save(output.id, this.config.sessionId);
          if (this.config.workerInstructions && output.id !== this.session.config.resumeThread) {
            this.config.threads.markManaged(output.id, this.config.sessionId, this.config);
          }
          this.handlers.onItem({ kind: "init", sessionId: this.config.sessionId });
          break;
        }
        case "recoverEditor": {
          const launch=this.config.componentEditor?.launch;
          const outcome=launch?inspectClaudeRestart({cwd:launch.cwd,configDir:claudeConfigFolder({...process.env,...launch.env}),sessionId:output.session,checkpoint:output.checkpoint}):{state:'blocked' as const,reason:'Original component-editor definition is unavailable; no replacement was created.'};
          this.perform(this.session.recoverEditor(output.task,output.run,outcome));
          break;
        }
        case "componentEditor":
          this.performEditor(output.action);
          break;
        case "browser": {
          const reply = (payload: unknown, success: boolean) => {
            const contentItems = [{ type: "inputText", text: typeof payload === "string" ? payload : JSON.stringify(payload) }];
            const image = capabilitiesOf("codex").toolResultImages && payload instanceof HtmlPreviewOutput
              ? [{ type: "inputImage", imageUrl: `data:image/png;base64,${payload.png.toString("base64")}` }] : [];
            if (!this.closed && this.process) {
              this.process.child.stdin.write(`${JSON.stringify({
                jsonrpc: "2.0", id: output.rpcId, result: { success, contentItems: [...contentItems, ...image] },
              })}\n`);
            }
          };
          const run = this.config.browser;
          if (!run) { reply({ error: "That tool is not available here." }, false); break; }
          void run(output.tool, output.args, output.worker ? "worker" : "coordinator").then((result) => reply(result, true), (error) => reply({ error: (error as Error).message }, false));
          break;
        }
        case "close":
          this.stopEditors();
          this.closeInput();
          break;
        case "failed":
          this.failure = output.message;
          if (output.resumeRefused) this.resumeRefused = true;
          this.stopEditors();
          this.closeInput();
          void this.process?.terminate({ graceMs: 1_000 });
          break;
      }
    }
    if (monitorsChanged) for (const record of monitors) this.handlers.onItem({ kind: "monitorState", record });
  }

  private stopEditors() {
    this.editors.stopAll();
  }

  private performEditor(action: ComponentEditorAction) {
    this.editors.perform(action);
  }

  private closeInput() {
    if (this.closed || !this.process) return;
    this.closed = true;
    this.process.child.stdin.end();
  }

  send(text: string, _uuid?: string, images: string[] = []) {
    this.perform(this.session.send(text, images));
  }

  canApplySettings(target: HotSettings): boolean {
    return !this.closed && this.running && this.session.canApplySettings(target);
  }

  /** Its model and effort from its next turn on, in this same thread (`CodexSession.applySettings`). */
  async applySettings(target: HotSettings): Promise<boolean> {
    if (this.closed || !this.running || !this.session.applySettings(target)) return false;
    if ("model" in target) this.config.model = this.session.config.model;
    if ("effort" in target) this.config.effort = this.session.config.effort;
    return true;
  }

  /** Words for the turn under way (`turn/steer`); false when it has none. */
  steer(text: string, offerId?: string): boolean {
    const { joined, out } = this.session.steer(text, offerId);
    this.perform(out);
    return joined;
  }

  answer(requestId: string, allow: boolean, input: Record<string, unknown>, message?: string) {
    if (requestId.startsWith("worker:")) {
      this.perform(this.session.answerWorker(requestId, allow, message, input).out);
      return;
    }
    this.perform(this.session.answer(requestId, allow, allow ? undefined : message));
  }

  /** Forward only the rules the app has already approved to its existing Claude children. */
  allow(rules: string[]) {
    const launch = this.config.componentEditor?.launch;
    if (!launch) return;
    launch.allowRules = [...rules];
    this.editors.allow(rules);
  }

  interrupt(): string {
    this.perform(this.session.interrupt());
    return "";
  }

  /** Workers at work now. */
  get workers(): string[] {
    return this.session.runningWorkers;
  }

  /** The live worker and monitor snapshot the completion judge reads. */
  get completionDependencies(): WorkerDependency[] {
    return this.session.completionDependencies;
  }

  cancelWorkers(ids?: Set<string>) {
    this.perform(this.session.cancelWorkers(ids));
  }

  // WorkerHost (workers.ts): a worker is a thread of this app-server; the coordinator's Stop leaves it be.
  private workerHostImpl?: WorkerHost;
  get workerHost(): WorkerHost { return this.workerHostImpl ??= codexWorkerHost(this.session, (out) => this.perform(out), () => !this.closed && this.running); }
  readonly workerHostKind = "codex-thread" as const;
  readonly steersRunning = true;
  listWorkers(): WorkerInfo[] { return this.workerHost.listWorkers(); }
  sendToWorker(id: string, text: string): WorkerSendResult { return this.workerHost.sendToWorker(id, text) as WorkerSendResult; }
  stopWorker(id: string, waitNote?: string): Promise<boolean> { return this.workerHost.stopWorker(id, waitNote); }
  setWorkerOwner(id: string, owner: WorkerOwner | null): WorkerOwnerResult { return this.workerHost.setWorkerOwner(id, owner); }

  /** The sub-bot hand-off's wrap-up request to one worker at work (false: it is not at work, nothing was sent). */
  messageRunningWorker(id: string, text: string): boolean {
    if (!this.session.runningWorkers.includes(id)) return false;
    this.perform(this.session.wrapUpWorker(id, text));
    return true;
  }

  /** Stdin closes once the turn under way and its workers' reports are done (going to sleep). */
  finish() {
    this.expected = true;
    this.perform(this.session.finish());
  }

  async terminate(graceMs = 1_500): Promise<TerminateResult> {
    this.expected = true;
    this.perform(this.session.stop());
    this.stopEditors();
    this.closeInput();
    const results = await Promise.all([...this.editors.ending, ...(this.process ? [this.process.terminate({ graceMs })] : [])]);
    await this.session.core.close();
    return { killed: [...new Set(results.flatMap(result => result.killed))], forced: results.some(result => result.forced), ...(results.some(result => result.alive) ? { alive: true } : {}) };
  }
}

/** Codex's workers as a WorkerHost (workers.ts): `perform` carries the session's outputs to the app-server. */
export function codexWorkerHost(session: CodexSession, perform: (out: CodexOutput[]) => void, alive: () => boolean = () => true): WorkerHost {
  return {
    workerHostKind: "codex-thread",
    steersRunning: true,
    listWorkers: () => session.workerInfos,
    sendToWorker(id, text) {
      if (!alive()) return { ok: false, reason: "Its Codex head is not running; the worker went with its process." };
      const { result, out } = session.sendToWorker(id, text);
      perform(out);
      return result;
    },
    async stopWorker(id, waitNote) {
      if (waitNote !== undefined || !session.runningWorkers.includes(id)) {
        const { ended, out } = await session.endWorkerWait(id, waitNote);
        perform(out);
        return ended;
      }
      perform(session.cancelWorkers(new Set([id])));
      return true;
    },
    cancelManaged: id => session.core.cancelManaged(id),
    setWorkerOwner(id, owner) {
      const set = session.setWorkerOwner(id, owner);
      if (!set.ok) return set;
      perform(set.out);
      return { ok: true };
    },
    answer(requestId, allow, input, message) {
      const { answered, out } = session.answerWorker(requestId, allow, allow ? undefined : message, input);
      perform(out);
      return answered;
    },
    async close() { perform(session.closeWorkers()); await session.core.close(); },
  };
}
