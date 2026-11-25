import { randomUUID } from "node:crypto";
import type { ClaudeSdkUserMessage } from "../../../../vendor/t3/t3-providers";
import type { T3ProvidersModule } from "./loader";

export interface T3ClaudeSessionInput {
  readonly cwd: string;
  readonly nativeSessionId: string;
  readonly model: string;
  readonly resume: boolean;
  readonly messages: AsyncIterable<unknown>;
  readonly onFrame: (message: unknown) => void;
}

type OfferPrompt = (message: ClaudeSdkUserMessage, steering: boolean) => Promise<void>;

export interface T3ClaudeSession {
  readonly send: (message: ClaudeSdkUserMessage, offer: OfferPrompt) => Promise<void>;
  readonly close: () => Promise<void>;
}

// Effect values stay inside the dynamically loaded, bundled runtime boundary.
type Services = Record<string, any>;

export async function openClaudeSession(
  t3: T3ProvidersModule,
  run: (effect: unknown) => Promise<any>,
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
  let prompt: { message: ClaudeSdkUserMessage; offer: OfferPrompt; steering: boolean } | undefined;
  let turnId: string | null = null;
  let runId: string | undefined;
  let frameObserved = false;
  let ordinal = 0;
  let closed = false;
  const scope = await run(Scope.make());
  const close = async () => {
    if (closed) return;
    closed = true;
    await run(Scope.close(scope, Exit.void));
  };
  try {
    const { session, providerThread, appThread } = await run(Effect.gen(function* () {
      const fs = yield* (t3.FileSystem as Services).FileSystem;
      const path = yield* (t3.Path as Services).Path;
      const random = yield* (t3.SecureRandom as Services).SecureRandom;
      const idAllocator = yield* (t3.IdAllocator as Services).IdAllocatorV2;
      const now = yield* (t3.DateTime as Services).now;
      let attached = false;
      const unsupported = () => Effect.fail(new Error("Claude operation is owned by the host transport."));
      const query = {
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
      const adapter = yield* t3.makeClaudeAdapterV2({
        instanceId,
        settings: (t3.Schema as Services).decodeSync(t3.ClaudeSettings)({}),
        environment: {},
        attachmentsDir,
        fileSystem: fs,
        path, random, idAllocator,
        disableDefaultInstructions: true,
        queryRunner: {
          allocateSessionId: Effect.succeed(input.nativeSessionId),
          open: () => Effect.sync(() => {
            if (attached) throw new Error("Claude host transport was already attached.");
            attached = true;
            return query;
          }),
          forkSession: unsupported,
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
        hostedPrompt: id => {
          if (prompt?.message.uuid !== id) throw new Error("Missing hosted Claude prompt.");
          return prompt.message;
        },
        onHostedFrame: (message, activeId) => {
          frameObserved = true;
          turnId = activeId;
          input.onFrame(message);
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
      async send(message, offer) {
        if (closed || prompt) throw new Error("Claude host transport is unavailable.");
        const target = turnId && runId ? { turnId, runId } : undefined;
        prompt = { message, offer, steering: !!target };
        const turnMessage = { messageId: message.uuid, text: "", attachments: [], createdBy: "user", creationSource: "server" };
        try {
          if (target) {
            await run(session.steerTurn({ threadId, runId: target.runId, providerThread, providerTurnId: target.turnId, message: turnMessage }));
            return;
          }
          runId = randomUUID();
          frameObserved = false;
          ordinal++;
          await run(session.startTurn({
            appThread, threadId, providerThread, runId, rootNodeId: randomUUID(),
            runOrdinal: ordinal, providerTurnOrdinal: ordinal, attemptId: randomUUID(),
            nativeThreadHasTurns: input.resume || ordinal > 1,
            runtimePolicy, modelSelection, message: turnMessage,
          }));
        } finally {
          prompt = undefined;
        }
      },
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
