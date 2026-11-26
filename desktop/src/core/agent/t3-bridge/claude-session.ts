import { randomUUID } from "node:crypto";
import type { ClaudeHostedTerminalDisposition, ClaudeSdkUserMessage } from "../../../../vendor/t3/t3-providers";
import { POLICY_INIT_TIMEOUT_MS } from "../head";
import type { ClaudeTransport } from "./claude-transport";
import type { T3ProvidersModule } from "./loader";

interface ClaudeSessionIdentity {
  readonly cwd: string;
  readonly nativeSessionId: string;
  readonly model: string;
  readonly resume: boolean;
  readonly onFrame: (message: unknown, terminal?: ClaudeHostedTerminalDisposition) => void;
}

interface NativeLaunch {
  readonly options: () => Record<string, unknown>;
  readonly ready: (statuses: unknown) => void;
  readonly admitTerminal?: (terminal: ClaudeHostedTerminalDisposition) => boolean;
  readonly prepareFrame: (message: unknown) => unknown;
  readonly streamEnded: (clean: boolean) => void;
}

export type T3ClaudeSessionInput = ClaudeSessionIdentity & (
  | { readonly messages: AsyncIterable<unknown>; readonly native?: undefined }
  | { readonly native: NativeLaunch }
);

type OfferPrompt = (message: ClaudeSdkUserMessage, steering: boolean) => void | Promise<void>;

export async function sendHostedClaudePrompt(transport: ClaudeTransport, adapter: NonNullable<ClaudeTransport["adapter"]>,
  message: ClaudeSdkUserMessage, deliverable: () => boolean, current: () => boolean,
  offer: (message: ClaudeSdkUserMessage) => void) {
  while (true) {
    const boundary = transport.resultBoundary;
    let offered = false;
    try {
      if (boundary) await boundary.projected;
      if (!deliverable() || !current()) return;
      if (boundary !== transport.resultBoundary) continue;
      await adapter.session.send(message, async (prompt, steering) => {
        // The adapter may hold its frame lock. Wait for MCP binding at the live result boundary.
        let currentBoundary: ClaudeTransport["resultBoundary"];
        do {
          currentBoundary = transport.resultBoundary;
          if (!current()) throw new Error("Claude transport retired.");
          if (steering && currentBoundary !== boundary) throw new Error("Claude steer crossed a result.");
          if (currentBoundary && currentBoundary !== boundary) await currentBoundary.bound;
        } while (currentBoundary !== transport.resultBoundary);
        if (!current()) throw new Error("Claude transport retired.");
        adapter.started = true;
        offer(prompt);
        offered = true;
      });
      return;
    } catch (error) {
      if (!current()) {
        if (!offered) deliverable();
        return;
      }
      // Re-enter with the same UUID only if the result won and nothing was offered.
      if (offered || boundary === transport.resultBoundary) throw error;
    }
  }
}

interface NativeClaudeQuery {
  readonly messages: unknown;
  readonly offer: (message: ClaudeSdkUserMessage, queued?: () => void) => unknown;
  readonly finishInput: unknown;
  readonly close: unknown;
  readonly renameSession: (title: string) => unknown;
  readonly interrupt: unknown;
  readonly mcpServerStatus: unknown;
  readonly setModel: (model: string) => unknown;
  readonly applyFlagSettings: (settings: Record<string, unknown>) => unknown;
  readonly backgroundTasks: (toolUseId: string) => unknown;
}

interface NativeClaudeControls {
  finishInput(): Promise<void>;
  interrupt(): Promise<void>;
  setModel(model?: string): Promise<void>;
  applyFlagSettings(settings: Record<string, unknown>): Promise<void>;
  backgroundTasks(toolUseId: string): Promise<boolean>;
}

export interface T3ClaudeSession {
  readonly send: (message: ClaudeSdkUserMessage, offer: OfferPrompt, onQueued?: () => void) => Promise<void>;
  readonly close: () => Promise<void>;
  readonly native?: NativeClaudeControls;
}

// Effect values stay inside the dynamically loaded, bundled runtime boundary.
type Services = Record<string, any>;

