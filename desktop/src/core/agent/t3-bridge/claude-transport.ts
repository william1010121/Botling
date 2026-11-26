import { Transform, type PassThrough, type Readable, type Writable } from "node:stream";
import { resolveExecutable } from "../../process/executable";
import { endTree, processTreeAdapter, type ManagedProcess, type TerminateResult } from "../../process/tree";
import { isUUID } from "../../store/records";
import { POLICY_INIT_TIMEOUT_MS, claudeLaunchSettings, claudePermissionMode, claudePreToolUseHooks,
  claudeToolPolicy, engineLayerOn, type HeadConfig } from "../head";
import { claudeEnvironment, MAX_CLI_LINE_CHARS } from "../runner";
import type { StreamItem } from "../stream";
import { isPlainObject, type RegisteredMcpSession } from "../mcp-aggregator";
import type { T3ClaudeSession } from "./claude-session";
import { claudeSdkMcpServers, claudeWorkerTerminal, type ClaudeSdkMcpTurns } from "./claude-sdk-mcp";
import type { T3ProvidersModule } from "./loader";
import type { ClaudeHostedTerminalDisposition, ClaudeSdkPermissionContext, ClaudeSdkQuery } from "../../../../vendor/t3/t3-providers";

const TURN_OUTPUT = new Set(["assistant", "user", "stream_event", "result"]);
// Compatibility subset tested with the vendored Agent SDK 0.3.321.
const SUPPORTED_NATIVE_CLAUDE_CLI = "2.1.330";

interface ClaudeResultBoundary {
  bound: Promise<void>;
  projected: Promise<void>;
}

export interface ClaudeTransport {
  sessionId: string;
  resume: boolean;
  fork: boolean;
  input?: Readable;
  native?: {
    session?: T3ClaudeSession;
    setup: ClaudeNativeSetup;
    turns: ClaudeSdkMcpTurns;
    verified: boolean;
    offered?: true;
    lastResult?: Promise<void>;
    pendingResults: Map<string, () => void>;
  };
  adapter?: { session: T3ClaudeSession; frames: PassThrough; started: boolean };
  frame?: { message: unknown; items: StreamItem[]; complete: () => void };
  resultBoundary?: ClaudeResultBoundary;
  query?: ClaudeSdkQuery;
  sdkMcp?: ClaudeSdkMcpTurns;
  process?: ManagedProcess;
  setupComplete: boolean;
  printed: boolean;
  sessionConfirmed: boolean;
  resumeStarted: boolean;
  resumeMismatch?: boolean;
  missingResume?: "result" | "stderr";
  nativeApprovals: Set<string>;
  retired: boolean;
  interruptEnded?: () => void;
  termination?: TransportTermination;
}

/** Observe the Kit runner's startup ACKs on its own process streams. */
export class ClaudeNativeSetup {
  private initializeRequest?: string;
  private initializeAck?: "compatible" | "incompatible" | "rejected";
  private readonly registrationRequests = new Set<string>();
  private registered = false;
  private dynamicSent = false;

  constructor(private readonly initialSdk: boolean) {}

  get acknowledged() { return this.initializeAck === "compatible" && (this.initialSdk ? !this.dynamicSent : this.registered); }

  get compatibilityError() {
    if (this.initializeAck === "incompatible") {
      return `Claude native SDK requires Claude Code ${SUPPORTED_NATIVE_CLAUDE_CLI}. The initialize reply did not acknowledge that version.`;
    }
  }

  observeInput(stdin: Writable, pending: () => boolean) {
    const write = stdin.write;
    let line = "";
    stdin.write = ((chunk: unknown, ...args: unknown[]) => {
      if (pending() && (typeof chunk === "string" || Buffer.isBuffer(chunk))) {
        const lines = (line + chunk.toString()).split("\n");
        line = lines.pop() ?? "";
        for (const text of lines) {
          try {
            const frame: unknown = JSON.parse(text);
            if (!isPlainObject(frame) || frame.type !== "control_request" || typeof frame.request_id !== "string"
              || !isPlainObject(frame.request)) continue;
            const subtype = frame.request.subtype;
            if (subtype === "initialize") this.initializeRequest ??= frame.request_id;
            if (subtype === "mcp_set_servers") {
              this.dynamicSent = true;
              this.registrationRequests.add(frame.request_id);
            }
          } catch { /* Missing acknowledgements keep setup closed. */ }
        }
      }
      return Reflect.apply(write, stdin, [chunk, ...args]);
    }) as typeof stdin.write;
  }

