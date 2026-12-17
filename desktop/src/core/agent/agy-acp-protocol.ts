import { isTabTool, tabMcpTools } from "../app-tools/tab-tools";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { AgyTurnClock, agyPromptRequest } from "../token-speed";
import { registerAntigravityQuotaReader } from "../antigravity-quota";
import { readAgyQuota } from "../agy-quota-api";
import { AgyTurnUsage, callTokens, type AgyCall } from "../agy-usage-db";
import { recordAgyWindow } from "../agy-window";
import type { AgyConfig } from "./agy";
import type { StreamItem } from "./stream";
import { classifyRun, type RunEnd } from "../worker-core";
import { imageMediaType } from "../attachments";
import { settingsChange, type HotSettings } from "./hot-settings";
import { effortForModel } from "../../contract/efforts";
import { agyChartSelector, AGY_AUTO_ALLOWED_TOOLS, AGY_LOCAL_TOOLS } from "./agy-mcp";
import { agy15PermissionAction, agyWorkerEnabledTools, extractBotlingToolName, isSupportedAcpServer } from "./agy-worker-policy";
import { isBotTool } from "../bot-tools";
import { agyReadAllowed } from "./coordinator-scope";
import { ACP_TOOLS, AGY_CONVERSATION_GONE, json, obj, str, type Obj } from "./agy-acp-wire";
import { JsonRpcPeer, JsonRpcTimeoutError } from "./jsonrpc-peer";

const ACP_CLOSED = "ACP connection closed.";

