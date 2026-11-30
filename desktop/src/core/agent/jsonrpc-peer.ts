// One JSON-RPC 2.0 peer over a newline-delimited transport: id → pending-reply map, timeouts, notifications and
// incoming requests. The one-shot probe clients use it; the long-lived clients keep their own for now.
import { ndjsonLines } from "./ndjson";

export interface JsonRpcTransport {
  /** Writes one message; the transport adds the newline. May throw when the pipe is gone. */
  write(line: string): void;
  /** Registers the one reader of raw bytes (a Buffer or string chunk). */
  onData(handler: (chunk: Buffer | string) => void): void;
}

/** The remote side answered with an `error` object. */
export class JsonRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); this.name = "JsonRpcError"; }
}
export class JsonRpcTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) { super(`${method} timed out after ${timeoutMs} ms`); this.name = "JsonRpcTimeoutError"; }
}

type Message = Record<string, unknown>;
type Settle = (error: Error | null, result?: unknown) => void;
interface Pending { settle: Settle; timer: ReturnType<typeof setTimeout> | null }

export interface JsonRpcPeerOptions {
  maxLineBytes: number;
  /** A line over `maxLineBytes` was dropped. */
  onOversize?: () => void;
  /** A line that is not a JSON object. Ignored by default; a probe that must fail on garbage says so here. */
  onMalformed?: (line: string) => void;
  /** A reply whose id is not pending (unknown, duplicate, already timed out): dropped after this call. */
  onUnmatched?: (message: Message) => void;
  onNotification?: (method: string, params: unknown) => void;
  /** Answers a request from the remote side. Return the result; throw `JsonRpcError` to send that error. No handler: -32601. */
  onRequest?: (method: string, params: unknown) => unknown;
}

const isId = (value: unknown): value is number | string => typeof value === "number" || typeof value === "string";

export class JsonRpcPeer {
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private closed: Error | null = null;
  private readonly transport: JsonRpcTransport;
  private readonly options: JsonRpcPeerOptions;

  constructor(transport: JsonRpcTransport, options: JsonRpcPeerOptions) {
    this.transport = transport;
    this.options = options;
    const lines = ndjsonLines({ maxLineBytes: options.maxLineBytes, onLine: line => this.receive(line), onOversize: options.onOversize });
    transport.onData(chunk => lines.push(chunk));
  }

  /** Same as `request`, but `done` runs synchronously when the reply is read, so a caller can send its next request in order. */
  requestWith(method: string, params: unknown, options: { timeoutMs?: number }, done: Settle): void {
    if (this.closed) { done(this.closed); return; }
    const id = this.nextId++;
    const entry: Pending = { settle: done, timer: null };
    if (options.timeoutMs !== undefined) {
      entry.timer = setTimeout(() => { if (this.pending.delete(id)) done(new JsonRpcTimeoutError(method, options.timeoutMs!)); }, options.timeoutMs);
    }
    this.pending.set(id, entry);
    try { this.send({ id, method, params }); }
    catch (error) {
      if (this.pending.delete(id)) { if (entry.timer) clearTimeout(entry.timer); done(error instanceof Error ? error : new Error(String(error))); }
    }
  }

  request<T = unknown>(method: string, params?: unknown, options: { timeoutMs?: number } = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => this.requestWith(method, params, options, (error, result) => error ? reject(error) : resolve(result as T)));
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    try { this.send({ method, params }); } catch { /* The pipe is gone: the owner sees it through its own close handling. */ }
  }

  /** Rejects every pending request with `reason` and ignores the transport from now on. Safe to call twice. */
  close(reason: Error | string = "closed"): void {
    if (this.closed) return;
    this.closed = reason instanceof Error ? reason : new Error(reason);
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const entry of all) { if (entry.timer) clearTimeout(entry.timer); entry.settle(this.closed); }
  }

  get pendingCount(): number { return this.pending.size; }

  private send(message: Message): void {
    this.transport.write(JSON.stringify({ jsonrpc: "2.0", ...message }));
  }

  private receive(line: string): void {
    if (this.closed) return; // A close() inside this chunk stops the lines still queued behind it.
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { this.options.onMalformed?.(line); return; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { this.options.onMalformed?.(line); return; }
    const message = parsed as Message;
    if (typeof message.method === "string") {
      if (isId(message.id)) this.answer(message.id, message.method, message.params);
      else this.options.onNotification?.(message.method, message.params);
      return;
    }
    const entry = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
    if (!entry) { this.options.onUnmatched?.(message); return; }
    this.pending.delete(message.id as number);
    if (entry.timer) clearTimeout(entry.timer);
    if (message.error) {
      const error = message.error as { code?: unknown; message?: unknown; data?: unknown };
      entry.settle(new JsonRpcError(typeof error.code === "number" ? error.code : -32603, typeof error.message === "string" ? error.message : "JSON-RPC error", error.data));
    } else entry.settle(null, message.result);
  }

  private answer(id: number | string, method: string, params: unknown): void {
    let reply: Message;
    try {
      if (!this.options.onRequest) throw new JsonRpcError(-32601, "Method not found");
      reply = { id, result: this.options.onRequest(method, params) ?? null };
    } catch (error) {
      reply = { id, error: error instanceof JsonRpcError ? { code: error.code, message: error.message } : { code: -32603, message: "Internal error" } };
    }
    try { this.send(reply); } catch { /* The pipe is gone. */ }
  }
}

/** The transport of a child process with piped stdin/stdout. Writes to a closed stdin are dropped (the child's own close event reports it). */
export function stdioTransport(child: {
  stdin: { writable: boolean; write(data: string): unknown };
  stdout: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown };
}): JsonRpcTransport {
  return {
    write: line => { if (child.stdin.writable) child.stdin.write(line + "\n"); },
    onData: handler => { child.stdout.on("data", handler); },
  };
}
