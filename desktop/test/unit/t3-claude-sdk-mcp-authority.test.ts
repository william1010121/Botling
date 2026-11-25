import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { ClaudeSdkMcpTurns } from "../../src/core/agent/t3-bridge/claude-sdk-mcp";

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
  const started = (id: string, nativeSession = session) => {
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
  const extra = (_meta: Record<string, unknown> = { [metaKey]: toolUseId }) => ({ _meta, signal: new AbortController().signal });
  return { turns, session, requested, prompt, ended, started, bind, init, issue, extra };
}

it("requires a verified init, prompt hook and matching one-shot native tool metadata", () => {
  const run = setup();
  const { turns, issue, requested, extra } = run;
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
  const decision = issue();
  expect(decision).toHaveProperty("updatedInput");
  const input = decision.updatedInput!;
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
  const { turns, issue, requested, session, extra } = run;
  const deferred = randomUUID(), deferredPrompt = randomUUID();
  turns.offer(requested);
  run.started(requested);
  run.bind();
  run.init();
  const delivered = turns.consume(tool, issue().updatedInput!, extra());
  expect(delivered?.signal.aborted).toBe(false);
  const secondTool = "toolu_fixture_never_delivered";
  const stale = issue({ tool_use_id: secondTool }, secondTool).updatedInput!;
  turns.offer(deferred);
  turns.observe({ type: "command_lifecycle", command_uuid: deferred, state: "queued", session_id: session });
  turns.observe({ type: "result", session_id: session });
  expect(delivered?.signal.aborted).toBe(true);
  expect(run.ended).toHaveBeenCalledTimes(1);
  run.started(deferred, session.toUpperCase());
  expect(issue({ prompt_id: deferredPrompt })).toMatchObject({ permissionDecision: "deny" });
  run.bind(deferredPrompt, "sdk");
  expect(turns.consume(tool, stale, extra({ [metaKey]: secondTool }))).toBeUndefined();
  expect(turns.consume(tool, issue({ prompt_id: deferredPrompt }).updatedInput!, extra())).toMatchObject({ input: args });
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
  const issued = run.issue().updatedInput!;
  const held = run.turns.command();
  expect(held).toBeDefined();
  run.bind(run.prompt, source);
  expect(held?.abort.signal.aborted).toBe(true);
  expect(run.turns.consume(tool, issued, run.extra())).toBeUndefined();
  expect(run.issue()).toMatchObject({ permissionDecision: "deny" });
});
