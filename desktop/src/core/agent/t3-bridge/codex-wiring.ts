import { allowWorkerIsolatedGit } from "../codex-approval-policy";
import type { CodexThreads } from "../codex-head";
import type { IsolatedGitOwnership } from "../isolated-git";
import type { WorkerLedgerRecord } from "../../worker-core";
import type { T3CodexSessionInput } from "./codex-session";
import type { T3BridgeRuntime } from "./runtime";

type SessionInput = Omit<T3CodexSessionInput, "resumeNativeThreadId" | "policy" | "workerCommandApproval" | "workerCurrent">;
type Policy = Omit<NonNullable<T3CodexSessionInput["policy"]>, "scope">;

export async function openCodexHeadTransport(
  runtime: T3BridgeRuntime,
  input: SessionInput,
  conversation: { sessionId: string; resume: boolean; threads: CodexThreads; policy?: Policy },
  signal?: AbortSignal,
) {
  const existing = conversation.resume ? conversation.threads.thread(conversation.sessionId) : null;
  if (conversation.resume && !existing) {
    await input.mcpSession.revoke();
    throw new Error("Saved Codex thread is unavailable.");
  }
  const session = await runtime.openCodexSession({
    ...input,
    ...(existing ? { resumeNativeThreadId: existing } : {}),
    ...(conversation.policy ? { policy: { ...conversation.policy, scope: "head" } } : {}),
  }, signal);
  try {
    signal?.throwIfAborted();
    if (!existing) conversation.threads.save(session.nativeThreadId, conversation.sessionId);
    return session;
  } catch (error) {
    await session.close();
    throw error;
  }
}

/** A worker's native thread and Git decision come from the live host ledger. */
export async function openCodexWorkerTransport(
  runtime: T3BridgeRuntime,
  input: SessionInput,
  policy: Policy,
  run: {
    readonly taskId: string;
    readonly number: number;
    readonly current: () => Readonly<WorkerLedgerRecord> | undefined;
    readonly records: () => readonly Readonly<WorkerLedgerRecord>[];
  },
  signal?: AbortSignal,
) {
  function live() {
    try {
      const record = run.current();
      return record?.id === run.taskId && record.run === run.number && record.engine === "codex"
        && record.status === "running" && !record.cleanup
        ? record : undefined;
    } catch {
      return undefined;
    }
  }
  const initial = live();
  if (!initial) {
    await input.mcpSession.revoke();
    throw new Error("Codex worker run is no longer active.");
  }
  const session = await runtime.openCodexSession({
    ...input,
    policy: { ...policy, scope: "worker" },
    ...(initial.conversationId ? { resumeNativeThreadId: initial.conversationId } : {}),
    workerCurrent: () => !!live(),
    workerCommandApproval(request) {
      const record = live();
      if (!record) return "decline";
      const ownership = record.engineData.isolatedGit as IsolatedGitOwnership | undefined;
      if (policy.bypassPermissions && allowWorkerIsolatedGit(run.taskId, ownership, run.records(), input.cwd, request)) {
        return "accept";
      }
      return undefined;
    },
  }, signal);
  if (!live()) {
    await session.close();
    throw new Error("Codex worker run is no longer active.");
  }
  return session;
}
