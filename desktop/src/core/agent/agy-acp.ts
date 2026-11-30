import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { NOTE_AGY_INSERT, NOTE_AGY_RESTART, NOTE_AGY_WORKER_INSERT, agyWorkersBusy } from "../prompt-arch/notes";
import { AgyTurnClock, agyPromptRequest } from "../token-speed";
import { registerAntigravityQuotaReader } from "../antigravity-quota";
import { agySignInEnv, readAgyQuota } from "../agy-quota-api";
import { AgyTurnUsage, callTokens, type AgyCall } from "../agy-usage-db";
import { recordAgyWindow } from "../agy-window";
import { registerAgyPermissions, updateAgyPermissions, forgetAgyPermissions } from "./agy-permissions";
// ACP is a separate transport. The legacy headless path in agy.ts stays blocked.
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, isAbsolute } from "node:path";
import type { AgyConfig } from "./agy";
import type { HeadHandlers } from "./head";
import type { StreamItem } from "./stream";
import { classifyRun, type RunEnd, type WorkerCoreFactory } from "../worker-core";
import { imageMediaType } from "../attachments";
import { agyWorkerRuntimeEnabled } from "./agy-capabilities";
import { agyHotSettingsEnabled, settingsChange, type HotSettings } from "./hot-settings";
import { createAgyWorkerHead } from "./agy-worker-router";
import { AgyWorkers, agyWorkerHost } from "./agy-workers";
import type { WorkerInfo, WorkerOwner, WorkerOwnerResult, WorkerSendResult } from "./workers";
import type { CodexItem } from "./codex";
import { AGY_AUTO_ALLOWED_TOOLS, AGY_LOCAL_TOOLS, AgyMcpBridge, verifyAgyFileHelper } from "./agy-mcp";
import { agy15PermissionAction, agySpawnArgs, agyWorkerEnabledTools, buildAgy15PolicyHooks, extractBotlingToolName, isAgy15Command, isSupportedAcpServer, resolveAgyFileHelper, verifyAgy15Signature } from "./agy-worker-policy";
import { isBotTool } from "../bot-tools";
import { agySkillSources } from "../plugins/engine-skills";
import { waitForExit } from "../process/supervision";
import { processTreeAdapter, type ManagedProcess, type ProcessTreeAdapter, type TerminateResult } from "../process/tree";
import { HEAD_CAPABILITIES, type HeadAdapter } from "./head-adapter";

function copySkillTree(src: string, dest: string, visited: Set<string>) {
  let real: string;
  try { real = realpathSync.native(src); } catch { return; }
  if (visited.has(real)) return;
  visited.add(real);
  try {
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const from = join(src, entry.name);
      const to = join(dest, entry.name);
      let st;
      try { st = statSync(from); } catch { continue; }
      if (st.isDirectory()) copySkillTree(from, to, visited);
      else if (st.isFile()) writeFileSync(to, readFileSync(from), { mode: (st.mode & 0o100) ? 0o700 : 0o600 });
    }
  } finally {
    visited.delete(real);
  }
}

/**
 * The plugins' skills for an app-owned profile (engine-skills.ts): `<home>/config/skills/<skill>`, where ACP 1.4.3's
 * `resolve_skills_paths` scans one level deep and `make_safe_view_file` checks realpath containment inside `GEMINI_HOME`
 * (so each skill folder is materialized as real files rather than an escaping symlink, and any legacy `skills.json` is
 * removed). Rebuilt at every head and worker start; no skills: the folder is removed so nothing stale stays behind.
 */
