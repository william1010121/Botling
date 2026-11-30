// The Codex app-server shapes Botling relies on today (read from core/agent/codex-session-rpc.ts and codex-session-turns.ts),
// checked against the generated types in core/agent/codex-generated. Almost everything here is a type-level assertion:
// it is enforced by `tsc` (remote-test.sh --typecheck-only), not by vitest at run time. A Codex upgrade that renames or
// removes one of these fails the typecheck here first, before the new types are used by product code (cards E17b-E17d).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { ClientRequest } from "../../src/core/agent/codex-generated/ClientRequest";
import type { ServerNotification } from "../../src/core/agent/codex-generated/ServerNotification";
import type { ServerRequest } from "../../src/core/agent/codex-generated/ServerRequest";
import type { CommandExecutionRequestApprovalParams } from "../../src/core/agent/codex-generated/v2/CommandExecutionRequestApprovalParams";
import type { DynamicToolCallParams } from "../../src/core/agent/codex-generated/v2/DynamicToolCallParams";
import type { DynamicToolCallResponse } from "../../src/core/agent/codex-generated/v2/DynamicToolCallResponse";
import type { DynamicToolSpec } from "../../src/core/agent/codex-generated/v2/DynamicToolSpec";
import type { FileChangeRequestApprovalParams } from "../../src/core/agent/codex-generated/v2/FileChangeRequestApprovalParams";
import type { ItemCompletedNotification } from "../../src/core/agent/codex-generated/v2/ItemCompletedNotification";
import type { ItemGuardianApprovalReviewCompletedNotification } from "../../src/core/agent/codex-generated/v2/ItemGuardianApprovalReviewCompletedNotification";
import type { ItemStartedNotification } from "../../src/core/agent/codex-generated/v2/ItemStartedNotification";
import type { PermissionsRequestApprovalParams } from "../../src/core/agent/codex-generated/v2/PermissionsRequestApprovalParams";
import type { ServerRequestResolvedNotification } from "../../src/core/agent/codex-generated/v2/ServerRequestResolvedNotification";
import type { ThreadInjectItemsParams } from "../../src/core/agent/codex-generated/v2/ThreadInjectItemsParams";
import type { ThreadItem } from "../../src/core/agent/codex-generated/v2/ThreadItem";
import type { ThreadResumeParams } from "../../src/core/agent/codex-generated/v2/ThreadResumeParams";
import type { ThreadStartParams } from "../../src/core/agent/codex-generated/v2/ThreadStartParams";
import type { ThreadStartResponse } from "../../src/core/agent/codex-generated/v2/ThreadStartResponse";
import type { ThreadTokenUsageUpdatedNotification } from "../../src/core/agent/codex-generated/v2/ThreadTokenUsageUpdatedNotification";
import type { TurnCompletedNotification } from "../../src/core/agent/codex-generated/v2/TurnCompletedNotification";
import type { TurnInterruptParams } from "../../src/core/agent/codex-generated/v2/TurnInterruptParams";
import type { TurnStartedNotification } from "../../src/core/agent/codex-generated/v2/TurnStartedNotification";
import type { TurnStartParams } from "../../src/core/agent/codex-generated/v2/TurnStartParams";
import type { TurnSteerParams } from "../../src/core/agent/codex-generated/v2/TurnSteerParams";

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Params<M extends ClientRequest["method"]> = Extract<ClientRequest, { method: M }>["params"];
type Notification<M extends ServerNotification["method"]> = Extract<ServerNotification, { method: M }>["params"];
type Request<M extends ServerRequest["method"]> = Extract<ServerRequest, { method: M }>["params"];
type Item<T extends ThreadItem["type"]> = Extract<ThreadItem, { type: T }>;

