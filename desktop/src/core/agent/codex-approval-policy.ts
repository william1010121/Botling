import { isolatedGitOwners } from "./codex-types";
import { approveIsolatedGit, type IsolatedGitOwnership } from "./isolated-git";

export interface CodexCommandApproval {
  readonly threadId: string;
  readonly turnId: string;
  readonly cwd?: string | null;
  readonly command?: string | null;
  readonly environmentId?: string | null;
  readonly networkApprovalContext?: unknown;
  readonly kind?: string;
  readonly availableDecisions?: readonly unknown[] | null;
}

export function isLocalCodexCommand(request: Readonly<CodexCommandApproval>): boolean {
  return request.environmentId === "local" && !request.networkApprovalContext
    && (request.kind === undefined || request.kind === "command")
    && (!Array.isArray(request.availableDecisions) || request.availableDecisions.includes("accept"));
}

/** One scoped request. The caller first confirms that the native turn is live and owns this request. */
export function allowWorkerIsolatedGit(
  taskId: string,
  ownership: IsolatedGitOwnership | undefined,
  others: readonly { id: string; engineData: Record<string, unknown> }[],
  cwd: string,
  request: Readonly<CodexCommandApproval>,
): boolean {
  if (!ownership || !isLocalCodexCommand(request) || isolatedGitOwners.get(ownership.worktree) !== taskId) return false;
  const exclusive = !others.some(record => {
    const other = record.engineData.isolatedGit as IsolatedGitOwnership | undefined;
    return record.id !== taskId && !!other && (other.worktree === ownership.worktree || other.branch === ownership.branch);
  });
  return exclusive && approveIsolatedGit(ownership, cwd, request);
}