  observeOutput(frame: Record<string, unknown>) {
    const body = frame.response;
    if (frame.type !== "control_response" || !isPlainObject(body) || typeof body.request_id !== "string") return;
    const reply = body.response;
    if (body.request_id === this.initializeRequest) {
      if (this.initializeAck) return;
      if (body.subtype !== "success") this.initializeAck = "rejected";
      else this.initializeAck = isPlainObject(reply) && reply.claude_code_version === SUPPORTED_NATIVE_CLAUDE_CLI
        ? "compatible" : "incompatible";
    } else if (this.registrationRequests.delete(body.request_id)) {
      this.registered = body.subtype === "success" && isPlainObject(reply) && Array.isArray(reply.added)
        && Array.isArray(reply.removed) && isPlainObject(reply.errors) && Object.keys(reply.errors).length === 0;
    }
  }
}

interface TransportTermination {
  confirmed: Promise<void>;
  confirm: () => void;
  finished: boolean;
  attempt?: Promise<TerminateResult>;
  probe?: ReturnType<typeof setInterval>;
}

export function within<T>(pending: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Claude control request timed out.")), ms);
    timer.unref();
    void pending.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Cap the byte stream before handing it to the SDK's NDJSON parser. */
export function limitClaudeOutput(observe: ((message: unknown) => void) | undefined, onOverflow: () => void) {
  let pending = 0;
  let line: Buffer[] = [];
  return new Transform({
    transform: (chunk: Buffer, _encoding, done) => {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start);
        const end = newline < 0 ? chunk.length : newline;
        pending += end - start;
        if (pending > MAX_CLI_LINE_CHARS) {
          onOverflow();
          return done();
        }
        if (observe) {
          line.push(chunk.subarray(start, end));
          if (newline >= 0) {
            const raw = Buffer.concat(line, pending).toString("utf8").trim();
            if (raw) {
              let frame: unknown;
              try { frame = JSON.parse(raw); } catch { /* Undefined marks invalid output. */ }
              observe(frame);
            }
            line = [];
          }
        }
        if (newline < 0) break;
        pending = 0;
        start = newline + 1;
      }
      done(null, chunk);
    },
  });
}

function transportGone(transport: ClaudeTransport) {
  try { return transport.process ? transport.process.gone?.() : true; }
  catch { return false; }
}

/** The SDK stream ended, but releasing the ledger still requires the group to exit. */
export function waitForClaudeTransportExit(transport: ClaudeTransport, signal: AbortSignal) {
  if (transportGone(transport) || signal.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    const done = () => {
      clearInterval(probe);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const probe = setInterval(() => { if (transportGone(transport)) done(); }, 250).unref();
    signal.addEventListener("abort", done, { once: true });
  });
}

export async function tryEndClaudeTransport(transport: ClaudeTransport, state: TransportTermination, graceMs: number): Promise<TerminateResult> {
  const process = transport.process;
  const terminate = () => Promise.resolve().then(() => process?.terminate({ graceMs }) ?? { killed: [], forced: false });
  const gone = () => transportGone(transport);
  const confirm = () => {
    if (state.finished) return;
    state.finished = true;
    clearInterval(state.probe);
    state.confirm();
  };
  if (gone()) {
    confirm();
    return { killed: [], forced: false };
  }
  const attempt = terminate();
  const result = await attempt.catch(() => ({ killed: [], forced: false, alive: true }));
  if (await endTree({ terminate, gone }, graceMs, attempt)) confirm();
  if (state.finished) return { killed: result.killed, forced: result.forced };

  // A child can close before the last process in its group exits. Keep tracking the tree until it is gone.
  state.probe ??= setInterval(() => { if (gone() === true) confirm(); }, 250).unref();
  state.attempt = undefined;
  return { ...result, alive: true };
}
interface ClaudeLaunchHooks {
  current(): boolean;
  finishing(): boolean;
  canUseTool(tool: string, input: Record<string, unknown>, request: ClaudeSdkPermissionContext): Promise<unknown>;
  onFailure(): void;
  onIdentityMismatch(): void;
  onAbort(): void;
  onOverflow(): void;
  onProcessStarted?(pid: number): void;
}

