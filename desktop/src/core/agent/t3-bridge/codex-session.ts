import { randomUUID } from "node:crypto";
import { groupAlive } from "../../process/kill-tree";
import { codexAutoRiskConfig } from "../auto-risk-policy";
import type { CodexCommandApproval } from "../codex-approval-policy";
import { codexRestartEvidence, type CodexRestartEvidence } from "../codex-restart-evidence";
import { COORDINATOR_CONFIG, writableRootsConfig } from "../codex-types";
import type { RegisteredMcpSession } from "../mcp-aggregator";
import type { T3ProviderEvent } from "./agy-events";
import type { T3ProvidersModule } from "./loader";

export interface T3CodexSessionInput {
  readonly command: string;
  readonly prefixArgs?: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly codexHome: string;
  readonly model: string;
  readonly instructions: string;
  readonly resumeNativeThreadId?: string;
  readonly policy?: { readonly scope: "head" | "worker"; readonly autoMode: boolean; readonly bypassPermissions: boolean; readonly writableRoots?: readonly string[] };
  readonly workerCurrent?: () => boolean;
  readonly workerCommandApproval?: (request: Readonly<CodexCommandApproval>) => "accept" | "decline" | undefined;
  readonly mcpSession: Pick<RegisteredMcpSession, "url" | "token" | "scope" | "revoke">;
  readonly onEvent: (event: T3ProviderEvent) => void;
  readonly onProcessPid?: (pid: number) => void;
  readonly onTransportFailure?: (reason: string) => void;
}

export interface T3CodexSession {
  readonly nativeThreadId: string;
  readonly startTurn: (text: string, messageId: string) => Promise<void>;
  readonly steer: (text: string, messageId: string) => Promise<boolean>;
  readonly interrupt: () => Promise<boolean>;
  /** Acknowledges the local decision. A later loss of authority can still make the writer send a decline. */
  readonly answer: (requestId: string, allow: boolean) => Promise<boolean>;
  readonly verifyRestart: (nativeTurnId: string) => Promise<CodexRestartEvidence>;
  readonly close: () => Promise<void>;
}

interface ActiveTurn {
  readonly ordinal: number;
  readonly runId: string;
  readonly attemptId: string;
  readonly ready: Promise<void>;
  readonly readyResolve: () => void;
  readonly approvals: Map<string, T3ProviderEvent | null>;
  id?: string;
  nativeId?: string;
  stopping?: Promise<boolean>;
}

const APPROVAL_KINDS = new Set(["command", "file-change", "file-read", "permission"]);
const COMMAND_APPROVAL = "item/commandExecution/requestApproval";

interface NativeRequest {
  readonly method: string;
  readonly params?: unknown;
}

type NativeWrite =
  | { readonly kind: "request"; readonly method: string; readonly params: unknown; readonly cleanup: boolean }
  | { readonly kind: "notification" }
  | { readonly kind: "response"; readonly request: NativeRequest | undefined };

function approvalDenial(method: string) {
  if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
  if (method === COMMAND_APPROVAL || method === "item/fileChange/requestApproval") return { decision: "decline" };
  return undefined;
}

class CodexWorkerAuthorityError extends Error {
  constructor() {
    super("Codex worker run is no longer active.");
  }
}

function nativeSteerRefused(error: unknown): boolean {
  if ((error as { cause?: unknown } | undefined)?.cause instanceof CodexWorkerAuthorityError) return true;
  const refused = error as { _tag?: string; cause?: { _tag?: string; method?: string; operation?: string } } | undefined;
  return refused?._tag === "ProviderAdapterSteerRunError"
    && refused.cause?._tag === "CodexAppServerRequestError"
    && refused.cause.method === "turn/steer"
    && (refused.cause.operation === "receive-response" || refused.cause.operation === "authorize-write");
}

// The bundled Effect services must stay behind the Promise-based runtime boundary.
type Services = Record<string, any>;

