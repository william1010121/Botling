import { Transform, type PassThrough, type Readable } from "node:stream";
import { endTree, type ManagedProcess, type TerminateResult } from "../../process/tree";
import { MAX_CLI_LINE_CHARS } from "../runner";
import type { StreamItem } from "../stream";
import type { T3ClaudeSession } from "./claude-session";
import type { ClaudeSdkMcpTurns } from "./claude-sdk-mcp";
import type { ClaudeSdkQuery } from "../../../../vendor/t3/t3-providers";

interface ClaudeResultBoundary {
  bound: Promise<void>;
  projected: Promise<void>;
}

export interface ClaudeTransport {
  sessionId: string;
  resume: boolean;
  fork: boolean;
  input: Readable;
  adapter?: { session: T3ClaudeSession; frames: PassThrough; started: boolean };
  frame?: { message: unknown; items: StreamItem[]; complete: () => void };
  resultBoundary?: ClaudeResultBoundary;
  query?: ClaudeSdkQuery;
  sdkMcp?: ClaudeSdkMcpTurns;
  process?: ManagedProcess;
  setupComplete: boolean;
  printed: boolean;
  sessionConfirmed: boolean;
  resumeStarted: boolean;
  resumeMismatch?: boolean;
  missingResume?: "result" | "stderr";
  nativeApprovals: Set<string>;
  retired: boolean;
  interruptEnded?: () => void;
  termination?: TransportTermination;
}

interface TransportTermination {
  confirmed: Promise<void>;
  confirm: () => void;
  finished: boolean;
  attempt?: Promise<TerminateResult>;
  probe?: ReturnType<typeof setInterval>;
}

export function within<T>(pending: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Claude control request timed out.")), ms);
    timer.unref();
    void pending.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Cap the byte stream before handing it to the SDK's NDJSON parser. */
export function limitClaudeOutput(authority: ClaudeSdkMcpTurns | undefined, onOverflow: () => void) {
  let pending = 0;
  let line: Buffer[] = [];
  return new Transform({
    transform: (chunk: Buffer, _encoding, done) => {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start);
        const end = newline < 0 ? chunk.length : newline;
        pending += end - start;
        if (pending > MAX_CLI_LINE_CHARS) {
          onOverflow();
          return done();
        }
        if (authority) {
          line.push(chunk.subarray(start, end));
          if (newline >= 0) {
            try {
              const raw = Buffer.concat(line, pending).toString("utf8").trim();
              if (raw) authority.observe(JSON.parse(raw));
            }
            catch { authority.revoke(); }
            line = [];
          }
        }
        if (newline < 0) break;
        pending = 0;
        start = newline + 1;
      }
      done(null, chunk);
    },
  });
}

export async function tryEndClaudeTransport(transport: ClaudeTransport, state: TransportTermination, graceMs: number): Promise<TerminateResult> {
  const process = transport.process;
  const terminate = () => Promise.resolve().then(() => process?.terminate({ graceMs }) ?? { killed: [], forced: false });
  const gone = () => {
    try { return process ? process.gone?.() : true; }
    catch { return false; }
  };
  const confirm = () => {
    if (state.finished) return;
    state.finished = true;
    clearInterval(state.probe);
    state.confirm();
  };
  const attempt = terminate();
  const result = await attempt.catch(() => ({ killed: [], forced: false, alive: true }));
  if (await endTree({ terminate, gone }, graceMs, attempt)) confirm();
  if (state.finished) return { killed: result.killed, forced: result.forced };

  // A child can close before the last process in its group exits. Keep tracking the tree until it is gone.
  state.probe ??= setInterval(() => { if (gone() === true) confirm(); }, 250).unref();
  state.attempt = undefined;
  return { ...result, alive: true };
}
