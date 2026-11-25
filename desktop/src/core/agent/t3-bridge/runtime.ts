// Sole Effect 4 ManagedRuntime boundary for Botling 4 (`t3-bridge/runtime.ts`).
// Lazily loads `out/t3/t3-providers.mjs` on first `"t3"` session open (zero startup overhead for `"legacy"`),
// enforces HostProcess.IsExecutable + HostProcess.ExecutablePath + zero macOS Keychain reads (readKeyringSecret),
// and exposes a plain Promise/callback `T3AntigravitySession` contract to the rest of Botling.
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { agySignInEnv } from "../../agy-quota-api";
import { imageMediaType } from "../../attachments";
import { ACP_TOOLS } from "../agy-acp";
import { agyWorkerEnabledTools } from "../agy-worker-policy";
import { PROTO_KEYS } from "../mcp-aggregator/canonical";
import { openCodexSession, type T3CodexSession, type T3CodexSessionInput } from "./codex-session";
import { loadT3Providers, type T3ProvidersModule } from "./loader";
import type { T3ProviderEvent } from "./agy-events";
import { openClaudeSession, type T3ClaudeSession, type T3ClaudeSessionInput } from "./claude-session";

export interface T3AntigravitySessionInput {
  readonly instanceId: string;
  readonly threadId: string;
  readonly providerSessionId: string;
  readonly cwd: string;
  readonly acpHome: string;
  readonly command: string;
  readonly addDirs?: readonly string[];
  readonly model: string | null;
  readonly effort: string | null;
  readonly resume: boolean;
  readonly initialNativeThreadId?: string;
  readonly bypassPermissions: boolean;
  readonly worker: boolean;
  readonly specLocked: boolean;
  readonly systemPrompt?: string;
  readonly mcpSession: {
    readonly serverName: "botling";
    readonly endpoint: string;
    readonly authorizationHeader: string;
  };
  readonly onEvent: (event: T3ProviderEvent) => void;
  readonly permissionDisposition: (
    policy: Record<string, unknown>,
    request: Record<string, unknown>,
  ) => "allow" | "deny" | "ask";
  readonly onProcessPid?: (pid: number) => void;
  readonly onFatal?: (error: Error) => void;
}

export interface T3AntigravitySession {
  readonly nativeThreadId: string;
  readonly providerThread: Record<string, unknown>;
  readonly models: readonly string[];
  readonly startedModel: string | null;
  startTurn(input: {
    readonly text: string;
    readonly messageId: string;
    readonly runOrdinal: number;
    readonly providerTurnOrdinal: number;
    readonly model: string | null;
    readonly effort: string | null;
    readonly images?: readonly string[];
    readonly bypassPermissions: boolean;
  }): Promise<{ readonly providerTurnId: string }>;
  applyModelSelection?(target: { model: string | null; effort: string | null }): Promise<boolean>;
  interruptTurn(providerTurnId: string, options?: { requestRuntimeRestart?: boolean }): Promise<void>;
  respondToRuntimeRequest(requestId: string, decision: "accept" | "decline" | "cancel"): Promise<void>;
  close(): Promise<void>;
}

export interface T3BridgeRuntimeOptions {
  readonly outDir?: string;
  readonly stateDir?: string;
  readonly openAntigravitySessionFactory?: (input: T3AntigravitySessionInput) => Promise<T3AntigravitySession>;
}

const VALID_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh"]);
const INSTANCE_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/**
 * Sanitizes any identifier into a schema-valid `ProviderInstanceId` (`^[a-zA-Z][a-zA-Z0-9_-]*$`, max 64 chars, no colons).
 * Also prefixes prototype keys (CS-01).
 */
export function sanitizeProviderInstanceId(raw: string): string {
  const cleaned = String(raw ?? "").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/-+/g, "-");
  const prefixed = !cleaned || !/^[a-zA-Z]/.test(cleaned) || PROTO_KEYS.has(cleaned)
    ? `agy-${cleaned || "default"}`
    : cleaned;
  const sliced = prefixed.slice(0, 64);
  return INSTANCE_ID_RE.test(sliced) ? sliced : "agy-default";
}

