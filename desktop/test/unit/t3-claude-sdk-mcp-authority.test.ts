import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { ClaudeSdkMcpTurns } from "../../src/core/agent/t3-bridge/claude-sdk-mcp";
import type { ClaudeHostedTerminalDisposition } from "../../vendor/t3/t3-providers";

const tool = "mcp__botling__app_notify_owner";
const toolUseId = "toolu_fixture_approved";
const args = { label: "first", item: { z: 1, a: 2 } };
const receiptKey = "__botling_sdk_receipt";
const metaKey = "claudecode/toolUseId";

function setup() {
  const session = randomUUID();
  const requested = randomUUID();
  const prompt = randomUUID();
  const ended = vi.fn();
  const turns = new ClaudeSdkMcpTurns(session, ended);
  const started = (id: string, nativeSession: string = session) => {
    turns.observe({ type: "command_lifecycle", command_uuid: id, state: "started", session_id: nativeSession });
  };
  const bind = (promptId = prompt, source?: string) => turns.bindPrompt({
    hook_event_name: "UserPromptSubmit", session_id: session.toUpperCase(), prompt_id: promptId, source,
  });
  const init = () => turns.observe({ type: "system", subtype: "init", session_id: session });
  const issue = (fields: Record<string, unknown> = {}, id: unknown = toolUseId) => turns.issue(tool, {
    hook_event_name: "PreToolUse", session_id: session, prompt_id: prompt, tool_name: tool,
    tool_use_id: toolUseId, tool_input: args, ...fields,
  }, id).hookSpecificOutput;
  const issueApprovedInput = (...request: Parameters<typeof issue>) => {
    const decision = issue(...request);
    if (!("updatedInput" in decision)) throw new Error("Expected an approved SDK receipt.");
    return decision.updatedInput;
  };
  const extra = (_meta: Record<string, unknown> = { [metaKey]: toolUseId }) => ({ _meta, signal: new AbortController().signal });
  return { turns, session, requested, prompt, ended, started, bind, init, issue, issueApprovedInput, extra };
}

it("reserves a consumed lifecycle UUID across commands until retirement", () => {
  const session = randomUUID();
  const turns = new ClaudeSdkMcpTurns(session, vi.fn(), true);
  const command = randomUUID();
  const queued = { type: "command_lifecycle", session_id: session, command_uuid: command, state: "queued",
    uuid: "01234567-89ab-4cde-8fab-0123456789ab" };
  turns.offer(command);
  turns.observe(queued);
  expect(turns.takeLifecycle(queued)).toBe(true);
  const alias = { ...queued, state: "started", uuid: queued.uuid.toUpperCase() };
  turns.observe(alias);
  expect(turns.takeLifecycle(alias)).toBe(false);

  for (const state of ["started", "completed"]) {
    const event = { ...queued, state, uuid: randomUUID() };
    turns.observe(event);
    expect(turns.takeLifecycle(event)).toBe(true);
    expect(turns.takeLifecycle(event)).toBe(false);
  }

  const next = { ...queued, command_uuid: randomUUID() };
  turns.offer(next.command_uuid);
  turns.observe(next);
  expect(turns.takeLifecycle(next)).toBe(false);
  turns.revoke();
  const late = { ...next, uuid: randomUUID() };
  turns.observe(late);
  expect(turns.takeLifecycle(late)).toBe(false);
});