export async function openClaudeSession(
  t3: T3ProvidersModule,
  run: (effect: unknown, options?: { signal: AbortSignal }) => Promise<any>,
  attachmentsDir: string,
  input: T3ClaudeSessionInput,
): Promise<T3ClaudeSession> {
  const Effect = t3.Effect as Services;
  const Exit = t3.Exit as Services;
  const Scope = t3.Scope as Services;
  const Stream = t3.Stream as Services;
  const instanceId = t3.CLAUDE_DEFAULT_INSTANCE_ID;
  const threadId = randomUUID();
  const modelSelection = { instanceId, model: input.model };
  const runtimePolicy = (t3.ProviderAdapter as Services).ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "approval-required", interactionMode: "default", cwd: input.cwd,
  });
  let prompt: { message: ClaudeSdkUserMessage; offer: OfferPrompt; steering: boolean; onQueued?: () => void } | undefined;
  let turnId: string | null = null;
  let runId: string | undefined;
  let attemptId: string | undefined;
  let frameObserved = false;
  let ordinal = 0;
  const native = input.native;
  const admitTerminal = native?.admitTerminal;
  const abort = new AbortController();
  let opening = false;
  let active: NativeClaudeQuery | undefined;
  let queryClose: Promise<void> | undefined;
  let sending: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const closeQuery = (query: NativeClaudeQuery) => queryClose ??= run(query.close);
  const scope = await run(Scope.make());
  const close = () => {
    abort.abort();
    return closing ??= (async () => {
      if (native && sending) await sending.catch(() => {});
      try {
        if (active) await closeQuery(active);
      } finally {
        await run(Scope.close(scope, Exit.void));
      }
    })();
  };
  async function control<T>(op: (query: NativeClaudeQuery) => unknown): Promise<T> {
    return run(Effect.suspend(() => {
      if (abort.signal.aborted || !active || queryClose) throw new Error("Claude query is closed.");
      return op(active);
    }));
  }
  try {
    const { session, providerThread, appThread } = await run(Effect.gen(function* () {
      const fs = yield* (t3.FileSystem as Services).FileSystem;
      const path = yield* (t3.Path as Services).Path;
      const random = yield* (t3.SecureRandom as Services).SecureRandom;
      const idAllocator = yield* (t3.IdAllocator as Services).IdAllocatorV2;
      const now = yield* (t3.DateTime as Services).now;
      let attached = false;
      const unsupported = () => Effect.fail(new Error("Claude operation is owned by the host transport."));
      const hostedQuery = input.native ? undefined : {
        messages: Stream.fromAsyncIterable(input.messages, (cause: unknown) => cause),
        offer: (message: ClaudeSdkUserMessage, queued?: () => void) => Effect.tryPromise({
          try: async () => {
            if (!prompt || prompt.message !== message) throw new Error("Missing hosted Claude operation.");
            await prompt.offer(message, prompt.steering);
            queued?.();
          },
          catch: (cause: unknown) => cause,
        }),
        // The host already applied the SDK launch, title and permission settings and owns process exit.
        renameSession: () => Effect.void,
        mcpServerStatus: Effect.succeed([]),
        finishInput: unsupported(),
        close: Effect.void,
        stopTask: unsupported,
        interrupt: unsupported(),
        setModel: unsupported,
        setPermissionMode: unsupported,
        applyFlagSettings: unsupported,
        readMcpResource: unsupported,
        mcpAuthenticate: unsupported,
        mcpSubmitOAuthCallbackUrl: unsupported,
        reconnectMcpServer: unsupported,
        callMcpTool: unsupported,
        listPermissionRules: unsupported(),
        backgroundTasks: unsupported,
      };
      let queryRunner;
      if (native) {
        const Layer = t3.Layer as Services;
        const runner = (yield* Effect.provide(
          t3.ClaudeAgentSdkQueryRunner,
          Layer.provide(t3.layerClaudeQueryRunner, t3.layerClaudePortDiscovery),
        )) as { open(options: Record<string, unknown>): unknown };
        queryRunner = {
          ...runner,
          allocateSessionId: Effect.succeed(input.nativeSessionId),
          open: (request: Record<string, unknown>) => Effect.uninterruptibleMask((restore: (effect: unknown) => any) =>
            Effect.gen(function* () {
              abort.signal.throwIfAborted();
              if (opening) throw new Error("Claude query generation was already opened.");
              opening = true;
              // The adapter chooses when to open. The host launch policy supplies the exact options
              // and the real runner creates the query, registers its servers and owns the prompt queue.
              const query = (yield* restore(Effect.timeout(
                runner.open({ ...request, options: native.options() }), POLICY_INIT_TIMEOUT_MS,
              ))) as NativeClaudeQuery;
              active = query;
              const statuses: unknown = yield* restore(Effect.timeout(query.mcpServerStatus, POLICY_INIT_TIMEOUT_MS));
              abort.signal.throwIfAborted();
              native.ready(statuses);
              return {
                ...query,
                messages: Stream.onExit(
                  Stream.filter(Stream.map(query.messages, native.prepareFrame), (message: unknown) => message !== undefined),
                  (exit: unknown) => Effect.sync(() => native.streamEnded(Exit.isSuccess(exit))),
                ),
                close: Effect.promise(() => closeQuery(query)),
                // The projected thread uses an empty placeholder title. Preserve the native title on resume.
                renameSession: (title: string) => title === "" ? Effect.void : query.renameSession(title),
                offer: (message: ClaudeSdkUserMessage, queued?: () => void) => Effect.suspend(() => {
                  abort.signal.throwIfAborted();
                  if (queryClose || prompt?.message !== message) throw new Error("Claude prompt lost its query.");
                  const { offer, steering, onQueued } = prompt;
                  offer(message, steering);
                  return query.offer(message, onQueued ? () => {
                    try { queued?.(); } finally { onQueued(); }
                  } : queued);
                }),
              };
            }),
          ),
        };
      } else {
        queryRunner = {
          allocateSessionId: Effect.succeed(input.nativeSessionId),
          open: () => Effect.sync(() => {
            if (attached) throw new Error("Claude host transport was already attached.");
            attached = true;
            return hostedQuery;
          }),
          forkSession: unsupported,
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        };
      }
      const adapter = yield* t3.makeClaudeAdapterV2({
        instanceId,
        settings: (t3.Schema as Services).decodeSync(t3.ClaudeSettings)({}),
        environment: {},
        attachmentsDir,
        fileSystem: fs,
        path, random, idAllocator,
        disableDefaultInstructions: true,
        queryRunner,
        hostedPrompt: id => {
          if (prompt?.message.uuid !== id) throw new Error("Missing hosted Claude prompt.");
          return prompt.message;
        },
        ...(admitTerminal ? { admitHostedTerminal: (terminal: ClaudeHostedTerminalDisposition) =>
          (!("attemptId" in terminal) || terminal.attemptId === attemptId) && !abort.signal.aborted && admitTerminal(terminal)
        } : {}),
        onHostedFrame: (message, activeId, terminal: ClaudeHostedTerminalDisposition | undefined) => {
          frameObserved = true;
          turnId = activeId;
          input.onFrame(message, terminal);
        },
      }) as any;
      const session = yield* Scope.provide(scope)(adapter.openSession({
        threadId, providerSessionId: randomUUID(), modelSelection, runtimePolicy,
        ...(input.resume ? { initialNativeThreadId: input.nativeSessionId } : {}),
      }));
      // The adapter publishes the turn ID before the first wire frame. Drain its event queue
      // while using the host projection for the existing Head and Worker interfaces.
      yield* Scope.provide(scope)(Effect.forkScoped(Stream.runForEach(session.events, (event: Services) =>
        Effect.sync(() => {
          if (!frameObserved && event.type === "provider_turn.updated"
            && event.providerTurn?.runId === runId && event.providerTurn?.status === "running") {
            turnId = event.providerTurn.id;
          }
        }),
      )));
      const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
      const appThread = {
        id: threadId, projectId: threadId, title: "",
        providerInstanceId: instanceId, modelSelection, runtimeMode: "approval-required",
        interactionMode: "default", branch: null, worktreePath: null, activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null, createdBy: "user", creationSource: "server", createdAt: now, updatedAt: now,
        archivedAt: null, settledOverride: null, settledAt: null, lastVisitedAt: null, deletedAt: null,
      };
      return { session, providerThread, appThread };
    }));
    return {
      async send(message, offer, onQueued) {
        if (abort.signal.aborted || prompt) throw new Error("Claude host transport is unavailable.");
        const target = turnId && runId ? { turnId, runId } : undefined;
        prompt = { message, offer, steering: !!target, onQueued };
        const turnMessage = { messageId: message.uuid, text: "", attachments: [], createdBy: "user", creationSource: "server" };
        try {
          if (target) {
            sending = run(session.steerTurn({
              threadId, runId: target.runId, providerThread, providerTurnId: target.turnId, message: turnMessage,
            }), native ? { signal: abort.signal } : undefined);
            await sending;
            return;
          }
          runId = randomUUID();
          attemptId = randomUUID();
          frameObserved = false;
          ordinal++;
          sending = run(session.startTurn({
            appThread, threadId, providerThread, runId, rootNodeId: randomUUID(),
            runOrdinal: ordinal, providerTurnOrdinal: ordinal, attemptId,
            nativeThreadHasTurns: input.resume || ordinal > 1,
            runtimePolicy, modelSelection, message: turnMessage,
          }), native ? { signal: abort.signal } : undefined);
          await sending;
        } finally {
          sending = undefined;
          prompt = undefined;
        }
      },
      close,
      ...(native ? { native: {
        finishInput: async () => {
          // An offer that already crossed the authority check must reach the queue before EOF.
          await sending?.catch(() => {});
          await control<void>(query => query.finishInput);
        },
        interrupt: () => control<void>(query => query.interrupt),
        setModel: (model?: string) => model === undefined
          ? Promise.reject(new Error("The native runner requires a model ID."))
          : control<void>(query => query.setModel(model)),
        applyFlagSettings: (settings: Record<string, unknown>) => control<void>(query => query.applyFlagSettings(settings)),
        backgroundTasks: (id: string) => control<boolean>(query => query.backgroundTasks(id)),
      } } : {}),
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