/** Builds a wire-format Antigravity `ModelSelection` with `options: [{ id: "thought_level", value: effort }]`. */
export function buildAntigravityModelSelection(
  instanceId: string,
  model: string | null | undefined,
  effort: string | null | undefined,
  defaultModel = "antigravity-default",
): Record<string, unknown> {
  const selectedModel = typeof model === "string" && model.trim() ? model.trim() : defaultModel;
  const trimmedEffort = typeof effort === "string" ? effort.trim() : "";
  const validEffort = trimmedEffort && VALID_EFFORTS.has(trimmedEffort) ? trimmedEffort : null;
  return {
    instanceId: sanitizeProviderInstanceId(instanceId),
    model: selectedModel,
    ...(validEffort ? { options: [{ id: "thought_level", value: validEffort }] } : {}),
  };
}

// Narrow dynamic accessors for the Effect 4 namespaces exported from `t3-providers.mjs`.
type AnyFn = (...args: any[]) => any;
type AnyRec = Record<string, any>;

interface LoadedRuntime {
  readonly t3: T3ProvidersModule;
  readonly attachmentsDir: string;
  readonly managed: {
    readonly runPromise: (effect: unknown, options?: { signal: AbortSignal }) => Promise<any>;
    readonly dispose: () => Promise<void>;
  };
}

export class T3BridgeRuntime {
  private readonly options: T3BridgeRuntimeOptions;
  private loaded: Promise<LoadedRuntime> | null = null;
  private activeSessions = new Set<{ close(): Promise<void> }>();
  private openingCodex = new Map<AbortController, Promise<T3CodexSession>>();
  private disposed = false;
  private disposal: Promise<void> | undefined;

  constructor(options: T3BridgeRuntimeOptions = {}) {
    this.options = options;
  }

  get isLoaded(): boolean {
    return this.loaded !== null;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private async ensureLoaded(): Promise<LoadedRuntime> {
    if (this.disposed) throw new Error("T3BridgeRuntime is disposed.");
    if (this.loaded) return this.loaded;

    this.loaded = (async () => {
      const t3 = await loadT3Providers({ outDir: this.options.outDir });
      if (this.disposed) throw new Error("T3BridgeRuntime disposed during load.");

      const Effect = t3.Effect as AnyRec;
      const Layer = t3.Layer as AnyRec;
      const ManagedRuntime = t3.ManagedRuntime as AnyRec;
      const HostProcess = t3.HostProcess as AnyRec;
      const NodeServices = t3.NodeServices as AnyRec;
      const NodeCrypto = t3.NodeCrypto as AnyRec;
      const FetchHttpClient = t3.FetchHttpClient as AnyRec;
      const IdAllocator = t3.IdAllocator as AnyRec;
      const McpProviderSessions = t3.McpProviderSessions as AnyRec;
      const ProviderEventLoggers = t3.ProviderEventLoggers as AnyRec;
      const ProviderHost = t3.ProviderHost as AnyRec;

      const stateDir = this.options.stateDir ?? join(tmpdir(), "botling-t3-state");
      const attachmentsDir = join(stateDir, "attachments");
      mkdirSync(attachmentsDir, { recursive: true, mode: 0o700 });

      const hostLayer = Layer.succeed(ProviderHost.ProviderHost, {
        paths: { stateDir, attachmentsDir },
        resolveAttachmentPath: (att: AnyRec) => Effect.succeed(typeof att?.path === "string" ? att.path : ""),
        resolveExtractedTextPath: () => Effect.succeed(null),
      });

      const hostProcessLayer = Layer.mergeAll(
        Layer.succeed(HostProcess.IsExecutable, true),
        Layer.succeed(HostProcess.ExecutablePath, process.execPath),
      );

      const baseServices = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        FetchHttpClient.layer,
        hostProcessLayer,
        hostLayer,
        McpProviderSessions.layer,
        Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, ProviderEventLoggers.NoOpProviderEventLoggers),
      );

      const idLayer = Layer.provide(IdAllocator.layer, baseServices);
      const fullLayer = Layer.mergeAll(baseServices, idLayer);
      const managed = ManagedRuntime.make(fullLayer);
      return { t3, managed, attachmentsDir };
    })().catch((err) => {
      this.loaded = null;
      throw err;
    });