export function claudeTransportOptions(t3: T3ProvidersModule, config: HeadConfig, transport: ClaudeTransport,
  views: Map<string, RegisteredMcpSession>, host: ClaudeLaunchHooks) {
  const env = claudeEnvironment(config.env);
  const { allowed, disallowed } = claudeToolPolicy(config);
  const toolAuthority = () => host.current() && (!transport.native || !host.finishing());
  const native = t3.makeClaudeQueryOptions({
    nativeThreadId: transport.sessionId,
    resume: transport.resume,
    cwd: config.cwd,
    modelSelection: { instanceId: t3.CLAUDE_DEFAULT_INSTANCE_ID, model: config.model || "default" },
    disableDefaultInstructions: true,
    sessionSystemPromptAppend: config.harmless ? undefined : config.systemPrompt,
    extraHooks: claudePreToolUseHooks(config).map(hook => ({
      ...hook,
      evaluate: async (input: unknown) => {
        try {
          if (!toolAuthority()) throw new Error("Claude tool authority ended.");
          return hook.evaluate(input);
        }
        catch {
          return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Botling could not check its tool policy." } };
        }
      },
    })),
  });
  const mode = claudePermissionMode(config);
  const layered = engineLayerOn(config);
  const settings = claudeLaunchSettings(config);
  const authority = transport.sdkMcp;
  const sdkMcp = authority
    ? claudeSdkMcpServers(t3, views, authority, () => toolAuthority() && transport.setupComplete)
    : undefined;
  const baseHooks = isPlainObject(native.hooks) ? native.hooks : {};
  const hooks = sdkMcp && authority ? {
    ...baseHooks,
    UserPromptSubmit: [{ hooks: [async (input: unknown) => toolAuthority() ? authority.bindPrompt(input) : {}] }],
    PreToolUse: [...(Array.isArray(baseHooks.PreToolUse) ? baseHooks.PreToolUse : []), ...sdkMcp.hooks],
  } : native.hooks;
  return {
    cwd: config.cwd, env, pathToClaudeCodeExecutable: resolveExecutable(config.command, env),
    ...(transport.resume ? { resume: transport.sessionId } : { sessionId: transport.sessionId }),
    ...(transport.fork ? { forkSession: true } : {}),
    permissionMode: mode,
    ...(mode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
    ...(config.askPermission !== false ? {
      canUseTool: (tool: string, input: Record<string, unknown>, request: ClaudeSdkPermissionContext) =>
        host.canUseTool(tool, input, request),
    } : {}),
    allowedTools: allowed, disallowedTools: disallowed,
    tools: config.harmless ? config.harmlessTools ?? [] : config.tools,
    includePartialMessages: true,
    persistSession: !config.harmless && config.persistSession !== false,
    ...(config.model ? { model: config.model } : {}),
    ...(config.effort ? { effort: config.effort } : {}),
    ...(Object.keys(settings).length ? { settings } : {}),
    hooks, systemPrompt: native.systemPrompt,
    ...(transport.native && sdkMcp ? { initialSdkMcpServers: sdkMcp.servers }
      : sdkMcp || transport.native ? { mcpServers: sdkMcp?.servers ?? {} } : {}),
    settingSources: config.harmless ? [] : config.lean ? ["project"] : layered ? ["project", "local"] : ["user", "project", "local"],
    plugins: config.harmless || config.lean ? [] : (config.pluginDirs ?? []).map(path => ({ type: "local", path })),
    additionalDirectories: config.harmless ? [] : config.addDirs,
    strictMcpConfig: true,
    extraArgs: config.harmless ? { "safe-mode": null } : config.lean ? { "disable-slash-commands": null } : {},
    spawnClaudeCodeProcess: (options: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => {
      if (!host.current() || host.finishing()) throw new Error("Claude session closed during startup.");
      const { command, args, cwd, env, signal } = options;
      const actualArgs = [...(config.prefixArgs ?? []), ...args];
      if (transport.native) {
        if (actualArgs.some(arg => arg === "--fork-session" || arg.startsWith("--fork-session="))) {
          throw new Error("Claude native queries do not support forking.");
        }
        const expected = transport.resume ? "--resume" : "--session-id";
        const identities = actualArgs.flatMap((arg, i) => {
          const [flag, value] = arg.split("=", 2);
          return flag === "--resume" || flag === "--session-id" ? [[flag, value ?? actualArgs[i + 1]]] : [];
        });
        if (transport.process || identities.length !== 1 || identities[0][0] !== expected || identities[0][1] !== transport.sessionId) {
          throw new Error("Claude launch did not preserve its session ID.");
        }
      }
      const process = transport.process = processTreeAdapter().spawn(command, actualArgs, { cwd, env });
      const stopTree = host.onAbort;
      if (signal.aborted) stopTree();
      else signal.addEventListener("abort", stopTree, { once: true });
      process.child.once("close", () => signal.removeEventListener("abort", stopTree));
      watchResumeDiagnostic(transport, process.child.stderr);
      const native = transport.native;
      const setupPending = () => host.current() && !host.finishing() && transport.process === process && !transport.setupComplete;
      native?.setup.observeInput(process.child.stdin, setupPending);
      const authority = transport.sdkMcp;
      const observe = native ? (message: unknown) => observeNativeFrame(transport, native, host, setupPending, message)
        : authority ? (message: unknown) => message === undefined ? authority.revoke() : authority.observe(message) : undefined;
      process.child.stdout = process.child.stdout.pipe(limitClaudeOutput(observe, host.onOverflow));
      process.child.stdin.on("error", () => {});
      if (process.pid > 0) host.onProcessStarted?.(process.pid);
      return process.child;
    },
  };
}

export function matchesSession(transport: ClaudeTransport, message: unknown, expectedId: string | undefined) {
  if (!isPlainObject(message) || typeof message.type !== "string") return true;
  const init = message.type === "system" && message.subtype === "init";
  if (!init && !TURN_OUTPUT.has(message.type)) return true;
  if (!init && !transport.sessionConfirmed) return false;
  return isUUID(message.session_id) && (expectedId === undefined || message.session_id.toLowerCase() === expectedId.toLowerCase());
}

function missingResumeDiagnostic(transport: ClaudeTransport) {
  return `No conversation found with session ID: ${transport.sessionId}`;
}

export function isMissingResumeResult(transport: ClaudeTransport, message: unknown) {
  if (!transport.resume || transport.sessionConfirmed || transport.resumeStarted || !isPlainObject(message)) return false;
  return message.type === "result" && message.subtype === "error_during_execution" && message.is_error === true
    && message.num_turns === 0 && message.session_id === transport.sessionId
    && Array.isArray(message.errors) && message.errors.length === 1 && message.errors[0] === missingResumeDiagnostic(transport);
}

function watchResumeDiagnostic(transport: ClaudeTransport, stderr: Readable) {
  // Stderr may contain secrets. Keep only a bounded line prefix and retain a match flag.
  if (!transport.resume) { stderr.resume(); return; }
  const expected = missingResumeDiagnostic(transport);
  let pending = "";
  const check = () => {
    if (!transport.sessionConfirmed && pending.replace(/\r$/, "") === expected) transport.missingResume ??= "stderr";
  };
  stderr.setEncoding("utf8").on("data", (chunk: string) => {
    if (transport.sessionConfirmed || transport.missingResume) return;
    for (const [index, line] of chunk.split("\n").entries()) {
      if (index) { check(); pending = ""; }
      pending = (pending + line).slice(0, expected.length + 2);
    }
  }).once("end", check);
}

export async function bindClaudeHttpViews(query: ClaudeSdkQuery, views: Map<string, RegisteredMcpSession>) {
  if (!views.size) return;
  // Send new credentials on the control channel. argv and inherited env never carry them.
  const servers = Object.fromEntries([...views].map(([name, session]) => [name, {
    type: "http" as const, url: session.url, headers: { Authorization: `Bearer ${session.token}` },
  }]));
  const result = await within(query.setMcpServers(servers), POLICY_INIT_TIMEOUT_MS);
  if (Object.keys(result.errors).length) throw new Error("Claude MCP setup failed.");
}

export function assertClaudeNativeReady(transport: ClaudeTransport, statuses: unknown, views: Map<string, RegisteredMcpSession>) {
  if (!nativeProcessLive(transport)
    || !Array.isArray(statuses) || !transport.native?.setup.acknowledged || transport.native.turns.isRevoked) {
    throw new Error(transport.native?.setup.compatibilityError ?? "Claude query did not acknowledge setup.");
  }
  if (transport.sdkMcp) {
    for (const [name, view] of views) {
      const matches = statuses.filter(status => isPlainObject(status) && status.name === name);
      const status = matches[0];
      if (view.revoked || matches.length !== 1 || status.transport !== "sdk" || status.source !== "sdk"
        || status.scope !== "dynamic" || status.status !== "connected") {
        throw new Error("Claude SDK MCP did not connect.");
      }
    }
  }
}

export function nativeProcessLive(transport: ClaudeTransport) {
  const process = transport.process;
  return !!process && process.child.exitCode === null && process.child.signalCode === null && process.gone?.() === false;
}

function observeNativeFrame(transport: ClaudeTransport, native: NonNullable<ClaudeTransport["native"]>, host: ClaudeLaunchHooks,
  setupPending: () => boolean, message: unknown) {
  native.turns.observe(message);
  if (!isPlainObject(message)) {
    native.turns.revoke();
    if (host.current()) host.onFailure();
    return;
  }
  if (setupPending()) native.setup.observeOutput(message);
  if (isMissingResumeResult(transport, message)) {
    transport.missingResume = "result";
    if (host.current()) host.onFailure();
    return;
  }
  const init = message.type === "system" && message.subtype === "init";
  if (init || TURN_OUTPUT.has(String(message.type))) {
    if ((!init && !native.verified) || !isUUID(message.session_id) ||
      message.session_id.toLowerCase() !== transport.sessionId.toLowerCase()) {
      transport.resumeMismatch = true;
      if (host.current()) host.onIdentityMismatch();
      return;
    }
    if (init) native.verified = true;
  }
  if (message.type === "result") {
    transport.interruptEnded?.();
    const id = typeof message.uuid === "string" ? message.uuid.toLowerCase() : undefined;
    if (host.current() && id && native.turns.allowsWorkerResult(message.uuid) && !native.pendingResults.has(id)) {
      let complete!: () => void;
      native.lastResult = new Promise<void>(resolve => { complete = resolve; });
      native.pendingResults.set(id, complete);
    }
  }
}

/** Undefined keeps legacy results unchanged. A spent raw receipt cannot project again. */
export function projectClaudeWorkerResult(turns: ClaudeSdkMcpTurns | undefined, message: unknown,
  terminal: ClaudeHostedTerminalDisposition | undefined) {
  if (!turns || !isPlainObject(message) || message.type !== "result") return;
  const command = turns.takeWorkerResult(message.uuid, terminal);
  return command === undefined ? false : { [claudeWorkerTerminal]: command };
}

export function completeNativeResult(transport: ClaudeTransport, message: unknown) {
  if (!isPlainObject(message) || message.type !== "result" || typeof message.uuid !== "string") return;
  const pending = transport.native?.pendingResults;
  const id = message.uuid.toLowerCase();
  pending?.get(id)?.();
  pending?.delete(id);
}