export function writeAgySkills(home: string, roots: readonly string[]) {
  const configDir = join(home, "config");
  const skillsDir = join(configDir, "skills");
  rmSync(join(configDir, "skills.json"), { force: true });
  if (!roots.length) { rmSync(skillsDir, { recursive: true, force: true }); return; }
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const staging = join(configDir, `.skills-staging-${randomUUID()}`);
  try {
    let copying = false;
    for (const { name, folder } of agySkillSources(roots, (root) => root)) {
      if (!copying) mkdirSync(staging, { mode: 0o700 });
      copying = true;
      copySkillTree(folder, join(staging, name), new Set<string>());
    }
    rmSync(skillsDir, { recursive: true, force: true });
    if (copying) renameSync(staging, skillsDir);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
export { isAgy15Command, isSupportedAcpServer, agySpawnArgs, resolveAgyFileHelper };
export const ACP_VERSION = "1.4.3";
export const ACP_SERVER_SHA = "1251927db3e21f3d693fd042d6890d82f65eb00587e97f1f3d8f0d798e7f0954";
export const ACP_HARNESS_SHA = "9e8fdc6e20a3262ca0a771850ca4a8414ca839a642cc964ec5c547cc2c33c200";
// Explicit inventory prevents new builtins, native delegation and browser agents from appearing. This is the head's; a worker
// in Full permission gets the larger list of agy-worker-policy.ts (`sessionTools`).
export const ACP_TOOLS = ["finish"];
type Obj = Record<string, any>;
const obj = (v: unknown): Obj => v && typeof v === "object" && !Array.isArray(v) ? v as Obj : {};
const str = (v: unknown): string => typeof v === "string" ? v : "";
const json = (v: unknown): string => typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v);
type Pending = { method: string; reply: Deferred.Deferred<Obj, Error> };
/**
 * What `session/load` says when the conversation is not in this profile's GEMINI_HOME (ACP error -32002), as the head's
 * failure text. Unlike any other failed resume (auth, a timeout) the conversation can never come back by itself, so the
 * bot may start a new one (`isAgyConversationGone`); every other failure keeps the identity and retries it.
 */
export const AGY_CONVERSATION_GONE = "Antigravity conversation not found in this profile (ACP -32002).";
export const isAgyConversationGone = (failure: string) => failure.includes(AGY_CONVERSATION_GONE);

/** Tested independently from process launch: no prompt is sent before the entire handshake. */
export class AgyAcpProtocol {
  private releaseQuota?: () => void;
  /** What agy's conversation file says each turn used (its calls, retries and models), when there is one. */
  private dbUsage?: AgyTurnUsage;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly connection = Scope.makeUnsafe();
  private approvals = new Map<string, { id: string | number; allow: string; deny: string; title: string; input: Obj }>();
  private tools = new Set<string>();
  private completedTools = new Set<string>();
  private bridgeTools = new Set<string>();
  private closed = false;
  private ready = false;
  private busy = false;
  private cancelEpoch = 0;
  private turnCancelled = false;
  private turnFailure: "permission_denied" | "cancelled" | "tool_failed" | undefined;
  /** This turn's tools that failed (ACP's own and the bridge's mirrored ones), for classifyRun. */
  private failedTools = new Set<string>();
  /** This turn's model time: the turn minus the time a tool (with its approval) was open. */
  private turnClock?: AgyTurnClock;
  /** This turn, timed live from agy's conversation file: its calls read so far and what is not yet in a sample. */
  private turnLive?: { id: string; startMs: number; calls: AgyCall[]; tokens: number; segments: number[]; sent: number };
  private confirmed = false;
  private submitting = false;
  private acpVersion: "1.4" | "1.5" = "1.4";
  private configOptions: Obj[] = [];
  private readonly mode: "default" | "yolo";
  /** ACP 1.5.x removed mode=yolo; keep ACP on "default" and enforce Full permission client-side. */
  private get wireMode(): "default" | "yolo" { return this.acpVersion === "1.5" ? "default" : this.mode; }
  get initialized() { return this.ready; }
  /** An approval card of this turn is open (its tool call is still at work). */
  get approving() { return this.approvals.size > 0; }
  // Tool errors affect the result, not authorization to inspect or recover in this turn.
  get fullPermissionActive() { return this.mode === "yolo" && this.confirmed && this.ready && this.submitting && !this.closed && !this.turnCancelled && (!this.turnFailure || this.turnFailure === "tool_failed") && this.approvals.size === 0; }
  private text = "";
  private sessionId = "";
  /** The models the conversation advertised when it started (`session.models.availableModels`). */
  private models: string[] = [];
  /** The model its conversation started on (`config.model`, else ACP's `currentModelId`). */
  private startedModel: string | null = null;
  /** A model/effort change being applied between turns: a prompt waits for it. */
  private settingsPending?: Promise<boolean>;
  private initialization: Promise<void> | null = null;
  constructor(private config: AgyConfig, private write: (message: Obj) => void, private emit: (item: StreamItem) => void, private fatal: (error: Error) => void, private transport: { localToolEvents?: boolean; mcpServers?: Promise<Obj[]>; onAllow?: (title: string, args: Obj) => void; onPolicy?: (state: "negotiating" | "ready" | "active" | "stopped" | "error", message: string) => void; revoke?: () => void } = {}) {
    this.mode = config.bypassPermissions === true ? "yolo" : "default";
    Effect.runSync(Scope.addFinalizer(this.connection, Effect.sync(() => {
      for (const { reply } of this.pending.values()) Deferred.doneUnsafe(reply, Effect.fail(new Error("ACP connection closed.")));
      this.pending.clear();
    })));
  }
  private call(method: string, params: Obj, timeout = 30_000): Promise<Obj> {
    if (this.closed) return Promise.reject(new Error("ACP connection closed."));
    const id = ++this.seq;
    const reply = Deferred.makeUnsafe<Obj, Error>();
    // Enter synchronously at the stdio boundary: a peer may reply from within write().
    return Effect.runPromise(Effect.acquireUseRelease(
      Effect.sync(() => this.pending.set(id, { method, reply })),
      () => Effect.try({
        try: () => this.write({ jsonrpc: "2.0", id, method, params }),
        catch: () => new Error("ACP request could not be written."),
      }).pipe(Effect.andThen(Deferred.await(reply)), Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => Effect.fail(new Error(`ACP ${method} timed out.`)),
      })),
      () => Effect.sync(() => { this.pending.delete(id); }),
    ));
  }
  start(): Promise<void> {
    return this.initialization ??= this.initialize().catch(error => { this.fail(error); throw error; });
  }
  /**
   * This session's builtin inventory (`enabledTools`). The head's stays `ACP_TOOLS`. A worker in Full permission gets the larger
   * list (agy-worker-policy.ts).
   */
  private sessionTools(): string[] {
    if (this.config.worker !== true) return ACP_TOOLS;
    return agyWorkerEnabledTools({ full: this.mode === "yolo" });
  }
  private recordConfigOptions(options: unknown) { if (Array.isArray(options)) this.configOptions = options.map(obj); }
  private effortConfigOption(): Obj | undefined { return this.configOptions.find((o) => o.id === "thought_level" || o.id === "thinking_level"); }
  private allowedEfforts(): readonly string[] { return this.acpVersion === "1.5" ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high"]; }
  private async applyEffort(effort: string, strict: boolean): Promise<boolean> {
    if (!this.allowedEfforts().includes(effort)) { if (strict) throw new Error(`ACP supports ${this.acpVersion === "1.5" ? "low, medium, high or xhigh" : "low, medium or high"} reasoning effort.`); return false; }
    const is15 = this.acpVersion === "1.5";
    const opt = is15 ? this.effortConfigOption() : undefined;
    // Models like Orchestrator omit thought_level from configOptions: skip cleanly without sending -32602.
    if (is15 && ((this.configOptions.length > 0 && !opt) || (opt && Array.isArray(opt.options) && opt.options.length > 0 && !opt.options.some((o: Obj) => o?.value === effort)))) return true;
    const configId = is15 ? (str(opt?.id) || "thought_level") : "thinking_level";
    let result: Obj;
    try { result = await this.call("session/set_config_option", { sessionId: this.sessionId, configId, value: effort }); }
    catch (error) { if (is15 && (error as Error).message.includes("(-32602)")) return true; if (strict) throw error; return false; }
    this.recordConfigOptions(result.configOptions);
    const confirmed = is15 ? this.effortConfigOption() : result.configOptions?.find((o: Obj) => o.id === "thinking_level");
    if (is15 && !confirmed) return true;
    if (confirmed?.currentValue !== effort) { if (strict) throw new Error("ACP did not confirm reasoning effort."); return false; }
    return true;
  }
  private async initialize() {
    const init = await this.call("initialize", { protocolVersion: 1, clientInfo: { name: "Botling", version: "2" }, clientCapabilities: {} }, 60_000);
    const version = init.protocolVersion === 1 ? isSupportedAcpServer(init.agentInfo) : null;
    if (!version) throw new Error("Unverified ACP server version; no task submitted.");
    this.acpVersion = version;
    if (this.config.resume && init.agentCapabilities?.loadSession !== true) throw new Error("ACP cannot restore this conversation.");
    const meta: Obj = { antigravity: { enabledTools: this.sessionTools() } };
    if (version === "1.5") meta.disableBuiltInTools = this.config.worker !== true || this.mode !== "yolo";
    if (this.config.systemPrompt) meta.antigravity.systemPrompt = { append: this.config.systemPrompt };
    const params: Obj = { cwd: this.config.cwd, mcpServers: await (this.transport.mcpServers ?? Promise.resolve([])), _meta: meta };
    if (this.config.resume) params.sessionId = this.config.sessionId;
    const session = await this.call(this.config.resume ? "session/load" : "session/new", params, 60_000);
    this.sessionId = this.config.resume ? this.config.sessionId : str(session.sessionId);
    if (!this.sessionId || (session.sessionId && session.sessionId !== this.sessionId)) throw new Error("ACP returned an invalid conversation identity.");
    this.recordConfigOptions(session.configOptions);
    await this.verifyMode();
    const advertised = session.models?.availableModels;
    this.models = Array.isArray(advertised) ? advertised.map((o: Obj) => str(o?.modelId)).filter(Boolean) : [];
    if (this.config.model) {
      const options = session.models?.availableModels;
      if (!Array.isArray(options) || !options.some((o: Obj) => o.modelId === this.config.model)) throw new Error(`ACP model unavailable: ${this.config.model}. Choose a model advertised by this account.`);
      await this.call("session/set_model", { sessionId: this.sessionId, modelId: this.config.model });
    }
    // The model it runs on: the one set, else Antigravity's default it started on (a worker's row shows it).
    this.startedModel = this.config.model || str(session.models?.currentModelId) || null;
    if (this.config.effort) await this.applyEffort(this.config.effort, true);
    await this.verifyMode();
    if (this.closed) throw new Error("ACP cancelled during startup.");
    this.ready = true;
    const home = this.config.acpHome;
    if (home) this.dbUsage = new AgyTurnUsage(home, () => this.sessionId);
    if (home && !this.config.worker) this.releaseQuota = registerAntigravityQuotaReader(dirname(dirname(home)), () => readAgyQuota(home));
    this.emit({ kind: "init", sessionId: this.sessionId, ...(this.startedModel ? { model: this.startedModel } : {}) });
  }
  private async verifyMode() {
    this.confirmed = false;
    this.transport.revoke?.();
    this.transport.onPolicy?.("negotiating", `Confirming ${this.mode === "yolo" ? "Full permission" : "approval"} mode with Antigravity.`);
    try {
      const expected = this.wireMode;
      const result = await this.call("session/set_config_option", { sessionId: this.sessionId, configId: "mode", value: expected });
      this.recordConfigOptions(result.configOptions);
      const modes = result.configOptions?.filter((o: Obj) => o.id === "mode");
      if (this.closed || modes?.length !== 1 || modes[0].currentValue !== expected) throw new Error("Mode not confirmed");
      this.confirmed = true;
      this.transport.onPolicy?.("ready", `${this.mode === "yolo" ? "Full permission" : "Approval mode"} confirmed. Tools are available only during this session's active turn.`);
    } catch {
      throw new Error(`Antigravity did not confirm ${this.mode === "yolo" ? "Full permission (yolo)" : "default approval mode"}. No task submitted; runtime or administrator policy may refuse this mode.`);
    }
  }
  /**
   * Its model and effort from its next turn on, in this same conversation (`session/set_model`, the
   * `thinking_level` option, as at startup). Only between turns of an initialized conversation; false (and
   * the bot restarts it instead): busy, a value it cannot set (an unadvertised model, going back to the
   * default), a refused request, or an effort it did not confirm.
   */
  canApplySettings(target: HotSettings): boolean {
    const change = settingsChange(target, this.config);
    if (!this.ready || this.closed || this.busy || this.settingsPending) return false;
    return !("model" in change && (!change.model || !this.models.includes(change.model))) && !("effort" in change && (!change.effort || !this.allowedEfforts().includes(change.effort)));
  }
  applySettings(target: HotSettings): Promise<boolean> {
    if (!this.canApplySettings(target)) return Promise.resolve(false);
    const change = settingsChange(target, this.config);
    const apply = async () => {
      if (change.model) {
        await this.call("session/set_model", { sessionId: this.sessionId, modelId: change.model });
        this.config.model = change.model;
      }
      if (change.effort) {
        if (!await this.applyEffort(change.effort, false)) return false;
        this.config.effort = change.effort;
      }
      return !this.closed;
    };
    const pending = this.settingsPending = apply().catch(() => false).finally(() => { if (this.settingsPending === pending) this.settingsPending = undefined; });
    return pending;
  }
  async send(text: string, uuid: string, images: string[] = []) {
    if (this.settingsPending) await this.settingsPending;
    if (this.busy) throw new Error("ACP does not support in-turn steering; wait for this turn to finish.");
    if (/^\s*\/(logout|usage)\b/i.test(text)) throw new Error("ACP account slash commands are not available through Botling.");
    this.busy = true;
    this.turnFailure = undefined;
    this.turnCancelled = false;
    const epoch = this.cancelEpoch;
    try {
      await this.start();
      await this.verifyMode();
      if (!this.ready || this.closed || epoch !== this.cancelEpoch) throw new Error("ACP cancelled before task submission.");
      this.text = ""; this.tools.clear(); this.completedTools.clear(); this.bridgeTools.clear(); this.failedTools.clear();
      const prompt: Obj[] = [{ type: "text", text }];
      for (const path of images) {
        const mimeType = imageMediaType(path);
        if (!mimeType) throw new Error("Unsupported ACP image type.");
        const data = readFileSync(path);
        if (data.length > 4_500_000) throw new Error("ACP image exceeds 4.5 MB.");
        prompt.push({ type: "image", mimeType, data: data.toString("base64") });
      }
      this.emit({ kind: "command", id: uuid, state: "started" });
      this.submitting = true;
      this.transport.onPolicy?.("active", `${this.mode === "yolo" ? "Full permission" : "Approval mode"} active for this turn.`);
      this.dbUsage?.mark();
      const promptStart = Date.now();
      const clock = this.turnClock = new AgyTurnClock(promptStart);
      const live = this.turnLive = { id: uuid, startMs: promptStart, calls: [] as AgyCall[], tokens: 0, segments: [] as number[], sent: 0 };
      const result = await this.call("session/prompt", { sessionId: this.sessionId, prompt }, 30 * 60_000);
      if (this.closed) throw new Error("ACP connection closed.");
      const promptEnd = Date.now();
      this.turnClock = undefined; this.turnLive = undefined;
      this.cancelApprovals();
      const usage = obj(result.usage);
      const count = (key: string) => Number.isSafeInteger(usage[key]) && usage[key] >= 0 ? usage[key] as number : 0;
      // agy's own record of the turn's calls (retries included) when it has one; else the prompt's one usage block.
      const last = this.dbUsage?.take() ?? [];
      live.calls.push(...last);
      const recorded = callTokens(live.calls);
      if (recorded) this.emit({ kind: "usage", totalCost: 0, tokens: recorded });
      else if (result.usage) this.emit({kind:"usage",totalCost:0,tokens:{input:Math.max(0,count("inputTokens")-count("cachedReadTokens")),output:count("outputTokens")+count("thoughtTokens"),cacheRead:count("cachedReadTokens"),cacheWrite:count("cachedWriteTokens")}});
      const stop = epoch !== this.cancelEpoch ? "cancelled" : str(result.stopReason);
      // tool_failed means "ended its turn normally after a failed tool"; it never hides another stop.
      const reason = this.turnFailure && (this.turnFailure !== "tool_failed" || stop === "end_turn") ? this.turnFailure : stop;
      const how = this.ended(stop), error = `Antigravity stopped: ${reason || "unknown reason"}`, failedTools = this.failedTools.size;
      // The one rule for every engine (classifyRun): a turn that ended normally with a reply succeeds, whatever failed on the way.
      const ok = classifyRun({ end: { how, finalText: null, error, detail: reason }, reply: this.text, stoppedByApp: false, interruptedBy: null, requireReply: false, failedTools, engine: "agy" }).status === "done";
      // ACP gives one usage block per prompt and no per-request timing: the turn's tokens over its model time (tool runs
      // and approval waits taken out), an estimate. A turn that ended with its usage is timed whatever its verdict, as a
      // Claude or Codex request is; only a cancelled one is not.
      // Timed live from the conversation file (liveSpeed): the rest of the turn, its calls not yet in a sample.
      const request = recorded
        ? agyPromptRequest(live.sent ? `${uuid}:${live.sent}` : uuid, { outputTokens: live.tokens + last.reduce((sum, call) => sum + call.output, 0) }, promptStart, promptEnd, how !== "cancelled", [...live.segments, ...clock.rest(promptEnd)])
        : agyPromptRequest(uuid, result.usage, promptStart, promptEnd, how !== "cancelled", clock.finish(promptEnd));
      if (request && (!live.sent || request.sample.outputTokens > 0)) this.emit({ kind: "request", request });
      this.emit({ kind: "result", ok, how, failedTools, text: this.text, error: ok ? "" : error, subtype: reason });
      return ok;
    } catch (error) {
      this.fail(error as Error);
    } finally { this.turnClock = undefined; this.turnLive = undefined; this.submitting = false; this.transport.revoke?.(); this.busy = false; if (!this.closed) this.transport.onPolicy?.("ready", this.confirmed ? `${this.mode === "yolo" ? "Full permission" : "Approval mode"} confirmed; no active turn.` : "Tools revoked. The next turn must confirm its permission mode again."); }
  }
  receive(value: unknown) {
    if (this.closed) return;
    try {
      const message = obj(value);
      if (message.jsonrpc !== "2.0") throw new Error("Invalid ACP frame.");
      if (!message.method && message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) {
          // IDs are never reused. A duplicate or late response for an issued ID
          // cannot advance the current request. A never-issued ID remains a protocol fault.
          if (Number.isSafeInteger(message.id) && message.id > 0 && message.id <= this.seq) return;
          throw new Error("Unexpected ACP response.");
        }
        if (Object.hasOwn(message, "result") === Object.hasOwn(message, "error")) throw new Error("Invalid ACP response.");
        this.pending.delete(message.id);
        // Avoid relaying authentication URLs/codes or secrets in server error details.
        if (Object.hasOwn(message, "error")) {
          const code = Number(obj(message.error).code);
          const error = pending.method === "session/load" && code === -32002 ? AGY_CONVERSATION_GONE
            : `ACP request failed (${code || "protocol error"}). Conversation retained; check ACP authentication and availability.`;
          Deferred.doneUnsafe(pending.reply, Effect.fail(new Error(error)));
        } else Deferred.doneUnsafe(pending.reply, Effect.succeed(obj(message.result)));
        return;
      }
      if (message.method === "session/request_permission") { this.permission(message); return; }
      if (message.id !== undefined) { this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Client capability unavailable." } }); return; }
      if (message.method !== "session/update") return;
      const p = obj(message.params), u = obj(p.update);
      // The model's full window (`size`), kept for workspace.agyUsage; not `used`. Wanted at any time, also between turns.
      if (u.sessionUpdate === "usage_update") { if (this.sessionId && p.sessionId === this.sessionId) recordAgyWindow(this.sessionId, u.size); return; }
      // Track config_option_update even during startup (e.g. session/set_model to Orchestrator removes thought_level).
      if (u.sessionUpdate === "config_option_update" && this.sessionId && p.sessionId === this.sessionId) this.recordConfigOptions(u.configOptions);
      // load replays old text before returning; do not render it as this turn's output.
      if (!this.ready) return;
      if (p.sessionId !== this.sessionId) throw new Error("ACP update for another session.");
      if (u.sessionUpdate === "current_mode_update" && u.currentModeId !== this.wireMode) throw new Error("ACP changed approval mode unexpectedly.");
      if (u.sessionUpdate === "config_option_update" && u.configOptions?.some((o: Obj) => o.id === "mode" && o.currentValue !== this.wireMode)) throw new Error("ACP changed approval policy unexpectedly.");
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
        const text = str(u.content.text); this.text += text; this.emit({ kind: "delta", text });
      }
      if (["tool_call", "tool_call_update"].includes(u.sessionUpdate)) {
        const id = str(u.toolCallId); if (!id) throw new Error("ACP tool has no identity.");
        if (this.turnClock) {
          const at = Date.now();
          if (this.turnClock.toolOpened(id, at)) this.liveSpeed(at);
          if (["completed", "failed"].includes(u.status)) this.turnClock.toolClosed(id, at);
        }
        if (this.transport.localToolEvents && AGY_LOCAL_TOOLS.some(tool => extractBotlingToolName(str(u.name), str(u.title)) === tool.name)) this.bridgeTools.add(id);
        if (this.bridgeTools.has(id)) {
          // Keep ACP's conservative turn/permission failure semantics, but never
          // overwrite bridge-owned execution cards with its mirrored results.
          if (u.status === "failed" && this.busy) { this.turnFailure ??= "tool_failed"; this.failedTools.add(id); }
          return;
        }
        if (!this.tools.has(id)) {
          this.tools.add(id); this.emit({ kind: "textBlock" });
          this.emit({ kind: "toolUse", id, tool: str(u.kind) || "ACP tool", title: str(u.title) || "Antigravity tool", detail: json(u.rawInput), input: obj(u.rawInput), parent: null });
        }
        if (["completed", "failed"].includes(u.status) && !this.completedTools.has(id)) {
          if (u.status === "failed" && this.busy) { this.turnFailure ??= "tool_failed"; this.failedTools.add(id); }
          this.completedTools.add(id);
          this.emit({ kind: "toolResult", id, output: json(u.rawOutput ?? u.content), failed: u.status === "failed", parent: null, launch: null });
        }
      }
    } catch (error) { this.fail(error as Error); }
  }
  /**
   * How the engine ended this turn (worker-core RunEnd): its stop reason, whatever tool failed on the way. An approval
   * still open at the end makes it a cancelled turn. A denied approval ends the main chat's turn as an error; a
   * worker's denial is only a note in its report (shared-core decision D2), so its turn ended normally.
   */
  private ended(stop: string): RunEnd["how"] {
    if (stop === "cancelled" || this.turnFailure === "cancelled") return "cancelled";
    if (stop !== "end_turn") return "error";
    return this.turnFailure === "permission_denied" && !this.config.worker ? "error" : "normal";
  }
  /**
   * A model segment just ended at a tool round: timed now with the calls agy wrote since the last one, so a turn's
   * speed (a worker's whole run) shows while it goes. A segment whose calls are not written yet waits for them; one
   * left at the end of the turn goes into its last sample.
   */
  private liveSpeed(atMs: number) {
    const live = this.turnLive, clock = this.turnClock;
    if (!live || !clock || !this.dbUsage) return;
    const calls = this.dbUsage.take();
    live.calls.push(...calls);
    live.tokens += calls.reduce((sum, call) => sum + call.output, 0);
    live.segments.push(...clock.drain());
    if (!live.tokens || !live.segments.length) return;
    const request = agyPromptRequest(live.sent ? `${live.id}:${live.sent}` : live.id, { outputTokens: live.tokens }, live.startMs, atMs, true, live.segments);
    live.sent += 1; live.tokens = 0; live.segments = [];
    if (request) this.emit({ kind: "request", request });
  }
  private permission(message: Obj) {
    const p = obj(message.params), options = Array.isArray(p.options) ? p.options : [];
    const allow = options.find((o: Obj) => o.kind === "allow_once" && o.optionId === "allow");
    const deny = options.find((o: Obj) => o.kind === "reject_once" && o.optionId === "deny");
    // Workspace-trust and ask_question are not tool approvals. Never convert their choices to allow.
    if (!this.ready || !this.busy || this.turnCancelled || p.sessionId !== this.sessionId || !allow || !deny) {
      if (this.busy && p.sessionId === this.sessionId && (!this.turnFailure || this.turnFailure === "tool_failed")) this.turnFailure = "permission_denied";
      this.write({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } }); return;
    }
    const tool = obj(p.toolCall), toolName = str(tool.name), toolTitle = str(tool.title), bName = extractBotlingToolName(toolName, toolTitle);
    if (this.config.pipelineReadOnly) {
      const allowed = bName === "app_read" || (!bName && toolName === "finish");
      this.write({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: allowed ? allow.optionId : deny.optionId } } });
      return;
    }
    // ACP 1.5.x runs on wireMode "default" (mode=yolo removed): enforce Botling's policy and Full permission client-side.
    if (this.acpVersion === "1.5") {
      const action = agy15PermissionAction({ toolName, botlingName: bName, autoApp: !!bName && (AGY_AUTO_ALLOWED_TOOLS.has(bName) || isBotTool(bName) || bName === "app_routines" || bName === "app_notify_owner"), isLocalBridge: !!bName && AGY_LOCAL_TOOLS.some((t) => t.name === bName), worker: this.config.worker === true, full: this.mode === "yolo", fullPermissionActive: this.fullPermissionActive });
      if (action !== "ask") { this.write({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: action === "allow" ? allow.optionId : deny.optionId } } }); return; }
    }
    const requestId = `acp:${String(message.id)}`;
    if (this.approvals.has(requestId)) throw new Error("Duplicate ACP approval.");
    // The approval waits inside its tool's span; a tool announced only by its approval opens here.
    if (str(tool.toolCallId)) { const at = Date.now(); if (this.turnClock?.toolOpened(str(tool.toolCallId), at)) this.liveSpeed(at); }
    this.approvals.set(requestId, { id: message.id, allow: allow.optionId, deny: deny.optionId, title: bName ? `botling_${bName}` : toolTitle, input: obj(tool.rawInput) });
    this.emit({ kind: "permission", requestId, tool: str(tool.kind) || "Antigravity tool", summary: (bName ? `botling_${bName}` : toolTitle) + "\n" + json(tool.rawInput), input: obj(tool.rawInput) });
  }
  answer(requestId: string, allow: boolean) {
    const pending = this.approvals.get(requestId); if (!pending || this.closed) return;
    this.approvals.delete(requestId);
    if (!allow) { this.turnFailure = "permission_denied"; this.transport.revoke?.(); }
    if (allow) this.transport.onAllow?.(pending.title, pending.input);
    try {
      this.write({ jsonrpc: "2.0", id: pending.id, result: { outcome: { outcome: "selected", optionId: allow ? pending.allow : pending.deny } } });
    } catch { this.fail(new Error("ACP permission decision could not be written.")); }
  }
  private cancelApprovals() {
    if (this.approvals.size && this.busy && (!this.turnFailure || this.turnFailure === "tool_failed")) this.turnFailure = "cancelled";
    const approvals = [...this.approvals];
    this.approvals.clear();
    for (const [requestId, pending] of approvals) {
      this.writeCancellation({ jsonrpc: "2.0", id: pending.id, result: { outcome: { outcome: "cancelled" } } });
      this.emit({ kind: "permissionCancelled", requestId });
    }
  }
  private writeCancellation(message: Obj) {
    try { this.write(message); } catch { this.fail(new Error("ACP cancellation could not be written.")); }
  }
  private cancelTurn() {
    this.submitting = false; this.confirmed = false; this.transport.revoke?.();
    this.cancelEpoch++;
    if (this.busy) { this.turnCancelled = true; if (!this.turnFailure || this.turnFailure === "tool_failed") this.turnFailure = "cancelled"; }
    if (this.sessionId) this.writeCancellation({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } });
    this.cancelApprovals();
  }
  interrupt() { if (!this.closed) this.cancelTurn(); }
  close() {
    if (this.closed) return;
    this.closed = true; this.ready = false;
    Effect.runSync(Scope.close(this.connection, Exit.void));
    this.cancelTurn();
    this.releaseQuota?.(); this.releaseQuota = undefined;
    this.transport.onPolicy?.("stopped", "Session process stopped; no active tool permission.");
  }
  private fail(error: Error) { if (this.closed) return; this.close(); this.transport.onPolicy?.("error", error.message); this.fatal(error); }
}