    return this.loaded;
  }

  async openCodexSession(input: T3CodexSessionInput, signal?: AbortSignal): Promise<T3CodexSession> {
    let loaded: LoadedRuntime;
    try {
      signal?.throwIfAborted();
      loaded = await this.ensureLoaded();
      if (this.disposed) throw new Error("T3BridgeRuntime is disposed.");
      signal?.throwIfAborted();
    } catch (error) {
      await input.mcpSession.revoke();
      throw error;
    }
    const { t3, managed } = loaded;
    const abort = new AbortController();
    const openingSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    const opening = openCodexSession(t3, (effect, options) => managed.runPromise(effect, options), input, openingSignal)
      .then(async session => {
        if (this.disposed || openingSignal.aborted) {
          await session.close();
          openingSignal.throwIfAborted();
          throw new Error("T3BridgeRuntime is disposed.");
        }
        const tracked: T3CodexSession = {
          ...session,
          close: async () => {
            try {
              await session.close();
            } finally {
              this.activeSessions.delete(tracked);
            }
          },
        };
        this.activeSessions.add(tracked);
        return tracked;
      });
    this.openingCodex.set(abort, opening);
    try {
      return await opening;
    } finally {
      this.openingCodex.delete(abort);
    }
  }

  async openClaudeSession(input: T3ClaudeSessionInput): Promise<T3ClaudeSession> {
    const { t3, managed, attachmentsDir } = await this.ensureLoaded();
    const session = await openClaudeSession(t3, effect => managed.runPromise(effect), attachmentsDir, input);
    if (this.disposed) {
      await session.close();
      throw new Error("T3BridgeRuntime is disposed.");
    }
    const tracked: T3ClaudeSession = {
      send: session.send,
      close: async () => {
        this.activeSessions.delete(tracked);
        await session.close();
      },
    };
    this.activeSessions.add(tracked);
    return tracked;
  }

  /** Creates an Antigravity usage probe with macOS Keychain access strictly disabled (`readKeyringSecret: undefined`). */
  async createUsageProbe(profileDirectory: string, authMethod = "oauth-personal"): Promise<{ probe(): Promise<unknown> }> {
    const { t3, managed } = await this.ensureLoaded();
    if (this.disposed) throw new Error("T3BridgeRuntime is disposed.");
    const Effect = t3.Effect as AnyRec;
    const probeHandle = await managed.runPromise(
      (t3.makeAntigravityUsageProbe as AnyFn)({
        profileDirectory,
        authMethod,
        readKeyringSecret: Effect.succeed(undefined),
      }),
    );
    return {
      probe: () => managed.runPromise(probeHandle.probe()),
    };
  }

  async openAntigravitySession(input: T3AntigravitySessionInput): Promise<T3AntigravitySession> {
    if (this.disposed) throw new Error("T3BridgeRuntime is disposed.");

    if (this.options.openAntigravitySessionFactory) {
      const rawSession = await this.options.openAntigravitySessionFactory(input);
      // CS-02: re-check disposed after awaiting factory.
      if (this.disposed) {
        await rawSession.close().catch(() => {});
        throw new Error("T3BridgeRuntime is disposed.");
      }
      const wrapped = this.trackSession(rawSession);
      return wrapped;
    }

    const { t3, managed } = await this.ensureLoaded();
    if (this.disposed) throw new Error("T3BridgeRuntime is disposed.");

    const Effect = t3.Effect as AnyRec;
    const Exit = t3.Exit as AnyRec;
    const Fiber = t3.Fiber as AnyRec;
    const Scope = t3.Scope as AnyRec;
    const Stream = t3.Stream as AnyRec;
    const McpProviderSessions = t3.McpProviderSessions as AnyRec;

    const safeInstanceId = sanitizeProviderInstanceId(input.instanceId);
    const tempDirectory = join(input.acpHome, "antigravity-acp", "tmp");
    mkdirSync(tempDirectory, { recursive: true, mode: 0o700 });
    const signIn = agySignInEnv(input.acpHome);

    let sessionScope: unknown = null;
    let eventFiber: unknown = null;
    let closed = false;
    let startedModels: string[] = [];
    let currentModel = input.model;
    let lastProviderTurnId: string | null = null;

    const cleanupResources = async () => {
      if (closed) return;
      closed = true;
      try {
        if (eventFiber) {
          await managed.runPromise(Fiber.interrupt(eventFiber)).catch(() => {});
          eventFiber = null;
        }
        if (sessionScope) {
          await managed.runPromise(Scope.close(sessionScope, Exit.void)).catch(() => {});
          sessionScope = null;
        }
        await managed.runPromise(
          Effect.gen(function* () {
            const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
            yield* mcpSessions.clear(input.threadId);
          }),
        ).catch(() => {});
      } finally {
        signIn.release();
      }
    };

    try {
      const initialModelSelection = buildAntigravityModelSelection(
        safeInstanceId,
        input.model,
        input.effort,
        t3.ANTIGRAVITY_DEFAULT_MODEL,
      );
      const runtimePolicy = {
        // Wire mode stays "default" (ACP 1.5.x removed mode=yolo); Full permission is enforced client-side.
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: input.cwd,
        workspace: {
          folders: [{ name: basename(input.cwd) || "workspace", path: input.cwd, isGitRepository: false }],
          extraRoots: [...(input.addDirs ?? [])],
        },
      };

      const opened = await managed.runPromise(
        Effect.gen(function* () {
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          yield* mcpSessions.set({
            serverName: "botling",
            environmentId: "botling",
            threadId: input.threadId,
            providerSessionId: input.providerSessionId,
            providerInstanceId: safeInstanceId,
            endpoint: input.mcpSession.endpoint,
            authorizationHeader: input.mcpSession.authorizationHeader,
            browserToolsAvailable: true,
          });

          const adapter = yield* (t3.makeAntigravityAdapterV2 as AnyFn)({
            instanceId: safeInstanceId,
            profileDirectory: input.acpHome,
            disableDefaultInstructions: true,
            ...(input.systemPrompt ? { sessionSystemPromptAppend: input.systemPrompt } : {}),
            mcpServerName: "botling",
            clientFileReads: false,
            sessionMeta: () => ({
              disableBuiltInTools: !input.worker || !input.bypassPermissions,
              antigravity: {
                enabledTools: input.worker
                  ? agyWorkerEnabledTools({ full: input.bypassPermissions, specLocked: input.specLocked })
                  : ACP_TOOLS,
              },
            }),
            permissionDisposition: input.permissionDisposition,
            selfInvocation: { command: process.execPath },
            defaultModel: Effect.succeed(input.model || t3.ANTIGRAVITY_DEFAULT_MODEL),
            withProcess: (_stop: unknown, task: unknown) => task,
            onSessionStarted: (startResult: AnyRec) =>
              Effect.sync(() => {
                const modelsInfo = startResult?.sessionSetupResult?.models;
                if (Array.isArray(modelsInfo?.availableModels)) {
                  startedModels = modelsInfo.availableModels
                    .map((m: AnyRec) => (typeof m?.modelId === "string" ? m.modelId : ""))
                    .filter(Boolean);
                }
                if (
                  typeof modelsInfo?.currentModelId === "string" &&
                  modelsInfo.currentModelId &&
                  (!currentModel || (startedModels.length > 0 && !startedModels.includes(currentModel)))
                ) {
                  currentModel = modelsInfo.currentModelId;
                }
              }),
            makeRuntime: (rtInput: AnyRec) =>
              Effect.gen(function* () {
                const ctx = yield* Effect.context();
                const serviceMap = ctx?.mapUnsafe ?? ctx?.unsafeMap;
                const rawSpawner = serviceMap?.get("effect/process/ChildProcessSpawner");
                const childProcessSpawner = rawSpawner && input.onProcessPid
                  ? {
                      ...rawSpawner,
                      spawn: (cmd: unknown) =>
                        rawSpawner.spawn(cmd).pipe(
                          Effect.tap((procHandle: AnyRec) =>
                            Effect.sync(() => {
                              const pid = Number(procHandle?.pid);
                              if (Number.isSafeInteger(pid) && pid > 0) input.onProcessPid!(pid);
                            }),
                          ),
                        ),
                    }
                  : rawSpawner;
                const baseEnv: NodeJS.ProcessEnv = { ...signIn.env };
                for (const key of ["HOME", "USER", "PATH", "TMPDIR", "LANG", "SSH_CONNECTION"]) {
                  if (process.env[key]) baseEnv[key] = process.env[key];
                }
                const spawnInput = t3.buildAntigravityAcpSpawnInput({
                  installation: { executablePath: input.command },
                  profile: {
                    platform: process.platform,
                    geminiHome: input.acpHome,
                    acpDirectory: join(input.acpHome, "antigravity-acp"),
                    tempDirectory,
                    browserCommand: "",
                  },
                  cwd: typeof rtInput.cwd === "string" ? rtInput.cwd : input.cwd,
                  baseEnv,
                  auth: { authMethod: "oauth-personal" },
                  appDataDir: "antigravity-acp",
                  extraArgs: (input.addDirs ?? []).flatMap((dir) => ["--add-dir", dir]),
                  includeElectronRunAsNode: false,
                });
                const httpServers = Array.isArray(rtInput.httpMcpServers) ? rtInput.httpMcpServers : [];
                return yield* (t3.makeAntigravityAcpRuntime as AnyFn)({
                  ...rtInput,
                  childProcessSpawner,
                  // Always deliver our loopback HTTP UnifiedMcpAggregator server directly; never spawn acp-mcp-bridge.
                  acpMcpServers: [],
                  mcpServers: httpServers,
                  httpMcpServers: httpServers,
                  spawn: { ...spawnInput, shell: false },
                  runtimeVersion: "1.5.16",
                  authMethod: "oauth-personal",
                });
              }),
          });

          const scope = yield* Scope.make();
          sessionScope = scope;

          const session = yield* Scope.provide(scope)(
            adapter.openSession({
              providerSessionId: input.providerSessionId,
              threadId: input.threadId,
              runtimePolicy,
              modelSelection: initialModelSelection,
              ...(input.resume && input.initialNativeThreadId ? { initialNativeThreadId: input.initialNativeThreadId } : {}),
            }),
          );

          const fiber = yield* Effect.forkDetach(
            Stream.runForEach(session.events, (ev: T3ProviderEvent) =>
              Effect.sync(() => {
                if (ev.type === "provider_turn.updated" && typeof ev.providerTurn?.id === "string") {
                  lastProviderTurnId = ev.providerTurn.id;
                }
                input.onEvent(ev);
              }),
            ),
          );
          eventFiber = fiber;

          const providerThread = yield* session.ensureThread({ threadId: input.threadId });
          return { session, providerThread };
        }),
      );

      // CS-02: if runtime was disposed while session opened, tear down immediately.
      if (this.disposed) {
        await cleanupResources();
        throw new Error("T3BridgeRuntime is disposed.");
      }

      const nativeThreadId = String(opened.providerThread?.nativeThreadRef?.nativeId ?? "");
      if (!nativeThreadId) {
        await cleanupResources();
        throw new Error("ACP returned an invalid conversation identity.");
      }

      const handle: T3AntigravitySession = {
        nativeThreadId,
        providerThread: opened.providerThread,
        get models() { return startedModels; },
        get startedModel() { return currentModel; },
        async startTurn(turnInput) {
          if (closed) throw new Error("Antigravity session is closed.");
          currentModel = turnInput.model;
          const attachments = (turnInput.images ?? []).map((imgPath) => {
            const mimeType = imageMediaType(imgPath);
            if (!mimeType) throw new Error("Unsupported ACP image type.");
            return { id: randomUUID(), type: "image", mimeType, path: imgPath };
          });
          const selection = buildAntigravityModelSelection(
            safeInstanceId,
            turnInput.model,
            turnInput.effort,
            t3.ANTIGRAVITY_DEFAULT_MODEL,
          );
          const runId = `run-${randomUUID()}`;
          const rootNodeId = `node-${randomUUID()}`;
          lastProviderTurnId = null;
          const fallbackTurnId = `turn-${nativeThreadId}-${turnInput.providerTurnOrdinal}`;
          await managed.runPromise(
            opened.session.startTurn({
              threadId: input.threadId,
              providerThread: opened.providerThread,
              runId,
              rootNodeId,
              runOrdinal: turnInput.runOrdinal,
              providerTurnOrdinal: turnInput.providerTurnOrdinal,
              runtimePolicy,
              modelSelection: selection,
              message: {
                messageId: turnInput.messageId,
                text: turnInput.text,
                attachments,
                createdBy: "user",
                creationSource: "user",
              },
            }),
          );
          return {
            get providerTurnId() {
              return lastProviderTurnId ?? fallbackTurnId;
            },
          };
        },
        async applyModelSelection(target) {
          if (closed) return false;
          currentModel = target.model;
          return true;
        },
        async interruptTurn(providerTurnId, options) {
          if (closed) return;
          const effectiveTurnId = lastProviderTurnId ?? providerTurnId;
          await managed.runPromise(
            opened.session.interruptTurn({
              providerThread: opened.providerThread,
              providerTurnId: effectiveTurnId,
              ...(options?.requestRuntimeRestart ? { requestRuntimeRestart: true } : {}),
            }),
          ).catch(() => {});
        },
        async respondToRuntimeRequest(requestId, decision) {
          if (closed) return;
          await managed.runPromise(
            opened.session.respondToRuntimeRequest({ requestId, decision }),
          );
        },
        async close() {
          await cleanupResources();
        },
      };

      return this.trackSession(handle);
    } catch (err) {
      await cleanupResources();
      throw err;
    }
  }

  private trackSession(session: T3AntigravitySession): T3AntigravitySession {
    const wrapped: T3AntigravitySession = {
      get nativeThreadId() { return session.nativeThreadId; },
      get providerThread() { return session.providerThread; },
      get models() { return session.models; },
      get startedModel() { return session.startedModel; },
      startTurn: (input) => session.startTurn(input),
      ...(session.applyModelSelection ? { applyModelSelection: (target) => session.applyModelSelection!(target) } : {}),
      interruptTurn: (turnId, opts) => session.interruptTurn(turnId, opts),
      respondToRuntimeRequest: (reqId, dec) => session.respondToRuntimeRequest(reqId, dec),
      close: async () => {
        this.activeSessions.delete(wrapped);
        await session.close();
      },
    };
    this.activeSessions.add(wrapped);
    return wrapped;
  }

  dispose(): Promise<void> {
    this.disposed = true;
    return this.disposal ??= Promise.resolve().then(() => this.closeResources());
  }

  private async closeResources(): Promise<void> {
    const opening = [...this.openingCodex.values()];
    for (const abort of this.openingCodex.keys()) abort.abort();
    const sessions = [...this.activeSessions];
    this.activeSessions.clear();
    await Promise.allSettled([...opening, ...sessions.map((s) => s.close())]);
    const loadedPromise = this.loaded;
    this.loaded = null;
    if (loadedPromise) {
      try {
        const { managed } = await loadedPromise;
        await managed.dispose();
      } catch {
        // Ignore load/dispose errors during teardown.
      }
    }
  }
}
