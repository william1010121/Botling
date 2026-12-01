import { bindInlineWorkflow, type InlineWorkflowController } from "../../../../Web/src/inline-workflow";
import type { WorkflowStatus } from "../../contract/workflow";
import type { FrameMessage, ShellMessage } from "./protocol";
import { fromShell, onTransportDisconnect, toShell } from "./transport";

type Command = Extract<FrameMessage, { botling: "workflow" }>["command"];
type ScopedCommand<T = Command> = T extends Command ? Omit<T, "botId"> : never;
type Reply = Extract<ShellMessage, { botling: "workflowReply" }>;

const requestTimeout = 15_000;
const pending = new Map<string, (reply: Reply) => void>();
fromShell(message => {
  if (message?.botling === "workflowReply") pending.get(message.id)?.(message);
});

class WorkflowChat implements InlineWorkflowController {
  constructor(readonly botId: string) {}

  private call(command: ScopedCommand, signal: AbortSignal): Promise<Reply> {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return; }
      const finish = (reply?: Reply) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        pending.delete(id);
        if (reply && !reply.error) resolve(reply);
        else reject(new Error(reply?.error ?? "Workflow request unavailable"));
      };
      const cancel = () => finish();
      const timer = setTimeout(cancel, requestTimeout);
      signal.addEventListener("abort", cancel, { once: true });
      pending.set(id, finish);
      if (!toShell({ botling: "workflow", id, command: { ...command, botId: this.botId } })) cancel();
    });
  }

  async pipelineStatus(request: string, after?: string): Promise<WorkflowStatus> {
    const { status } = await this.call({ type: "workflow.status", request, after, inline: true }, binding.signal);
    if (!status) throw new Error("Missing workflow status");
    return status;
  }

  async pipelineAction(request: string, action: Parameters<InlineWorkflowController["pipelineAction"]>[1]): Promise<WorkflowStatus> {
    const { status } = await this.call({ type: "workflow.action", request, action }, connection.signal);
    if (!status) throw new Error("Missing workflow status");
    return status;
  }


}

let current: WorkflowChat | null = null;
let binding = new AbortController();
let connection = new AbortController();

export function setWorkflowChat(botId: string | null): void {
  if (connection.signal.aborted) connection = new AbortController();
  if ((current?.botId ?? null) === botId) return;
  binding.abort();
  binding = new AbortController();
  current = botId ? new WorkflowChat(botId) : null;
  bindInlineWorkflow(current);
}

onTransportDisconnect(() => {
  connection.abort();
  binding.abort();
  current = null;
  bindInlineWorkflow(null);
});