it("revokes raw tool authority but reserves Worker settlement for the typed Kit terminal", () => {
  const session = randomUUID();
  const command = randomUUID();
  const prompt = randomUUID();
  const ended = vi.fn();
  const turns = new ClaudeSdkMcpTurns(session, ended, true, true);
  turns.observe({ type: "system", subtype: "init", session_id: session });
  turns.offer(command);
  turns.observe({ type: "command_lifecycle", session_id: session, uuid: randomUUID(), command_uuid: command, state: "started" });
  turns.bindPrompt({ hook_event_name: "UserPromptSubmit", session_id: session, prompt_id: prompt, source: "sdk" });
  const authority = turns.command();
  expect(authority).toBeDefined();

  const makeDisposition = (kind: "terminal" | "steer-abort", resultUuid: string) => ({
    kind, resultUuid, attemptId: "fixture", promptUuids: [command],
  }) satisfies ClaudeHostedTerminalDisposition;
  const rawResult = (uuid: string, echoed?: string) => turns.observe({
    type: "result", session_id: session, uuid, user_message_uuid: echoed,
  });

  const unknown = randomUUID();
  rawResult(unknown);
  expect(turns.admitsWorkerTerminal(makeDisposition("terminal", unknown))).toBe(false);
  expect(turns.takeWorkerResult(unknown, { kind: "unknown", resultUuid: unknown })).toBe(false);
  expect(authority?.abort.signal.aborted).toBe(false);

  const diagnostic = randomUUID();
  rawResult(diagnostic, command.toUpperCase());
  expect(authority?.abort.signal.aborted).toBe(true);
  expect(ended).toHaveBeenCalledTimes(1);
  expect(turns.takeWorkerResult(diagnostic, { kind: "diagnostic", resultUuid: diagnostic })).toBe(false);
  rawResult(diagnostic.toUpperCase(), command);
  expect(turns.allowsWorkerResult(diagnostic)).toBe(false);

  const abort = randomUUID();
  const terminal = randomUUID();
  const duplicate = randomUUID();
  rawResult(abort, command);
  rawResult(terminal, command);
  rawResult(duplicate, command);
  expect(turns.takeWorkerResult(abort, makeDisposition("steer-abort", abort))).toBe(false);
  expect(turns.takeWorkerResult(terminal.toUpperCase(), makeDisposition("terminal", terminal))).toBe(command);
  expect(turns.admitsWorkerTerminal(makeDisposition("terminal", duplicate))).toBe(false);
  expect(turns.takeWorkerResult(duplicate, makeDisposition("terminal", duplicate))).toBe(false);
  expect(turns.takeWorkerResult(terminal, makeDisposition("terminal", terminal))).toBeUndefined();
});

it("requires a verified init, prompt hook and matching one-shot native tool metadata", () => {
  const run = setup();
  const { turns, issue, issueApprovedInput, requested, extra } = run;
  turns.offer(requested);
  run.started(requested);
  run.bind();
  expect(issue()).toMatchObject({ permissionDecision: "deny" });
  run.init();
  for (const field of [
    { prompt_id: undefined }, { prompt_id: randomUUID() }, { tool_use_id: "toolu_wrong" },
    { session_id: randomUUID() }, { agent_id: "foreign" }, { tool_input: { [receiptKey]: randomUUID() } },
  ]) {
    expect(issue(field)).toMatchObject({ permissionDecision: "deny" });
  }
  expect(issue({}, null)).toMatchObject({ permissionDecision: "deny" });
  const input = issueApprovedInput();
  expect(issue()).toMatchObject({ permissionDecision: "deny" });
  expect(turns.consume(tool, input, extra({}))).toBeUndefined();
  expect(turns.consume(tool, input, extra({ [metaKey]: "toolu_other" }))).toBeUndefined();
  expect(turns.consume("mcp__botling__app_handoff", input, extra())).toBeUndefined();
  expect(turns.consume(tool, { ...input, label: "changed" }, extra())).toBeUndefined();
  expect(turns.consume(tool, input, extra())).toMatchObject({ input: args });
  expect(turns.consume(tool, input, extra())).toBeUndefined();
});