/** Tested independently from process launch: no prompt is sent before the entire handshake. */
export class AgyAcpProtocol {
  private releaseQuota?: () => void;
  /** What agy's conversation file says each turn used (its calls, retries and models), when there is one. */
  private dbUsage?: AgyTurnUsage;
  private lastRequestId = 0;
  private readonly peer: JsonRpcPeer;
  private feedReply!: (chunk: string) => void;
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
  get fullPermissionActive() {
    return this.mode === "yolo" && this.confirmed && this.ready && this.submitting && !this.closed && !this.turnCancelled
      && (!this.turnFailure || this.turnFailure === "tool_failed") && this.approvals.size === 0;
  }
  private text = "";
  /** The conversation's size now (tokens: ACP usage_update `used`, sent after each model call), given with each turn's result. */
  private contextUsed?: number;
  private sessionId = "";
  /** The models the conversation advertised when it started (`session.models.availableModels`). */
  private models: string[] = [];
  /** The model its conversation started on (`config.model`, else ACP's `currentModelId`). */
  private startedModel: string | null = null;
  /** A model/effort change being applied between turns: a prompt waits for it. */
  private settingsPending?: Promise<boolean>;
  private initialization: Promise<void> | null = null;
  constructor(
    private config: AgyConfig,
    private write: (message: Obj) => void,
    private emit: (item: StreamItem) => void,
    private fatal: (error: Error) => void,
    private transport: {
      localToolEvents?: boolean;
      mcpServers?: Promise<Obj[]>;
      onAllow?: (title: string, args: Obj) => void;
      chartPermission?: (name: string, args: Obj) => boolean | undefined;
      onPolicy?: (state: "negotiating" | "ready" | "active" | "stopped" | "error", message: string) => void;
      revoke?: () => void;
      /**
       * A coordinator's read_file outside its scope was refused (its path, and how much of the turn's text was said before it);
       * agy ends the turn on it with no further reply.
       */
      onReadRefused?: (path: string, said: number) => void;
    } = {},
  ) {
    this.mode = config.bypassPermissions === true ? "yolo" : "default";
    this.peer = new JsonRpcPeer({
      write: line => {
        const frame = obj(JSON.parse(line));
        this.lastRequestId = frame.id;
        try { this.write(frame); }
        catch { throw new Error("ACP request could not be written."); }
      },
      onData: handler => { this.feedReply = handler; },
    }, {
      maxLineBytes: Infinity, // ACP's splitter already bounded the wire line.
      onUnmatched: ({ id }) => {
        if (typeof id === "number" && Number.isSafeInteger(id) && id > 0 && id <= this.lastRequestId) return;
        this.fail(new Error("Unexpected ACP response."));
      },
    });
  }
  private call(method: string, params: Obj, options: { timeoutMs?: number } = { timeoutMs: 30_000 }): Promise<Obj> {
    return new Promise((resolve, reject) => this.peer.requestWith(method, params, options, (error, result) => {
      if (error) return reject(error instanceof JsonRpcTimeoutError ? new Error(`ACP ${method} timed out.`) : error);
      const frame = obj(result);
      const hasError = Object.hasOwn(frame, "error");
      if (Object.hasOwn(frame, "result") === hasError) {
        this.fail(new Error("Invalid ACP response."));
        return reject(new Error(ACP_CLOSED));
      }
      if (!hasError) return resolve(obj(frame.result));
      // Avoid relaying authentication URLs/codes or secrets in server error details.
      const value: unknown = obj(frame.error).code;
      const code = typeof value === "string" ? Number(value) : typeof value === "number" ? value : 0;
      reject(new Error(method === "session/load" && code === -32002 ? AGY_CONVERSATION_GONE
        : `ACP request failed (${code || "protocol error"}). Conversation retained; check ACP authentication and availability.`));
    }));
  }
  start(): Promise<void> {
    return this.initialization ??= this.initialize().catch(error => { this.fail(error); throw error; });
  }
  /**
   * The coordinator can open offloaded preview PNGs in ACP 1.5. Workers keep their separate inventory.
   */
  private sessionTools(): string[] {
    if (this.config.worker !== true) return this.acpVersion === "1.5" ? [...ACP_TOOLS, "read_file"] : ACP_TOOLS;
    return agyWorkerEnabledTools({ full: this.mode === "yolo" });
  }
  private recordConfigOptions(options: unknown) { if (Array.isArray(options)) this.configOptions = options.map(obj); }
  private effortConfigOption(): Obj | undefined { return this.configOptions.find((o) => o.id === "thought_level" || o.id === "thinking_level"); }
  private allowedEfforts(): readonly string[] { return this.acpVersion === "1.5" ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high"]; }
  private async applyEffort(effort: string, strict: boolean): Promise<boolean> {
    if (!this.allowedEfforts().includes(effort)) {
      if (strict) {
        throw new Error(`ACP supports ${this.acpVersion === "1.5" ? "low, medium, high or xhigh" : "low, medium or high"} reasoning effort.`);
      }
      return false;
    }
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
    const init = await this.call("initialize", { protocolVersion: 1, clientInfo: { name: "Botling", version: "2" }, clientCapabilities: {} }, { timeoutMs: 60_000 });
    const version = init.protocolVersion === 1 ? isSupportedAcpServer(init.agentInfo) : null;
    if (!version) throw new Error("Unverified ACP server version; no task submitted.");
    this.acpVersion = version;
    if (this.config.resume && init.agentCapabilities?.loadSession !== true) throw new Error("ACP cannot restore this conversation.");
    const meta: Obj = { antigravity: { enabledTools: this.sessionTools() } };
    if (version === "1.5") meta.disableBuiltInTools = this.config.worker === true && this.mode !== "yolo";
    if (this.config.systemPrompt) meta.antigravity.systemPrompt = { append: this.config.systemPrompt };
    const params: Obj = { cwd: this.config.cwd, mcpServers: await (this.transport.mcpServers ?? Promise.resolve([])), _meta: meta };
    if (this.config.resume) params.sessionId = this.config.sessionId;
    const session = await this.call(this.config.resume ? "session/load" : "session/new", params, { timeoutMs: 60_000 });
    this.sessionId = this.config.resume ? this.config.sessionId : str(session.sessionId);
    if (!this.sessionId || (session.sessionId && session.sessionId !== this.sessionId)) throw new Error("ACP returned an invalid conversation identity.");
    this.recordConfigOptions(session.configOptions);
    await this.verifyMode();
    const advertised = session.models?.availableModels;
    this.models = Array.isArray(advertised) ? advertised.map((o: Obj) => str(o?.modelId)).filter(Boolean) : [];
    if (this.config.model) {
      const options = session.models?.availableModels;
      if (!Array.isArray(options) || !options.some((o: Obj) => o.modelId === this.config.model)) {
        throw new Error(`ACP model unavailable: ${this.config.model}. Choose a model advertised by this account.`);
      }
      await this.call("session/set_model", { sessionId: this.sessionId, modelId: this.config.model });
    }
    // The model it runs on: the one set, else Antigravity's default it started on (a worker's row shows it).
    this.startedModel = this.config.model || str(session.models?.currentModelId) || null;
    // A model id that names its level (gemini-4-neon-low) runs at it: another effort sent now would switch the model back.
    const effort = effortForModel("agy", this.config.model, this.config.effort);
    if (effort) await this.applyEffort(effort, true);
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
      throw new Error(
        `Antigravity did not confirm ${this.mode === "yolo" ? "Full permission (yolo)" : "default approval mode"}. `
        + "No task submitted; runtime or administrator policy may refuse this mode.",
      );
    }
  }
  /**
   * Its model and effort from its next turn on, in this same conversation (`session/set_model`, the
   * `thinking_level` option, as at startup). Only between turns of an initialized conversation; false (and
   * the bot restarts it instead): busy, a value it cannot set (an unadvertised model, going back to the
   * default), a refused request, or an effort it did not confirm.
   */
  /**
   * `target`'s change in what the conversation runs on: efforts compared as they run (a model id that names its level
   * runs at it, `effortForModel`), so an effort change on such a model is none, and a model change carries its level.
   */
  private runChange(target: HotSettings): HotSettings {
    const model = "model" in target ? target.model ?? null : this.config.model ?? null;
    const runs = (m: string | null | undefined, e: string | null | undefined) => effortForModel("agy", m, e ?? null);
    const wanted: HotSettings = { ...("model" in target ? { model } : {}),
      ...("model" in target || "effort" in target ? { effort: runs(model, "effort" in target ? target.effort : this.config.effort) } : {}) };
    return settingsChange(wanted, { model: this.config.model, effort: runs(this.config.model, this.config.effort) });
  }
  canApplySettings(target: HotSettings): boolean {
    const change = this.runChange(target);
    if (!this.ready || this.closed || this.busy || this.settingsPending) return false;
    return !("model" in change && (!change.model || !this.models.includes(change.model))) && !("effort" in change && (!change.effort || !this.allowedEfforts().includes(change.effort)));
  }
  applySettings(target: HotSettings): Promise<boolean> {
    if (!this.canApplySettings(target)) return Promise.resolve(false);
    const change = this.runChange(target);
    const apply = async () => {
      if (change.model) {
        await this.call("session/set_model", { sessionId: this.sessionId, modelId: change.model });
        this.config.model = change.model;
      }
      if (change.effort) {
        if (!await this.applyEffort(change.effort, false)) return false;
      }
      // The settings as set (not as run): the next change is compared with them through runChange.
      if ("effort" in target) this.config.effort = target.effort ?? null;
      return !this.closed;
    };
    const pending = this.settingsPending = apply().catch(() => false).finally(() => { if (this.settingsPending === pending) this.settingsPending = undefined; });
    return pending;
  }
  async send(text: string, uuid: string, images: string[] = [], activate?: () => void) {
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
      activate?.();
      this.dbUsage?.mark();
      const promptStart = Date.now();
      const clock = this.turnClock = new AgyTurnClock(promptStart);
      const live = this.turnLive = { id: uuid, startMs: promptStart, calls: [] as AgyCall[], tokens: 0, segments: [] as number[], sent: 0 };
      // A turn waits for the ACP reply or transport closure, regardless of its duration.
      const result = await this.call("session/prompt", { sessionId: this.sessionId, prompt }, {});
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
      else if (result.usage) {
        this.emit({
          kind: "usage",
          totalCost: 0,
          tokens: {
            input: Math.max(0, count("inputTokens") - count("cachedReadTokens")),
            output: count("outputTokens") + count("thoughtTokens"),
            cacheRead: count("cachedReadTokens"),
            cacheWrite: count("cachedWriteTokens"),
          },
        });
      }
      const stop = epoch !== this.cancelEpoch ? "cancelled" : str(result.stopReason);
      // tool_failed means "ended its turn normally after a failed tool"; it never hides another stop.
      const reason = this.turnFailure && (this.turnFailure !== "tool_failed" || stop === "end_turn") ? this.turnFailure : stop;
      const how = this.ended(stop), error = `Antigravity stopped: ${reason || "unknown reason"}`, failedTools = this.failedTools.size;
      // The one rule for every engine (classifyRun): a turn that ended normally with a reply succeeds, whatever failed on the way.
      const ok = classifyRun({
        end: { how, finalText: null, error, detail: reason },
        reply: this.text,
        stoppedByApp: false,
        interruptedBy: null,
        requireReply: false,
        failedTools,
        engine: "agy",
      }).status === "done";
      // ACP gives one usage block per prompt and no per-request timing: the turn's tokens over its model time (tool runs
      // and approval waits taken out), an estimate. A turn that ended with its usage is timed whatever its verdict, as a
      // Claude or Codex request is; only a cancelled one is not.
      // Timed live from the conversation file (liveSpeed): the rest of the turn, its calls not yet in a sample.
      const request = recorded
        ? agyPromptRequest(
          live.sent ? `${uuid}:${live.sent}` : uuid,
          { outputTokens: live.tokens + last.reduce((sum, call) => sum + call.output, 0) },
          promptStart,
          promptEnd,
          how !== "cancelled",
          [...live.segments, ...clock.rest(promptEnd)],
        )
        : agyPromptRequest(uuid, result.usage, promptStart, promptEnd, how !== "cancelled", clock.finish(promptEnd));
      if (request && (!live.sent || request.sample.outputTokens > 0)) this.emit({ kind: "request", request });
      this.emit({ kind: "result", ok, how, failedTools, text: this.text, error: ok ? "" : error, subtype: reason, ...(this.contextUsed !== undefined ? { context: this.contextUsed } : {}) });
      return ok;
    } catch (error) {
      this.fail(error as Error);
    } finally {
      this.turnClock = undefined;
      this.turnLive = undefined;
      this.submitting = false;
      this.transport.revoke?.();
      this.busy = false;
      if (!this.closed) {
        this.transport.onPolicy?.(
          "ready",
          this.confirmed
            ? `${this.mode === "yolo" ? "Full permission" : "Approval mode"} confirmed; no active turn.`
            : "Tools revoked. The next turn must confirm its permission mode again.",
        );
      }
    }
  }
  receive(value: unknown) {
    if (this.closed) return;
    try {
      const message = obj(value);
      if (message.jsonrpc !== "2.0") throw new Error("Invalid ACP frame.");
      if (!message.method && message.id !== undefined) {
        // Settle by ID before interpreting the ACP envelope, so stale replies are always dropped.
        this.feedReply(JSON.stringify({ id: message.id, result: message }) + "\n");
        return;
      }
      if (message.method === "session/request_permission") { this.permission(message); return; }
      if (message.id !== undefined) { this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Client capability unavailable." } }); return; }
      if (message.method !== "session/update") return;
      const p = obj(message.params), u = obj(p.update);
      // The model's full window (`size`), kept for workspace.agyUsage; not `used`. Wanted at any time, also between turns.
      if (u.sessionUpdate === "usage_update") {
        if (this.sessionId && p.sessionId === this.sessionId) {
          recordAgyWindow(this.sessionId, u.size);
          if (Number.isSafeInteger(u.used) && u.used >= 0) this.contextUsed = u.used;
        }
        return;
      }
      // Track config_option_update even during startup (e.g. session/set_model to Orchestrator removes thought_level).
      if (u.sessionUpdate === "config_option_update" && this.sessionId && p.sessionId === this.sessionId) this.recordConfigOptions(u.configOptions);
      // load replays old text before returning; do not render it as this turn's output.
      if (!this.ready) return;
      if (p.sessionId !== this.sessionId) throw new Error("ACP update for another session.");
      if (u.sessionUpdate === "current_mode_update" && u.currentModeId !== this.wireMode) throw new Error("ACP changed approval mode unexpectedly.");
      if (u.sessionUpdate === "config_option_update" && u.configOptions?.some((o: Obj) => o.id === "mode" && o.currentValue !== this.wireMode)) {
        throw new Error("ACP changed approval policy unexpectedly.");
      }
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
        const name = str(u.name), raw = obj(u.rawInput);
        const botlingName = extractBotlingToolName(name, str(u.title), raw);
        const args = name === "call_mcp_tool" ? obj(raw.Arguments) : raw;
        if (agyChartSelector(botlingName, args)) this.bridgeTools.add(id);
        if (this.transport.localToolEvents && AGY_LOCAL_TOOLS.some(tool => botlingName === tool.name)) this.bridgeTools.add(id);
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
    const tool = obj(p.toolCall), toolName = str(tool.name), toolTitle = str(tool.title);
    const raw = obj(tool.rawInput);
    const bName = extractBotlingToolName(toolName, toolTitle, raw);
    const input = toolName === "call_mcp_tool" ? raw.Arguments : tool.rawInput;
    const args = obj(input);
    // A title can identify a legacy request only if ACP did not give it an explicit tool name.
    const chartTool = extractBotlingToolName(toolName || toolTitle, "", raw);
    const chart = this.transport.chartPermission?.(chartTool, args);
    if (chart !== undefined) {
      this.write({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: chart ? allow.optionId : deny.optionId } } });
      return;
    }
    if (isTabTool(chartTool)) {
      // ACP permission opens the bridge route. Core checks the binding and owns the user-facing write grant.
      const registered = tabMcpTools(this.config.extraTools, this.config.worker === true).some(tool => tool.name === chartTool);
      this.write({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: registered ? allow.optionId : deny.optionId } } });
      return;
    }
    // A coordinator's read_file (the hook makes each one ask: agy-worker-policy.ts): its own files and previews open without a card,
    // in either mode; any other path, or none, is refused.
    const scope = this.config.worker === true ? null : this.config.coordinatorScope;
    if (this.acpVersion === "1.5" && scope && toolName === "read_file") {
      const path = raw.Path;
      const allowed = agyReadAllowed(path, scope, this.config.cwd);
      this.write({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: allowed ? allow.optionId : deny.optionId } } });
      if (!allowed) this.transport.onReadRefused?.(typeof path === "string" ? path : "", this.text.length);
      return;
    }
    // ACP 1.5.x runs on wireMode "default" (mode=yolo removed).
    if (this.acpVersion === "1.5") {
      const action = agy15PermissionAction({
        toolName,
        botlingName: isTabTool(bName) ? chartTool : bName,
        autoApp: !!bName && !isTabTool(bName) && (AGY_AUTO_ALLOWED_TOOLS.has(bName) || isBotTool(bName) || bName === "app_routines" || bName === "app_notify_owner"),
        isLocalBridge: !!bName && AGY_LOCAL_TOOLS.some((t) => t.name === bName),
        worker: this.config.worker === true,
        full: this.mode === "yolo",
        fullPermissionActive: this.fullPermissionActive,
      });
      if (action !== "ask") { this.write({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: action === "allow" ? allow.optionId : deny.optionId } } }); return; }
    }
    const requestId = `acp:${String(message.id)}`;
    if (this.approvals.has(requestId)) throw new Error("Duplicate ACP approval.");
    // The approval waits inside its tool's span; a tool announced only by its approval opens here.
    if (str(tool.toolCallId)) { const at = Date.now(); if (this.turnClock?.toolOpened(str(tool.toolCallId), at)) this.liveSpeed(at); }
    const title = bName ? `botling_${bName}` : toolTitle;
    this.approvals.set(requestId, { id: message.id, allow: allow.optionId, deny: deny.optionId, title, input: args });
    this.emit({ kind: "permission", requestId, tool: str(tool.kind) || "Antigravity tool", summary: title + "\n" + json(input), input: args });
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
    this.peer.close(ACP_CLOSED);
    this.cancelTurn();
    this.releaseQuota?.(); this.releaseQuota = undefined;
    this.transport.onPolicy?.("stopped", "Session process stopped; no active tool permission.");
  }
  private fail(error: Error) { if (this.closed) return; this.close(); this.transport.onPolicy?.("error", error.message); this.fatal(error); }
}