/** What `verifyAcpRuntime` touches, so a test can count the heavy steps. `memo`: the identity each file had when it last passed. */
export interface AcpVerifyDeps {
  platform: string; arch: string;
  /** device, inode, size, mtime and ctime of the file (followed through a link, as the read is). Throws when it cannot be read. */
  identity(path: string): string;
  /** SHA-256 of the whole file (282 MB and 123 MB: the sync read and hash take about 0.4 s each on a warm cache). */
  hash(path: string): string;
  /** Throws unless `codesign --verify --strict` accepts the file (about 0.1 to 0.25 s each, the loop stuck meanwhile). */
  codesign(path: string): void;
  /** Throws unless an ACP 1.5.x `agy` binary is signed by Google LLC (`TeamIdentifier=EQHXZ8M8AV`). */
  verify15Signature?(path: string): void;
  memo: Map<string, string>;
}
/** Exact (bigint) so a 64-bit inode or a timestamp to the nanosecond is not rounded to a double; the file is followed through a link, as the read and the spawn are. */
export function fileIdentity(path: string): string {
  const info = statSync(path, { bigint: true });
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}
const realAcpDeps: AcpVerifyDeps = {
  platform: process.platform, arch: process.arch, memo: new Map(),
  identity: fileIdentity,
  hash: (path) => createHash("sha256").update(readFileSync(path)).digest("hex"),
  codesign: (path) => { execFileSync("/usr/bin/codesign", ["--verify", "--strict", path], { stdio: "ignore", timeout: 10_000 }); },
  verify15Signature: verifyAgy15Signature,
};

