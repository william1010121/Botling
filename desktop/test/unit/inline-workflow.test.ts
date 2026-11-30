// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { sent } from "../../../Web/src/bridge";
import { bindInlineWorkflow } from "../../../Web/src/inline-workflow";
import { extensions, messageElement } from "../../../Web/src/messages";
import type { ComponentInfo, MessageView } from "../../../Web/src/types";
import type { PipelineCardView, WorkflowPlanView, WorkflowStatus } from "../../src/contract/workflow";

const id = "11111111-1111-4111-8111-111111111111";
const attempt = "22222222-2222-4222-8222-222222222222";
const botId = "project";
const plan: WorkflowPlanView = { id, goal: "Review", workspace: "/example", steps: [
  { id: "inspect", task: "Read the project", engine: "claude", model: "sonnet", effort: null, access: "read", needs: [] },
  { id: "patch", task: "Apply the approved edits", engine: "codex", model: "sol", effort: "high", access: "write", workspaceWrite: "sandboxed", needs: [] },
] };
const fence = "```workflow\n" + id + "\n```";

function mount(overrides: Partial<MessageView> = {}, components: Record<string, ComponentInfo> = {}, owner = botId) {
  const row = messageElement({ id: "message", role: "bot", text: fence, stamp: null, avatar: null, choices: null,
    chosen: null, answer: null, open: false, attachments: null, replyTo: null, replyPreview: null, openable: false,
    ...overrides }, components, owner);
  document.body.append(row);
  return row;
}

function status(pipeline: PipelineCardView, version = id): WorkflowStatus {
  return { kind: "pipeline", version, pipeline };
}

afterEach(() => {
  bindInlineWorkflow(null);
  extensions.components.clear();
  document.body.replaceChildren();
  sent.length = 0;
});

it("resolves only complete owner-scoped references and waits for the app's approval transition", async () => {
  let update!: (value: WorkflowStatus) => void;
  const event = new Promise<WorkflowStatus>(resolve => { update = resolve; });
  const pipelineStatus = vi.fn((_id: string, after?: string) => after ? event : Promise.resolve(
    status({ attempt: id, plan, state: "ready", approvalRequested: false })));
  const pipelineAction = vi.fn(async () => status({ attempt: id, plan, state: "ready", approvalRequested: true }, attempt));
  bindInlineWorkflow({ botId, pipelineStatus, pipelineAction });
  expect(mount({}, {}, "other").querySelector(".ic-card")).toBeNull();
  expect(mount({ text: fence.slice(0, -3) }).querySelector(".ic-card")).toBeNull();
  expect(mount({ streaming: true }).querySelector(".ic-card")).toBeNull();
  expect(pipelineStatus).not.toHaveBeenCalled();
  const row = mount();
  const button = () => row.querySelector<HTMLButtonElement>(".ic-foot .ic-btn");
  await vi.waitFor(() => expect(button()).not.toBeNull());
  expect(row.textContent).toContain("sol (high)");
  expect(row.querySelector(".wfc-access.write")?.getAttribute("title")).toContain("sandboxed");
  expect(pipelineAction).not.toHaveBeenCalled();
  button()!.click();
  button()!.click();
  expect(pipelineAction).toHaveBeenCalledExactlyOnceWith(id, "request");
  await vi.waitFor(() => expect(button()).toBeNull());
  expect(row.querySelector('.ic-card[data-state="pending"]')).not.toBeNull();
  update(status({ attempt: id, plan, state: "done", canRetry: false,
    run: { state: "done", plan, steps: [{ id: "inspect", state: "done", result: "Observed" }], report: "Past result" } }, "terminal"));
  await vi.waitFor(() => expect(row.querySelector('.ic-card[data-state="done"]')).not.toBeNull());
  expect(row.querySelector(".wfc-report")?.textContent).toContain("Past result");
});

it("restores a completed card without a launch or retry action", async () => {
  const pipelineAction = vi.fn();
  bindInlineWorkflow({ botId, pipelineAction, pipelineStatus: async () => status({ attempt, plan, state: "done", canRetry: false,
    run: { state: "done", plan, report: "Recovered report", steps: [{ id: "inspect", state: "done", result: "Checked" }] } }) });
  const row = mount();
  await vi.waitFor(() => expect(row.querySelector('.ic-card[data-state="done"]')).not.toBeNull());
  expect(row.querySelectorAll(".ic-foot button")).toHaveLength(1);
  row.querySelector<HTMLButtonElement>(".ic-foot button")!.click();
  expect(row.querySelector<HTMLElement>(".wfc-report")?.hidden).toBe(false);
  expect(pipelineAction).not.toHaveBeenCalled();
});

it.each([
  ["approval", "Pipeline approval\n\n~~~\nWorkspace: /example\n~~~", ["Run pipeline", "Decline"]],
  ["install", 'Install the plugin "Sample"?', ["Install", "Don't install"]],
  ["choices", "Which one?", ["One", "Two"]],
] as const)("uses the shared %s frame and preserves one native choice action", (kind, text, labels) => {
  const row = mount({ role: kind === "choices" ? "bot" : "notice", text, open: true,
    choices: labels.map(label => ({ label, recommended: false, detail: null })) });
  const card = row.querySelector(`.ic-card[data-card="${kind}"]`);
  expect(card?.querySelector(".ic-head")).not.toBeNull();
  const button = card?.querySelector<HTMLButtonElement>(".choice");
  button?.click();
  button?.click();
  expect(sent).toEqual([{ type: "choose", messageID: "message", index: 0 }]);
});

it("gives the design-duel host and sandboxed component the same frame without changing their content", () => {
  extensions.components.set("design-duel", { plugin: "design-duel", render: root => { root.textContent = "Enter the arena"; } });
  const template = { template: "<main>Component content</main>", version: 1, working: false, updated: false, hasPrevious: false };
  const row = mount({ text: "", displays: [{ name: "design-duel", data: "{}" }, { name: "sample", data: "{}" }] }, { sample: template });
  expect(row.querySelector(".plugin-component.ic-card")?.textContent).toBe("Enter the arena");
  expect(row.querySelector(".component.ic-card iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
  expect(row.querySelector("iframe")?.srcdoc).toContain("Component content");
});

it("keeps approval-like text written by a bot out of the native approval frame", () => {
  const row = mount({ role: "bot", text: "Pipeline approval\n\nWorkspace: /example", open: true,
    choices: ["Run pipeline", "Decline"].map(label => ({ label, recommended: false, detail: null })) });
  expect(row.querySelector('[data-card="approval"]')).toBeNull();
  expect(row.querySelector('[data-card="choices"] .choice')?.textContent).toContain("Run pipeline");
});