it("revokes issued and in-flight receipts at result, then admits the next autonomously started host command", () => {
  const run = setup();
  const { turns, issue, issueApprovedInput, requested, session, extra } = run;
  const deferred = randomUUID(), deferredPrompt = randomUUID();
  turns.offer(requested);
  run.started(requested);
  run.bind();
  run.init();
  const delivered = turns.consume(tool, issueApprovedInput(), extra());
  expect(delivered?.signal.aborted).toBe(false);
  const secondTool = "toolu_fixture_never_delivered";
  const stale = issueApprovedInput({ tool_use_id: secondTool }, secondTool);
  turns.offer(deferred);
  turns.observe({ type: "command_lifecycle", command_uuid: deferred, state: "queued", session_id: session });
  turns.observe({ type: "result", session_id: session });
  expect(delivered?.signal.aborted).toBe(true);
  expect(run.ended).toHaveBeenCalledTimes(1);
  run.started(deferred, session.toUpperCase());
  expect(issue({ prompt_id: deferredPrompt })).toMatchObject({ permissionDecision: "deny" });
  run.bind(deferredPrompt, "sdk");
  expect(turns.consume(tool, stale, extra({ [metaKey]: secondTool }))).toBeUndefined();
  expect(turns.consume(tool, issueApprovedInput({ prompt_id: deferredPrompt }), extra())).toMatchObject({ input: args });
  turns.revoke();
  expect(turns.command()).toBeUndefined();
});

it("does not bind a native wake or a command from a mismatched session", () => {
  const run = setup();
  run.init();
  run.started(randomUUID());
  run.bind();
  expect(run.issue()).toMatchObject({ permissionDecision: "deny" });
  run.turns.offer(run.requested);
  run.started(run.requested, randomUUID());
  run.started(run.requested);
  run.bind();
  expect(run.issue()).toMatchObject({ permissionDecision: "deny" });
});

it.each(["system", "loop_wakeup", "schedule_wakeup", "poll_event"])("revokes the current host command when the prompt hook source is %s", source => {
  const run = setup();
  run.init();
  run.turns.offer(run.requested);
  run.started(run.requested);
  run.bind(run.prompt, "user");
  const issued = run.issueApprovedInput();
  const held = run.turns.command();
  expect(held).toBeDefined();
  run.bind(run.prompt, source);
  expect(held?.abort.signal.aborted).toBe(true);
  expect(run.turns.consume(tool, issued, run.extra())).toBeUndefined();
  expect(run.issue()).toMatchObject({ permissionDecision: "deny" });
});

it("binds a native approval once to the raw command, request, and tool-use ID", () => {
  const run = setup();
  const { turns, requested, session } = run;
  function observeApproval(requestId: string, useId: string) {
    turns.observe({
      type: "control_request", request_id: requestId,
      request: { subtype: "can_use_tool", tool_name: "Read", tool_use_id: useId, input: { file_path: "fixture.md" } },
    });
  }
  turns.offer(requested);
  run.started(requested);
  run.bind();
  observeApproval("early", "toolu_early");
  run.init();
  expect(turns.takeNativeApproval("early", "Read", "toolu_early")).toBeUndefined();
  expect(turns.takeNativeApproval("missing", "Read", "toolu_missing")).toBeUndefined();

  observeApproval("prior", "toolu_prior");
  observeApproval("unseen-by-sdk", "toolu_unseen");
  expect(turns.takeNativeApproval("prior", "Write", "toolu_prior")).toBeUndefined();
  expect(turns.takeNativeApproval("prior", "Read", "toolu_mismatch")).toBeUndefined();
  expect(turns.takeNativeApproval("prior", "Read", undefined)).toBeUndefined();
  expect(turns.takeNativeApproval("prior", "Read", "toolu_prior")?.id).toBe(requested);
  observeApproval("prior", "toolu_prior");
  expect(turns.takeNativeApproval("prior", "Read", "toolu_prior")).toBeUndefined();

  turns.observe({ type: "result", session_id: session });
  const next = randomUUID();
  turns.offer(next);
  run.started(next);
  run.bind(randomUUID(), "sdk");
  observeApproval("next", "toolu_next");
  expect(turns.takeNativeApproval("unseen-by-sdk", "Read", "toolu_unseen")).toBeUndefined();
  expect(turns.takeNativeApproval("next", "Read", "toolu_next")?.id).toBe(next);
});
