// Headless `__claude-history` helper bridged through `t3-bridge/loader.ts` so `main-v3/main.ts`
// never imports Effect or `t3-providers.mjs` directly (Botling 4 Phase 1B-1).
import { loadT3Providers } from "./loader";

export const CLAUDE_HISTORY_METHODS = [
  "forkSession",
  "getSessionMessages",
  "getSubagentMessages",
] as const;

export type ClaudeHistoryMethod = (typeof CLAUDE_HISTORY_METHODS)[number];

const ALLOWED_METHODS: ReadonlySet<string> = new Set(CLAUDE_HISTORY_METHODS);
const MAX_SESSION_ID_LENGTH = 256;
const SECRET_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+|gh[pousr]_[A-Za-z0-9_]{8,}|AIza[A-Za-z0-9_-]{12,})\b/gi;

export interface ValidatedClaudeHistoryArgs {
  method: ClaudeHistoryMethod;
  sessionId: string;
  rawOptions: string;
}

export interface ClaudeHistoryOptions {
  outDir?: string;
  worker?: (
    method: string | undefined,
    sessionId: string | undefined,
    rawOptions: string | undefined,
  ) => Promise<void | string>;
}

export interface ClaudeHistoryCliOptions extends ClaudeHistoryOptions {
  writeStdout?: (text: string) => void;
  writeStderr?: (text: string) => void;
}

/** Validates `[method, sessionId, rawOptions?]` fail-closed without leaking input contents on JSON errors. */
export function validateClaudeHistoryArgs(argv: readonly string[]): ValidatedClaudeHistoryArgs {
  const [method, sessionId, rawOptions] = argv;
  if (typeof method !== "string" || !ALLOWED_METHODS.has(method)) {
    throw new Error("Invalid Claude history method.");
  }
  if (
    typeof sessionId !== "string" ||
    sessionId.trim().length === 0 ||
    sessionId.length > MAX_SESSION_ID_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(sessionId)
  ) {
    throw new Error("Claude history session id is required.");
  }

  let normalizedOptions = "{}";
  if (rawOptions !== undefined) {
    if (typeof rawOptions !== "string") {
      throw new Error("Invalid Claude history options JSON.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawOptions);
    } catch {
      // L-015: never quote raw JSON parser errors, which may include parts of the input string.
      throw new Error("Invalid Claude history options JSON.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid Claude history options JSON.");
    }
    normalizedOptions = rawOptions;
  }

  return {
    method: method as ClaudeHistoryMethod,
    sessionId: sessionId.trim(),
    rawOptions: normalizedOptions,
  };
}

/** Produces one clean, bounded error line with control chars collapsed and secrets/raw options redacted. */
export function sanitizeClaudeHistoryError(error: unknown, rawOptions?: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  let clean = raw.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
  if (rawOptions && rawOptions.length > 2 && rawOptions !== "{}") {
    clean = clean.split(rawOptions).join("[redacted]");
  }
  clean = clean.replace(SECRET_PATTERN, "[redacted]").trim();
  if (!clean) return "Claude history operation failed.";
  return clean.slice(0, 200);
}

/** Runs `runClaudeHistoryWorker`, capturing its stdout JSON output and sanitizing any errors. */
export async function runClaudeHistory(
  argv: readonly string[],
  options: ClaudeHistoryOptions = {},
): Promise<string> {
  const valid = validateClaudeHistoryArgs(argv);
  const worker = options.worker ?? (await loadT3Providers({ outDir: options.outDir })).runClaudeHistoryWorker;

  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const captureWrite = (
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ): boolean => {
    const encoding = typeof encodingOrCb === "string" ? encodingOrCb : "utf8";
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(encoding));
    const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
    done?.(null);
    return true;
  };

  process.stdout.write = captureWrite as typeof process.stdout.write;
  try {
    const returned = await worker(valid.method, valid.sessionId, valid.rawOptions);
    return typeof returned === "string" ? returned : chunks.join("");
  } catch (error) {
    throw new Error(sanitizeClaudeHistoryError(error, valid.rawOptions));
  } finally {
    process.stdout.write = origWrite;
  }
}

/** CLI wrapper invoked by `main-v3/main.ts` for `__claude-history`; writes JSON to stdout or sanitized error to stderr. */
export async function runClaudeHistoryCli(
  argv: readonly string[],
  options: ClaudeHistoryCliOptions = {},
): Promise<number> {
  const writeStdout = options.writeStdout ?? ((text: string) => { process.stdout.write(text); });
  const writeStderr = options.writeStderr ?? ((text: string) => { process.stderr.write(text); });
  try {
    const json = await runClaudeHistory(argv, options);
    writeStdout(json);
    return 0;
  } catch (error) {
    writeStderr(`claude-history: ${sanitizeClaudeHistoryError(error, argv[2])}\n`);
    return 1;
  }
}