/**
 * Pin both executable artifacts, not a mutable settings assertion or a CLI flag.
 *
 * Every route check, delivery and head start of a message to an Antigravity head calls this, and it is all synchronous: hashing 405 MB and
 * two `codesign` runs stuck core's event loop for about 0.75 s a call and three to five calls a message, longer than the 3 s the
 * orchestration rules ask has (switching a bot to Antigravity said "the rules plugin did not answer in time"). A file that passed is
 * checked again in full only when its identity (device, inode, size, mtime, ctime) is not the one that passed: a write, a replacement or a
 * touch changes ctime, which a process cannot set back, so the pin still holds at each use. A refusal is never remembered. The identity is taken
 * before the bytes are read, so a file replaced while it is hashed is not the one remembered. What passed is keyed by path and by the digest it
 * had to match (a file that passed as the harness does not pass as the server).
 */
export function verifyAcpRuntime(command: string, deps: AcpVerifyDeps = realAcpDeps) {
  if (deps.platform !== "darwin" || deps.arch !== "arm64" || !isAbsolute(command)) throw new Error("Verified ACP runtime required (macOS arm64). Legacy agy CLI remains disabled.");
  if (isAgy15Command(command)) {
    const seen = `${deps.identity(command)}|agy-1.5`;
    if (deps.memo.get(command) === seen) return;
    deps.memo.delete(command);
    deps.codesign(command);
    (deps.verify15Signature ?? realAcpDeps.verify15Signature!)(command);
    deps.memo.set(command, seen);
    return;
  }
  for (const [path, digest] of [[command, ACP_SERVER_SHA], [join(dirname(command), "localharness_external"), ACP_HARNESS_SHA]] as const) {
    const seen = `${deps.identity(path)}|${digest}`;
    if (deps.memo.get(path) === seen) continue;
    deps.memo.delete(path);
    if (deps.hash(path) !== digest) throw new Error("ACP runtime hash mismatch; no process started.");
    deps.codesign(path);
    deps.memo.set(path, seen);
  }
}

