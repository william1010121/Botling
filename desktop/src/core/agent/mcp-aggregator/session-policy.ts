// Pure session scope allowlists, specLocked runtime checks, filePath normalization,
// token minting, and HTTP JSON-RPC response helpers for UnifiedMcpAggregator.
import { createHash, randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { inSpec, shellWritesSpec } from "../../spec-guard";
import { isPlainObject } from "./canonical";
import { McpValidationError, type McpToolCallResult, type SessionScope } from "./types";

export const COORDINATOR_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "app_handoff",
  "app_send_message",
  "app_cancel_task",
  "app_task_checkpoint",
  "app_reconcile_report",
  "app_routines",
  "app_monitor_start",
  "app_monitor_status",
  "app_monitor_cancel",
  "app_component_usage",
  "app_fetch",
  "app_note_edit",
  "app_note_insert",
  "app_note_delete",
  "app_note_move",
  "app_note_split",
  "app_note_merge",
  "app_note_branch",
]);

export const WORKER_ONLY_TOOLS: ReadonlySet<string> = new Set(["app_notify_owner"]);

export const LEAN_DISALLOWED_TOOLS: ReadonlySet<string> = new Set([
  ...COORDINATOR_ONLY_TOOLS,
  ...WORKER_ONLY_TOOLS,
  "write_file",
  "run_command",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Bash",
]);

const SPEC_FILE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "write_file",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
]);

const SPEC_SHELL_TOOLS: ReadonlySet<string> = new Set(["run_command", "Bash"]);

export function mintSessionToken(): { token: string; tokenBuf: Buffer; tokenDigest: Buffer } {
  const token = randomBytes(32).toString("base64url");
  const tokenBuf = Buffer.from(token, "utf8");
  const tokenDigest = createHash("sha256").update(tokenBuf).digest();
  return { token, tokenBuf, tokenDigest };
}

export function isToolAllowedInScope(toolName: string, scope: SessionScope): boolean {
  if (scope === "head") return !WORKER_ONLY_TOOLS.has(toolName);
  if (scope === "worker") return !COORDINATOR_ONLY_TOOLS.has(toolName);
  return !LEAN_DISALLOWED_TOOLS.has(toolName);
}

/** Normalizes ACP `filePath` alias to `path` for read_file/write_file, rejecting conflicts fail-closed. */
export function normalizeFileArgs(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
  if (toolName !== "read_file" && toolName !== "write_file") return args;
  if (!Object.hasOwn(args, "filePath")) return args;
  if (typeof args.filePath !== "string" || !args.filePath.trim()) {
    throw new McpValidationError("Path required.");
  }
  if (Object.hasOwn(args, "path") && args.path !== args.filePath) {
    throw new McpValidationError("Conflicting path and filePath. Nothing executed.");
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key !== "filePath") out[key] = value;
  }
  out.path = args.filePath;
  return out;
}

/** Evaluates specLocked fail-closed: lean is always locked, throwing getter locks (L-009). */
export function evaluateSpecLocked(scope: SessionScope, specLocked: boolean | (() => boolean)): boolean {
  if (scope === "lean") return true;
  if (typeof specLocked === "boolean") return specLocked;
  try {
    return specLocked() === true;
  } catch {
    return true;
  }
}

/** Checks whether a tool call writes into spec/ (fail-closed when cwd is missing under specLocked). */
export function violatesSpecGuard(toolName: string, args: Record<string, unknown>, cwd: string | undefined): boolean {
  if (SPEC_FILE_WRITE_TOOLS.has(toolName)) {
    if (!cwd || !cwd.trim()) return true;
    const candidate = [args.path, args.file_path, args.notebook_path].find(
      (v): v is string => typeof v === "string" && v.trim() !== "",
    );
    return candidate ? inSpec(candidate, cwd) : false;
  }
  if (SPEC_SHELL_TOOLS.has(toolName)) {
    if (!cwd || !cwd.trim()) return true;
    return typeof args.command === "string" && shellWritesSpec(args.command, cwd);
  }
  return false;
}

export function isJsonContentType(raw: string | undefined): boolean {
  if (!raw) return false;
  const mediaType = raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json";
}

export function formatBuiltInResult(raw: unknown): McpToolCallResult {
  if (isPlainObject(raw) && Array.isArray(raw.content)) {
    return {
      content: raw.content.map((item) => (isPlainObject(item) ? item : { type: "text", text: String(item) })),
      isError: raw.isError === true,
    };
  }
  const text = typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
  return { content: [{ type: "text", text }], isError: false };
}

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(payload));
}

export function sendRpcError(
  res: ServerResponse,
  id: unknown,
  code: number,
  message: string,
  httpStatus = 200,
): void {
  sendJson(res, httpStatus, { jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}
