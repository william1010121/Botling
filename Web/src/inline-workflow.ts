import type { WorkflowStatus } from "../../desktop/src/contract/workflow";
import { el, inlineCard } from "./inline-card";
import { t } from "./i18n";
import { workflowCard } from "./workflow-card";

type PipelineAction = "request" | "cancel-inline" | "retry";
export interface InlineWorkflowController {
  readonly botId: string;
  pipelineStatus(id: string, after?: string): Promise<WorkflowStatus>;
  pipelineAction(attempt: string, action: PipelineAction): Promise<WorkflowStatus>;
}

let current: InlineWorkflowController | null = null;
export function bindInlineWorkflow(controller: InlineWorkflowController | null): void { current = controller; }

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The fence is a reference. All fields and buttons are derived from the owner-scoped app record. */
export function mountInlineWorkflows(text: HTMLElement, botId: string | null): boolean {
  const controller = current;
  if (!controller || controller.botId !== botId) return false;
  let mounted = false;
  for (const fence of text.querySelectorAll<HTMLElement>('pre[data-lang="workflow"]:not([data-closed="0"])')) {
    const id = fence.querySelector("code")?.textContent?.trim();
    if (!id || !uuid.test(id)) continue;
    const host = el("div", "inline-workflow");
    fence.replaceWith(host);
    renderPipeline(host, fence, id.toLowerCase(), controller);
    mounted = true;
  }
  return mounted;
}

function renderPipeline(host: HTMLElement, fence: HTMLElement, id: string, controller: InlineWorkflowController): void {
  let busy = false;
  let revision = 0;
  const live = () => host.isConnected && current === controller;
  const loading = () => inlineCard({ kind: "workflow", icon: "workflow", title: t("wfcard.title"), loading: t("wfcard.loading") });
  host.replaceChildren(loading());

  const showError = (retry: () => void) => {
    host.replaceChildren(inlineCard({ kind: "workflow", icon: "workflow", title: t("wfcard.title"),
      state: "failed", body: [fence], error: { text: t("wfcard.unavailable"), retry } }));
  };

  async function watch(status: WorkflowStatus) {
    const generation = ++revision;
    while (live() && generation === revision) {
      if (status.kind !== "pipeline") {
        showError(load);
        return;
      }
      const pipeline = status.pipeline;
      const plan = { ...pipeline.plan, goal: t("wfcard.title") };
      const action = (name: PipelineAction) => async () => {
        if (busy || !live() || generation !== revision) return;
        busy = true;
        host.querySelectorAll<HTMLButtonElement>(".ic-foot button").forEach(button => { button.disabled = true; });
        let next: WorkflowStatus;
        try {
          next = await controller.pipelineAction(pipeline.attempt, name);
        } catch {
          busy = false;
          if (live() && generation === revision) showError(load);
          return;
        }
        busy = false;
        if (live() && generation === revision) void watch(next);
      };

      if (pipeline.state === "ready") {
        host.replaceChildren(workflowCard({
          kind: "proposed", plan, retrySteps: pipeline.retrySteps,
          approvalRequested: pipeline.approvalRequested,
        }, pipeline.approvalRequested ? {} : { approve: action("request") }));
      } else if ("run" in pipeline) {
        const run = { ...pipeline.run, plan };
        const report = el("details", "wfc-report");
        if (run.report) report.append(el("summary", "", t("workflow.report")), el("pre", "", run.report));
        host.replaceChildren(workflowCard({ kind: "run", run, result: run.report ? report : undefined }, {
          stop: action("cancel-inline"), retry: pipeline.canRetry ? action("retry") : undefined,
          openReport: run.report ? () => { report.open = !report.open; } : undefined,
        }));
        if (run.state !== "running" && run.state !== "cancelling") return;
      } else {
        host.replaceChildren(inlineCard({ kind: "workflow", icon: "workflow", title: plan.goal, state: "cancelled",
          statusText: t(pipeline.state === "denied" ? "wfcard.declined" : "wfcard.expired") }));
        return;
      }
      try {
        // Long-poll timeouts return the current version. Keep the same controls and focus.
        for (;;) {
          const next = await controller.pipelineStatus(id, status.version);
          if (busy || generation !== revision || !live()) return;
          if (next.version !== status.version) { status = next; break; }
        }
      } catch {
        if (!busy && live() && generation === revision) showError(load);
        return;
      }
    }
  }

  function load() {
    if (!live()) return;
    host.replaceChildren(loading());
    void controller.pipelineStatus(id).then(status => {
      if (live()) void watch(status);
    }, () => {
      if (live()) showError(load);
    });
  }
  queueMicrotask(load);
}