/** Prepended to every turn the main chat head sends to Antigravity, whose built-in persona ignores the system rule. Never shown or archived: it is added inside the head, after the app has stored the turn. */
/**
 * What heads the words that ride on a tool result of the turn under way (`AgyAcpHead.offerInsert`): ACP has no way to put
 * words into a running prompt, but every tool the head calls is Botling's own bridge (ACP_TOOLS). Never shown or archived.
 */
export const AGY_INSERT_NOTE = NOTE_AGY_INSERT;
/**
 * How long offered words wait for a tool result to carry them before the turn is cancelled and sent again with them
 * (`AgyAcpHead.insertStalled`): 20 s with no tool call means the model is writing its answer or thinking, and would read
 * them only after the turn. A tool still at work (or an approval open) carries them when it returns: checked again every
 * `recheckMs`, never cancelled (run_command is capped at 120 s). Mutable for tests only.
 */
export const agyInsertTiming = { waitMs: 20_000, recheckMs: 2_000 };
/** Heads a turn sent again after it was cancelled for words that no tool result carried (`insertStalled`). */
export const AGY_RESTART_NOTE = NOTE_AGY_RESTART;
export const AGY_WORKER_INSERT_NOTE = NOTE_AGY_WORKER_INSERT;
// Leave room for the callers' five-second deadline to observe the terminal notification.
const ACP_EXIT_DEADLINE_MS = 4_000;
export const AGY_GROUP_UNCONFIRMED = "ACP process group unconfirmed. Stop the remaining process before continuing.";
// Per-turn reminder for Antigravity main heads: natural Markdown, no filler, report page only when asked/agreed.
export const AGY_REPLY_REMINDER = "(Reply rule: lead with the answer in natural Markdown (short answers stay concise; longer answers use clear headings, lists or tables); no opening praise or filler; make a report page only when the user asks for it or agrees after you ask in the chat; after dispatching workers say only how many and what for, in one sentence.)";
export class AgyAcpHead implements HeadAdapter {
  readonly engine = "agy" as const;
  readonly capabilities = HEAD_CAPABILITIES.agy;
  private process?: ManagedProcess;
  private bridge?: AgyMcpBridge;
  private workers?: AgyWorkers;
  private queue: { text: string; uuid: string; images: string[]; taskId?: string; taskRun?: number }[] = [];
  private sending = false;
  /** Words offered into the turn under way, for its next tool result; `insertOpen` while a turn can still take them. */
  private inserts: { id: string; text: string }[] = [];
  private insertOpen = false;
  private insertTimer?: ReturnType<typeof setTimeout>;
  /** Words taken for a cancel-and-resend (`insertStalled`), and the cancelled attempt's end, held back from the app. */
  private restarting?: { texts: string[]; result?: CodexItem };
  private reportTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private awaitingSpawn = false;
  private watchExit?: () => void;
  private closingDependents?: Promise<void>;
  private protocol?: AgyAcpProtocol;
  private buffer = "";
  private expected = false;
  private failure = "";
  private exitedResolve!: () => void;
  readonly exited = new Promise<void>(resolve => this.exitedResolve = resolve);
  running = false;
  /**
   * `tree`: where its process is spawned (a recorder's tee around the real one); default processTreeAdapter().
   * `workers`: its bot's member core and worker entry (absent: a core of its own, its items through `onItem`).
   */
  constructor(readonly config: AgyConfig, private handlers: Omit<HeadHandlers, "onItem"> & { onItem(item: CodexItem): void }, private tree?: ProcessTreeAdapter,
    private wiring: { core?: WorkerCoreFactory; sink?(item: CodexItem): void } = {}) {}
  get completionDependencies() { return this.workers?.completionDependencies ?? []; }
  get pid() { return this.process?.pid ?? -1; }
  start() {
    if (this.process) throw new Error("ACP process already started.");
    try { this.startRuntime(); }
    catch(error) { updateAgyPermissions(this,{state:"error",message:(error as Error).message}); throw error; }
  }
  private startRuntime() {
    if (this.config.worker && !agyWorkerRuntimeEnabled()) throw new Error("Antigravity app workers are disabled pending live lifecycle validation.");
    registerAgyPermissions(this, {sessionId:this.config.sessionId, mode:this.config.bypassPermissions === true ? "yolo" : "default", state:"negotiating", message:"Starting Antigravity; mode is not active yet."}, () => {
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
      { localToolEvents: true, mcpServers, onAllow: (title, args) => this.bridge?.grant(title, args), revoke: () => this.bridge?.revoke(), onPolicy: (state,message) => { if (state === "active") this.bridge?.beginTurn(); updateAgyPermissions(this,{state,message}); } });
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
    child.stdout.setEncoding("utf8");
    // Official ACP stderr can contain OAuth entry URLs; never expose it in chat/logs.
    child.stderr.resume();
    child.stdout.on("data", (chunk: string) => {
      if (this.buffer.length + chunk.length > 8 * 1024 * 1024) { this.transportFailed("ACP frame exceeds limit."); return; }
      this.buffer += chunk;
      let at: number;
      while ((at = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, at); this.buffer = this.buffer.slice(at + 1);
        if (!line.trim()) continue;
        try { this.protocol?.receive(JSON.parse(line)); }
        catch { this.transportFailed("Invalid ACP JSON."); return; }
      }
    });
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
  private protocolItem(item: CodexItem) {
    if (item.kind === "result") {
      if (this.restarting) { this.restarting.result = item; return; }
      this.closeInserts();
    }
    if (item.kind === "init") { this.config.sessionId = item.sessionId; updateAgyPermissions(this, {sessionId:item.sessionId}); }
    this.handlers.onItem(item);
  }
  private connectTools(cwd:string, home:string, helperPath = resolveAgyFileHelper(this.config.command)) {
    if (!this.config.worker && agyWorkerRuntimeEnabled()) this.workers = new AgyWorkers(this.config, this.wiring.sink ?? this.handlers.onItem,
      (taskId, text, taskRun) => { this.queue.push({text, uuid:randomUUID(), images:[], taskId, taskRun}); void this.drain(); },
      (config, handlers) => createAgyWorkerHead(config, handlers, (c,h) => new AgyAcpHead(c,h,this.tree)), this.wiring.core);
    this.bridge = new AgyMcpBridge(cwd, home, this.workers ? (name,args) => this.workers!.tool(name,args) : undefined, this.config.processStarted, helperPath, () => this.protocol?.fullPermissionActive === true, item => this.handlers.onItem(item), this.config.addDirs,
      this.config.worker === true ? this.config.workerNotify : undefined,
      this.config.browser ? (name, args) => this.config.browser!(name, args, this.config.worker === true ? "worker" : "coordinator") : undefined, this.config.worker === true ? undefined : this.config.routines, this.config.pipelineReadOnly);
    this.bridge.attach = () => this.takeInserts();
    return this.bridge.start().then(server => [server]);
  }
  send(text: string, uuid: string, images: string[] = []) {
    if (!this.protocol || this.stopped) throw new Error("ACP not running.");
    const sent = this.config.worker ? text : `${AGY_REPLY_REMINDER}\n\n${text}`;
    this.queue.unshift({text: sent, uuid, images}); void this.drain();
  }
  private async drain() {
    if (this.sending || this.stopped || this.awaitingSpawn || !this.protocol) return;
    const request = this.queue[0]; if (!request) return;
    if (request.taskId && this.config.canStartReport && !this.config.canStartReport()) {
      clearTimeout(this.reportTimer);
      this.reportTimer = setTimeout(() => { this.reportTimer = undefined; void this.drain(); }, 100);
      return;
    }
    clearTimeout(this.reportTimer); this.reportTimer = undefined;
    this.queue.shift();
    if (request.taskId && (request.taskRun === undefined || !this.workers?.beginReport(request.taskId, request.taskRun))) {
      void this.drain(); return; // stale, duplicate or uncertain report; never submit a model task.
    }
    this.sending = true;
    if (request.taskId) this.handlers.onItem({kind:"backgroundTurn", taskId:request.taskId});
    // Read as the turn goes out, not when it was queued: a worker may have reported in between.
    const atWork = this.stillAtWorkNote(request.taskId);
    this.inserts = []; this.insertOpen = true;
    try { let sent = atWork ? `${atWork}\n\n${request.text}` : request.text;
      let completed = await this.protocol.send(sent, request.uuid, request.images);
      // Cancelled for words no tool result carried: the same turn again, the words added (a turn that ended on its
      // own meanwhile gets only the words). Its end is the turn's end.
      while (this.restarting && !this.stopped && this.protocol) {
        const { texts, result } = this.restarting; this.restarting = undefined;
        const words = `${this.insertNote()}\n${texts.join("\n\n")}`;
        sent = !result || result.kind !== "result" || result.how === "cancelled" ? `${AGY_RESTART_NOTE}\n\n${sent}\n\n${words}` : words;
        this.insertOpen = true;
        this.handlers.onItem({ kind: "textBlock" });
        completed = await this.protocol.send(sent, randomUUID(), []);
      }
      if (request.taskId && request.taskRun !== undefined) this.workers?.finishReport(request.taskId, request.taskRun, completed === true);
    }
    catch (error) { this.failure = (error as Error).message; await this.terminate(); }
    finally {
      this.closeInserts(); this.bridge?.revoke(); this.sending = false;
      this.handlers.onItem({kind:"managedPending",pending:!!this.workers?.hostedLive.length || this.queue.some(q=>!!q.taskId)});
      void this.drain();
    }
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
   * result, once (`inserted` with `id` says they did). false: no turn can take them now. A turn that ends without
   * another tool call drops them, unsaid: the sender's own queue keeps them for the next turn.
   */
  offerInsert(id: string, text: string): boolean {
    if (!this.insertOpen || this.stopped || !text.trim()) return false;
    this.inserts.push({ id, text });
    if (!this.insertTimer) this.armInsertTimer(agyInsertTiming.waitMs);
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
  allow(_rules: string[]): never { throw new Error("ACP accepts single-action approval only; persistent allow rules are unavailable."); }
  // Stop ends the coordinator's turn only: app-managed workers are their own processes and carry on (workers.ts).
  interrupt(): string { this.closeInserts(); clearTimeout(this.reportTimer); this.reportTimer = undefined; this.queue = this.queue.filter(q => !!q.taskId); this.protocol?.interrupt(); void this.bridge?.cancel(); if (!this.protocol?.initialized) this.requestStop(500); return randomUUID(); }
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
  stopWorker(id: string): Promise<boolean> { return this.workerHost.stopWorker(id); }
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