export async function openCodexSession(
  t3: T3ProvidersModule,
  run: (effect: unknown, options?: { signal: AbortSignal }) => Promise<any>,
  input: T3CodexSessionInput,
  signal: AbortSignal,
): Promise<T3CodexSession> {
  const Effect = t3.Effect as Services;
  const Exit = t3.Exit as Services;
  const Layer = t3.Layer as Services;
  const Scope = t3.Scope as Services;
  const Stream = t3.Stream as Services;
  const instanceId = t3.CODEX_DEFAULT_INSTANCE_ID;
  const threadId = randomUUID();
  const modelSelection = { instanceId, model: input.model };
  const policy = input.policy;
  const worker = policy?.scope === "worker";
  function hasWorkerAuthority() {
    try {
      return !worker || input.workerCurrent?.() === true;
    } catch {
      return false;
    }
  }
  const runtimeMode = policy === undefined ? "approval-required"
    : policy.bypassPermissions ? "full-access" : policy.autoMode ? "auto" : "auto-accept-edits";
  const approvalPolicy = !policy ? "untrusted" : policy.bypassPermissions ? "never" : "on-request";
  const approvalsReviewer = policy?.autoMode && !policy.bypassPermissions ? "auto_review" : "user";
  const sandbox = !policy ? "read-only" : policy.bypassPermissions ? "danger-full-access" : "workspace-write";
  const runtimePolicy = (t3.ProviderAdapter as Services).ProviderAdapterV2RuntimePolicy.make({
    runtimeMode, interactionMode: "default", cwd: input.cwd,
    ...(policy?.bypassPermissions ? { approvalPolicy: "never" } : {}),
    ...(policy?.writableRoots?.length ? { workspace: { folders: [], extraRoots: [...policy.writableRoots] } } : {}),
  });
  const threadConfig = {
    ...(policy?.scope === "worker" ? { "features.multi_agent": false, "agents.enabled": false } : COORDINATOR_CONFIG),
    ...writableRootsConfig(policy?.writableRoots),
    ...(policy ? {
      approval_policy: policy.bypassPermissions ? "never" : "on-request",
      approvals_reviewer: policy.autoMode && !policy.bypassPermissions ? "auto_review" : "user",
      sandbox_mode: policy.bypassPermissions ? "danger-full-access" : "workspace-write",
      ...codexAutoRiskConfig(policy.autoMode, policy.bypassPermissions),
    } : {}),
  };
  let scope: unknown;
  let pid: number | undefined;
  let nativeThreadId: string | undefined;
  let active: ActiveTurn | undefined;
  let closing: Promise<void> | undefined;
  const close = () => {
    if (closing) return closing;
    const turn = active;
    active = undefined;
    closing = Promise.resolve().then(async () => {
      try { await input.mcpSession.revoke(); }
      finally { if (scope) await run(Scope.close(scope, Exit.void)); }
      if (pid && groupAlive(pid)) throw new Error("Codex process cleanup could not be confirmed.");
    });
    if (turn) {
      turn.readyResolve();
      cancelApprovals(turn);
    }
    return closing;
  };
  let retired = false;
  function cancelApprovals(turn: ActiveTurn) {
    for (const [requestId, event] of turn.approvals) {
      if (!event) continue;
      turn.approvals.set(requestId, null);
      input.onEvent({ ...event, runtimeRequest: { ...event.runtimeRequest, status: "cancelled" } });
    }
  }
  function transportFailed(providerThreadId: string) {
    if (closing || retired) return;
    retired = true;
    const turn = active;
    const reason = "Codex app-server connection ended.";
    const closed = close();
    if (turn) {
      input.onEvent({
        type: "turn.terminal", driver: "codex", providerThreadId, providerTurnId: turn.id, runOrdinal: turn.ordinal,
        status: "failed", failure: { message: reason }, threadDisposition: "retired",
      });
    }
    void closed.then(
      () => input.onTransportFailure?.(reason),
      () => input.onTransportFailure?.("Codex app-server connection ended and process cleanup could not be confirmed."),
    );
  }
  function providerEvent(event: T3ProviderEvent, providerThreadId: string | undefined) {
    if (closing) return;
    if (active && event.type === "provider_turn.updated" && event.providerTurn?.runAttemptId === active.attemptId) {
      active.id = event.providerTurn.id;
      const ref = event.providerTurn.nativeTurnRef as { nativeId?: string } | undefined;
      active.nativeId = ref?.nativeId;
      active.readyResolve();
    }
    if (active && event.type === "runtime_request.updated" && event.runtimeRequest?.providerTurnId === active.id) {
      const request = event.runtimeRequest;
      if (request?.id && request.status === "pending" && request.kind && APPROVAL_KINDS.has(request.kind)) {
        if (!active.approvals.has(request.id)) active.approvals.set(request.id, event);
      }
    }
    if (active && event.type === "turn.terminal" && event.providerThreadId === providerThreadId && event.runOrdinal === active.ordinal) {
      const turn = active;
      active = undefined;
      turn.readyResolve();
      cancelApprovals(turn);
    }
    input.onEvent(event);
  }
  try {
    if (input.mcpSession.scope !== (policy?.scope ?? "head")) throw new Error("Codex MCP scope does not match the session.");
    if (!hasWorkerAuthority()) throw new CodexWorkerAuthorityError();
    scope = await run(Scope.make());
    const { session, providerThread, appThread } = await run(Effect.gen(function* () {
      const mcpSessions = yield* (t3.McpProviderSessions as Services).McpProviderSessions;
      const { paths } = yield* (t3.ProviderHost as Services).ProviderHost;
      const providerSessionId = randomUUID();
      yield* Scope.addFinalizer(scope, mcpSessions.clear(threadId));
      yield* mcpSessions.set({
        endpoint: input.mcpSession.url, authorizationHeader: `Bearer ${input.mcpSession.token}`,
        serverName: "botling", environmentId: "botling", threadId,
        providerSessionId, providerInstanceId: instanceId, browserToolsAvailable: false,
      });
      const context = yield* Effect.context();
      const spawner = (context.mapUnsafe ?? context.unsafeMap)?.get("effect/process/ChildProcessSpawner");
      if (!spawner) return yield* Effect.fail(new Error("Codex process spawner is unavailable."));
      const clientFactory = {
        open: () => Effect.gen(function* () {
          const command = yield* (t3.makeCodexAppServerSpawnCommand as Services["makeSpawnCommand"])({
            command: input.command, args: [...(input.prefixArgs ?? []), "app-server"],
            cwd: input.cwd, env: { ...input.environment, CODEX_HOME: input.codexHome }, extendEnv: false, threadId,
          });
          const handle = yield* spawner.spawn(command);
          pid = Number(handle.pid);
          if (Number.isSafeInteger(pid) && pid > 0) input.onProcessPid?.(pid);
          const decide = worker ? input.workerCommandApproval : undefined;
          const automaticApprovals = new WeakMap<NativeRequest, CodexCommandApproval>();
          const isCurrentApproval = (request: CodexCommandApproval, turn: ActiveTurn | undefined) =>
            !closing && active === turn && !!nativeThreadId && request.threadId === nativeThreadId
            && !!turn?.nativeId && request.turnId === turn.nativeId && !turn.stopping && hasWorkerAuthority();
          const writePolicy = worker ? {
            isAllowed(frame: NativeWrite) {
              if (closing) return false;
              if (frame.kind === "request") {
                const params = frame.params as { threadId?: unknown; status?: unknown; objective?: unknown; tokenBudget?: unknown } | undefined;
                const ownedThread = !!nativeThreadId && params?.threadId === nativeThreadId;
                if (ownedThread && frame.method === "turn/interrupt") return true;
                if (ownedThread && frame.cleanup && frame.method === "thread/goal/set"
                  && params?.status === "paused" && params.objective === undefined && params.tokenBudget === undefined) return true;
              }
              if (!hasWorkerAuthority()) return false;
              if (frame.kind !== "response" || !frame.request || !approvalDenial(frame.request.method)) return true;
              const request = frame.request.params as CodexCommandApproval | null | undefined;
              if (!request || !isCurrentApproval(request, active)) return false;
              const automatic = automaticApprovals.get(frame.request);
              return !automatic || decide?.(automatic) === "accept";
            },
            rejectedResponse(request: NativeRequest) { return approvalDenial(request.method); },
          } : undefined;
          const layer = yield* Layer.build((t3.CodexClient as Services).layerChildProcess(handle, { writePolicy }));
          const client = yield* Effect.service((t3.CodexClient as Services).CodexAppServerClient).pipe(Effect.provide(layer));
          const launchPosture = { approvalPolicy, approvalsReviewer, sandbox };
          const confirmed = (result: { approvalPolicy?: unknown; approvalsReviewer?: unknown; sandbox?: { type?: unknown } } | null) => {
            const sandboxType = policy?.bypassPermissions ? "dangerFullAccess" : policy ? "workspaceWrite" : "readOnly";
            if (result?.approvalPolicy !== approvalPolicy || result.approvalsReviewer !== approvalsReviewer || result.sandbox?.type !== sandboxType) {
              return Effect.fail(new Error("Codex did not confirm the requested thread permissions."));
            }
            return Effect.succeed(result);
          };
          return {
            ...client,
            request(method: string, params: Record<string, unknown>, requestOptions?: { cleanup?: boolean }) {
              if (method === "thread/start") {
                return Effect.suspend(() => hasWorkerAuthority()
                  ? client.request(method, { ...params, ...launchPosture }).pipe(Effect.flatMap(confirmed))
                  : Effect.fail(new CodexWorkerAuthorityError()));
              }
              if (worker && (method === "turn/start" || method === "turn/steer")) {
                return Effect.suspend(() => hasWorkerAuthority()
                  ? client.request(method, params)
                  : Effect.fail(new CodexWorkerAuthorityError()));
              }
              return client.request(method, params, requestOptions);
            },
            raw: {
              ...client.raw,
              request(method: string, params: Record<string, unknown>) {
                return method === "thread/resume"
                  ? Effect.suspend(() => hasWorkerAuthority()
                    ? client.raw.request(method, { ...params, ...launchPosture }).pipe(Effect.flatMap(confirmed))
                    : Effect.fail(new CodexWorkerAuthorityError()))
                  : client.raw.request(method, params);
              },
            },
            handleServerRequest(method: string, handleRequest: (payload: unknown) => any) {
              const declined = approvalDenial(method);
              if (!declined) return client.handleServerRequest(method, handleRequest);
              return client.handleServerRequest(method, (request: CodexCommandApproval, rawRequest: NativeRequest) => Effect.suspend(() => {
                const turn = active;
                if (!isCurrentApproval(request, turn)) return Effect.succeed(declined);
                try {
                  const decision = method === COMMAND_APPROVAL ? decide?.(request) : undefined;
                  if (decision === "accept") automaticApprovals.set(rawRequest, request);
                  const response = decision === undefined ? handleRequest(request) : Effect.succeed({ decision });
                  // The native handler can wait for a human decision while the Worker run is replaced.
                  return response.pipe(Effect.map((result: unknown) => isCurrentApproval(request, turn) ? result : declined));
                } catch {
                  return Effect.succeed(declined);
                }
              }));
            },
          };
        }),
      };
      const idAllocator = yield* (t3.IdAllocator as Services).IdAllocatorV2;
      const adapter = yield* t3.makeCodexAdapterV2({
        instanceId,
        settings: (t3.Schema as Services).decodeSync(t3.CodexSettings)({ binaryPath: input.command, homePath: input.codexHome }),
        environment: input.environment,
        clientFactory,
        digest: yield* (t3.Digest as Services).Digest,
        fileSystem: yield* (t3.FileSystem as Services).FileSystem,
        idAllocator,
        serverConfig: paths,
        disableDefaultInstructions: true,
        developerInstructions: input.instructions,
        mcpServerName: "botling",
        disableCodexDirectMcp: true,
        extraThreadConfig: threadConfig,
      }) as any;
      const session = yield* Scope.provide(scope)(adapter.openSession({
        threadId, providerSessionId, modelSelection, runtimePolicy,
      }));
      const now = yield* (t3.DateTime as Services).now;
      const existing = input.resumeNativeThreadId;
      const providerThread = existing === undefined
        ? yield* session.ensureThread({ threadId, modelSelection, runtimePolicy })
        : yield* session.resumeThread({
          threadId, modelSelection, runtimePolicy,
          providerThread: {
            id: idAllocator.derive.providerThread({ driver: "codex", nativeThreadId: existing }),
            driver: "codex", providerInstanceId: instanceId, providerSessionId, appThreadId: threadId, ownerNodeId: null,
            nativeThreadRef: { driver: "codex", nativeId: existing, strength: "strong" },
            nativeConversationHeadRef: null, status: "idle", firstRunOrdinal: null, lastRunOrdinal: null,
            handoffIds: [], forkedFrom: null, createdAt: now, updatedAt: now,
          },
        });
      const watch = Stream.runForEach(session.events, (event: T3ProviderEvent) =>
        Effect.sync(() => providerEvent(event, providerThread.id)));
      yield* Scope.provide(scope)(Effect.forkScoped(watch.pipe(
        Effect.andThen(Effect.sync(() => transportFailed(providerThread.id))),
        Effect.catchCause(() => Effect.sync(() => transportFailed(providerThread.id))),
      )));
      const appThread = {
        id: threadId, projectId: threadId, title: "",
        providerInstanceId: instanceId, modelSelection, runtimeMode,
        interactionMode: "default", branch: null, worktreePath: null, activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null, createdBy: "user", creationSource: "server", createdAt: now, updatedAt: now,
        archivedAt: null, settledOverride: null, settledAt: null, lastVisitedAt: null, deletedAt: null,
      };
      return { session, providerThread, appThread };
    }), { signal });
    nativeThreadId = providerThread.nativeThreadRef?.nativeId;
    if (typeof nativeThreadId !== "string" || !nativeThreadId) throw new Error("Codex returned an invalid thread identity.");
    if (input.resumeNativeThreadId !== undefined && input.resumeNativeThreadId !== nativeThreadId) {
      throw new Error("Codex resumed a different thread.");
    }
    const confirmedThreadId = nativeThreadId;
    let ordinal = 0;
    const message = (text: string, messageId: string) => ({ messageId, text, attachments: [], createdBy: "user", creationSource: "server" });
    return {
      nativeThreadId: confirmedThreadId,
      async startTurn(text, messageId) {
        if (closing) throw new Error("Codex transport is closed.");
        if (!hasWorkerAuthority()) throw new CodexWorkerAuthorityError();
        if (active) throw new Error("Codex already has an active turn.");
        let readyResolve!: () => void;
        const ready = new Promise<void>(resolve => { readyResolve = resolve; });
        const turn: ActiveTurn = {
          ordinal: ++ordinal, runId: randomUUID(), attemptId: randomUUID(),
          ready, readyResolve, approvals: new Map(),
        };
        active = turn;
        try {
          await run(Effect.suspend(() => closing || active !== turn || !hasWorkerAuthority()
            ? Effect.fail(new CodexWorkerAuthorityError()) : session.startTurn({
            appThread, threadId, providerThread, runId: turn.runId, rootNodeId: randomUUID(),
            runOrdinal: turn.ordinal, providerTurnOrdinal: turn.ordinal, attemptId: turn.attemptId,
            nativeThreadHasTurns: input.resumeNativeThreadId !== undefined || turn.ordinal > 1,
            runtimePolicy, modelSelection, message: message(text, messageId),
          })));
        } catch (error) {
          turn.readyResolve();
          if (active === turn) active = undefined;
          throw error;
        }
      },
      async steer(text, messageId) {
        const turn = active;
        if (!turn || !hasWorkerAuthority()) return false;
        await turn.ready;
        return run(Effect.suspend(() => {
          if (closing || active !== turn || !turn.id || turn.stopping || !hasWorkerAuthority()) return Effect.succeed(false);
          return session.steerTurn({ threadId, providerThread, providerTurnId: turn.id, runId: turn.runId, message: message(text, messageId) })
            .pipe(Effect.as(true), Effect.catch((error: unknown) => nativeSteerRefused(error) ? Effect.succeed(false) : Effect.fail(error)));
        }));
      },
      interrupt() {
        const turn = active;
        if (!turn) return Promise.resolve(false);
        return turn.stopping ??= turn.ready.then(() => run(Effect.gen(function* () {
          if (closing || active !== turn || !turn.id) return false;
          const requestIds = [...turn.approvals].filter(([, event]) => event).map(([requestId]) => requestId);
          cancelApprovals(turn);
          for (const requestId of requestIds) {
            if (closing || active !== turn) return false;
            yield* session.respondToRuntimeRequest({ requestId, decision: "decline" }).pipe(Effect.ignore);
          }
          if (closing || active !== turn) return false;
          yield* session.interruptTurn({ providerThread, providerTurnId: turn.id });
          return true;
        })));
      },
      answer(requestId, allow) {
        const turn = active;
        return run(Effect.suspend(() => {
          if (closing || !turn || active !== turn || turn.stopping || !turn.approvals.get(requestId)) return Effect.succeed(false);
          turn.approvals.set(requestId, null);
          const authorized = hasWorkerAuthority();
          return session.respondToRuntimeRequest({ requestId, decision: allow && authorized ? "accept" : "decline" })
            .pipe(Effect.map(() => authorized && hasWorkerAuthority()));
        }));
      },
      async verifyRestart(nativeTurnId) {
        if (closing || active || input.resumeNativeThreadId === undefined) return { state: "unconfirmed" };
        const observedOrdinal = ordinal;
        try {
          const snapshot = await run(session.readThreadSnapshot({ providerThread }));
          if (closing || ordinal !== observedOrdinal || snapshot.providerThread?.nativeThreadRef?.nativeId !== confirmedThreadId) {
            return { state: "unconfirmed" };
          }
          return codexRestartEvidence(snapshot.providerPayload, confirmedThreadId, nativeTurnId);
        } catch {
          return { state: "unconfirmed" };
        }
      },
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