describe("generated Codex types: the shapes Botling uses", () => {
  it("is stamped with the Codex version that wrote it", () => {
    const version = readFileSync(join(__dirname, "../../src/core/agent/codex-generated/VERSION"), "utf8");
    expect(version).toMatch(/^\d+\.\d+\.\d+\S*\n$/);
  });

  it("thread/start, thread/resume and thread/inject_items take the params Botling builds", () => {
    expectTypeOf<Same<Params<"thread/start">, ThreadStartParams>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Params<"thread/resume">, ThreadResumeParams>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Params<"thread/inject_items">, ThreadInjectItemsParams>>().toEqualTypeOf<true>();
    // startThread() in codex-session-rpc.ts, with every key it can set.
    const start = {
      cwd: "/work", approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: "workspace-write",
      developerInstructions: "x", config: { "features.multi_agent": false }, model: "m", environments: [],
      dynamicTools: [{ type: "function", name: "app_handoff", description: "d", inputSchema: { type: "object" } }],
    } satisfies ThreadStartParams;
    // The resume branch drops `dynamicTools` and `environments` and adds the thread id and `excludeTurns`.
    const resume = { threadId: "t", excludeTurns: true, cwd: "/work", approvalPolicy: "never", sandbox: "danger-full-access", developerInstructions: "x" } satisfies ThreadResumeParams;
    const inject = { threadId: "t", items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: "x" }] }] } satisfies ThreadInjectItemsParams;
    expect([start, resume, inject]).toHaveLength(3);
    expectTypeOf<ThreadStartResponse["thread"]["id"]>().toEqualTypeOf<string>();
  });

  it("turn/start, turn/steer and turn/interrupt", () => {
    expectTypeOf<Same<Params<"turn/start">, TurnStartParams>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Params<"turn/steer">, TurnSteerParams>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Params<"turn/interrupt">, TurnInterruptParams>>().toEqualTypeOf<true>();
    // startTurn(): text first, then local images; turnSettings() adds model and effort.
    // `text_elements` is required by the generated type but Botling does not send it today (card E17b decides).
    const turn = {
      threadId: "t", input: [{ type: "text", text: "hi", text_elements: [] }, { type: "localImage", path: "/a.png" }], model: "m", effort: "high",
    } satisfies TurnStartParams;
    // A wake turn after a worker report: no input, the report as a tool output, no environments.
    const wake = { threadId: "t", input: [], toolOutput: { name: "app_task_result", namespace: null, output: "{}" }, environments: [] } satisfies TurnStartParams;
    const steer = { threadId: "t", expectedTurnId: "u", input: [{ type: "text", text: "more", text_elements: [] }] } satisfies TurnSteerParams;
    const interrupt = { threadId: "t", turnId: "u" } satisfies TurnInterruptParams;
    expect([turn, wake, steer, interrupt]).toHaveLength(4);
  });

  it("item events and turn events", () => {
    for (const method of ["turn/started", "turn/completed", "item/started", "item/completed", "serverRequest/resolved",
      "thread/tokenUsage/updated", "account/rateLimits/updated", "error", "item/autoApprovalReview/completed"] as const) {
      expectTypeOf(method).toExtend<ServerNotification["method"]>();
    }
    expectTypeOf<Same<Notification<"turn/started">, TurnStartedNotification>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Notification<"turn/completed">, TurnCompletedNotification>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Notification<"item/started">, ItemStartedNotification>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Notification<"item/completed">, ItemCompletedNotification>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Notification<"serverRequest/resolved">, ServerRequestResolvedNotification>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Notification<"thread/tokenUsage/updated">, ThreadTokenUsageUpdatedNotification>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Notification<"item/autoApprovalReview/completed">, ItemGuardianApprovalReviewCompletedNotification>>().toEqualTypeOf<true>();
    // Read in notification(): params.turn.id and turn.status, params.threadId, params.item, params.tokenUsage.total, params.willRetry.
    expectTypeOf<TurnStartedNotification["turn"]["id"]>().toEqualTypeOf<string>();
    expectTypeOf<TurnCompletedNotification["turn"]["status"]>().toEqualTypeOf<"completed" | "interrupted" | "failed" | "inProgress">();
    expectTypeOf<Notification<"error">>().toHaveProperty("willRetry").toEqualTypeOf<boolean>();
    expectTypeOf<ThreadTokenUsageUpdatedNotification["tokenUsage"]>().toHaveProperty("total");
    expectTypeOf<ServerRequestResolvedNotification>().toHaveProperty("requestId");
    expectTypeOf<ItemGuardianApprovalReviewCompletedNotification["review"]>().toHaveProperty("rationale");
    expectTypeOf<ItemGuardianApprovalReviewCompletedNotification["review"]>().toHaveProperty("riskLevel");
  });

  it("the item kinds codexToolStarted() reads", () => {
    expectTypeOf<Item<"commandExecution">>().toHaveProperty("command").toEqualTypeOf<string>();
    expectTypeOf<Item<"commandExecution">>().toHaveProperty("commandActions");
    expectTypeOf<Item<"fileChange">>().toHaveProperty("changes");
    expectTypeOf<Item<"mcpToolCall">>().toHaveProperty("server").toEqualTypeOf<string>();
    expectTypeOf<Item<"mcpToolCall">>().toHaveProperty("tool").toEqualTypeOf<string>();
    expectTypeOf<Item<"dynamicToolCall">>().toHaveProperty("tool").toEqualTypeOf<string>();
    expectTypeOf<Item<"dynamicToolCall">>().toHaveProperty("arguments");
    expectTypeOf<Item<"webSearch">>().toHaveProperty("query");
    expectTypeOf<Item<"agentMessage">>().toHaveProperty("text");
  });

  it("approval requests and their answers", () => {
    expectTypeOf<Same<Request<"item/commandExecution/requestApproval">, CommandExecutionRequestApprovalParams>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Request<"item/fileChange/requestApproval">, FileChangeRequestApprovalParams>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Request<"item/permissions/requestApproval">, PermissionsRequestApprovalParams>>().toEqualTypeOf<true>();
    expectTypeOf<"mcpServer/elicitation/request">().toExtend<ServerRequest["method"]>();
    // serverRequest() reads these fields of a command approval, and answers `{ decision: "accept" }`.
    expectTypeOf<CommandExecutionRequestApprovalParams>().toHaveProperty("environmentId");
    expectTypeOf<CommandExecutionRequestApprovalParams>().toHaveProperty("networkApprovalContext");
    expectTypeOf<CommandExecutionRequestApprovalParams>().toHaveProperty("availableDecisions");
    expectTypeOf<FileChangeRequestApprovalParams>().toHaveProperty("grantRoot");
    expectTypeOf<PermissionsRequestApprovalParams>().toHaveProperty("permissions");
    expectTypeOf<Extract<ServerRequest, { method: "item/commandExecution/requestApproval" }>["id"]>().toEqualTypeOf<string | number>();
  });

  it("a dynamic tool call and its reply", () => {
    expectTypeOf<Same<Request<"item/tool/call">, DynamicToolCallParams>>().toEqualTypeOf<true>();
    expectTypeOf<DynamicToolCallParams>().toHaveProperty("tool").toEqualTypeOf<string>();
    expectTypeOf<DynamicToolCallParams>().toHaveProperty("arguments");
    // managedTool() answers `{ success, contentItems: [{ type: "inputText", text }] }`.
    const reply = { success: true, contentItems: [{ type: "inputText", text: "{}" }] } satisfies DynamicToolCallResponse;
    // MANAGED_TOOLS and friends are `dynamicTools` entries.
    const spec = { type: "function", name: "app_send_message", description: "d", inputSchema: { type: "object", properties: {} } } satisfies DynamicToolSpec;
    expect([reply, spec]).toHaveLength(2);
  });
});
