import { randomUUID } from "node:crypto";
import { COORDINATOR_CONFIG } from "../codex-types";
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
  readonly mcpSession: { readonly endpoint: string; readonly authorizationHeader: string };
  readonly onEvent: (event: T3ProviderEvent) => void;
  readonly onProcessPid?: (pid: number) => void;
}

export interface T3CodexSession {
  readonly nativeThreadId: string;
  readonly startTurn: (text: string, messageId: string) => Promise<void>;
  readonly close: () => Promise<void>;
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
  const runtimePolicy = (t3.ProviderAdapter as Services).ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "approval-required", interactionMode: "default", cwd: input.cwd,
  });
  const scope = await run(Scope.make());
  let closing: Promise<void> | undefined;
  const close = () => closing ??= run(Scope.close(scope, Exit.void));
  try {
    const { session, providerThread, appThread } = await run(Effect.gen(function* () {
      const mcpSessions = yield* (t3.McpProviderSessions as Services).McpProviderSessions;
      const { paths } = yield* (t3.ProviderHost as Services).ProviderHost;
      const providerSessionId = randomUUID();
      yield* Scope.addFinalizer(scope, mcpSessions.clear(threadId));
      yield* mcpSessions.set({
        ...input.mcpSession, serverName: "botling", environmentId: "botling", threadId,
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
          const pid = Number(handle.pid);
          if (Number.isSafeInteger(pid) && pid > 0) input.onProcessPid?.(pid);
          const layer = yield* Layer.build((t3.CodexClient as Services).layerChildProcess(handle));
          return yield* Effect.service((t3.CodexClient as Services).CodexAppServerClient).pipe(Effect.provide(layer));
        }),
      };
      const adapter = yield* t3.makeCodexAdapterV2({
        instanceId,
        settings: (t3.Schema as Services).decodeSync(t3.CodexSettings)({ binaryPath: input.command, homePath: input.codexHome }),
        environment: input.environment,
        clientFactory,
        digest: yield* (t3.Digest as Services).Digest,
        fileSystem: yield* (t3.FileSystem as Services).FileSystem,
        idAllocator: yield* (t3.IdAllocator as Services).IdAllocatorV2,
        serverConfig: paths,
        disableDefaultInstructions: true,
        developerInstructions: input.instructions,
        mcpServerName: "botling",
        disableCodexDirectMcp: true,
        extraThreadConfig: COORDINATOR_CONFIG,
      }) as any;
      const session = yield* Scope.provide(scope)(adapter.openSession({
        threadId, providerSessionId, modelSelection, runtimePolicy,
      }));
      yield* Scope.provide(scope)(Effect.forkScoped(Stream.runForEach(session.events, (event: T3ProviderEvent) =>
        Effect.sync(() => input.onEvent(event)))));
      const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
      const now = yield* (t3.DateTime as Services).now;
      const appThread = {
        id: threadId, projectId: threadId, title: "",
        providerInstanceId: instanceId, modelSelection, runtimeMode: "approval-required",
        interactionMode: "default", branch: null, worktreePath: null, activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null, createdBy: "user", creationSource: "server", createdAt: now, updatedAt: now,
        archivedAt: null, settledOverride: null, settledAt: null, lastVisitedAt: null, deletedAt: null,
      };
      return { session, providerThread, appThread };
    }), { signal });
    const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
    if (typeof nativeThreadId !== "string" || !nativeThreadId) throw new Error("Codex returned an invalid thread identity.");
    let ordinal = 0;
    return {
      nativeThreadId,
      async startTurn(text, messageId) {
        if (closing) throw new Error("Codex transport is closed.");
        const next = ++ordinal;
        await run(session.startTurn({
          appThread, threadId, providerThread, runId: randomUUID(), rootNodeId: randomUUID(),
          runOrdinal: next, providerTurnOrdinal: next, attemptId: randomUUID(), nativeThreadHasTurns: next > 1,
          runtimePolicy, modelSelection, message: { messageId, text, attachments: [], createdBy: "user", creationSource: "server" },
        }));
      },
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
