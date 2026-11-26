// The CLI's side of the local socket for `admin` requests (`botlingd plugins`): a front end like any other on
// botlingd's Unix socket (hello with the local token), which sends `admin` and receives `res`. It dials with the
// desktop window's own local-socket dial (main-v3/unix-dial.ts), so botlingd's only socket writer stays session.ts.
import { randomBytes } from "node:crypto";
import type { FeSocket } from "../fe-link";
import { unixDial } from "../main-v3/unix-dial";
import { decodeFrame, encodeFrame, type AdminOp, type Message } from "../protocol";

export interface CliIo {
  out(line: string): void;
  /** One line typed by the user (null when the input ended). Pass `{ secret: true }` to mute TTY echo. */
  ask(prompt: string, options?: { secret?: boolean }): Promise<string | null>;
}

const LOCAL = { local: true } as const;

export class AdminRefused extends Error {
  /** The error code prefix (`code: detail`) when the server sent one, else null. */
  readonly code: string | null;
  /** The refusal detail without the `code: ` prefix when present. */
  readonly detail: string;

  constructor(message: string, code?: string | null) {
    super(message);
    this.name = "AdminRefused";
    if (code !== undefined) {
      this.code = code;
      this.detail = message;
      return;
    }
    const match = /^([a-z][a-z0-9-]*): (.*)$/s.exec(message);
    this.code = match ? match[1]! : null;
    this.detail = match ? match[2]! : message;
  }
}

export class AdminClient {
  private readonly waiting = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private welcomed: (() => void) | null = null;
  private failed: ((error: Error) => void) | null = null;
  private closedFlag = false;
  private n = 0;

  private socket: FeSocket | null = null;

  private constructor() {}

  /** Connects and says hello with the local token. */
  static async connect(path: string, token: string, timeoutMs = 10_000): Promise<AdminClient> {
    const client = new AdminClient();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error("botlingd did not answer on its socket")); client.close(); }, timeoutMs);
      timer.unref?.();
      client.welcomed = () => { clearTimeout(timer); resolve(); };
      client.failed = (error) => { clearTimeout(timer); reject(error); };
      client.socket = unixDial({ path })({
        open: () => {
          client.send({
            t: "hello", deviceId: "botlingd-cli", feVersion: "3.0.0", protocol: 1, originEpoch: randomBytes(16).toString("hex"),
            cursors: {}, outbox: [], want: [], token,
          } as Message);
        },
        frame: (frame) => client.onFrame(frame),
        close: (detail) => client.fail(new Error(`botlingd closed the session${detail ? ` (${detail})` : ""}`)),
      });
    });
    return client;
  }

  get closed(): boolean { return this.closedFlag; }

  /** One admin request; resolves with the `res` result, rejects with AdminRefused for an error `res`. */
  request(op: AdminOp, timeoutMs = 60_000): Promise<unknown> {
    const req = `a${++this.n}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(req); reject(new Error(`no answer to ${op.op}`)); }, timeoutMs);
      timer.unref?.();
      this.waiting.set(req, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
      try {
        this.send({ t: "admin", req, op } as Message);
      } catch (error) {
        this.waiting.delete(req);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  close(): void {
    this.closedFlag = true;
    this.socket?.close();
  }

  private send(message: Message): void {
    const encoded = encodeFrame(message, "fe", LOCAL);
    if (!encoded.ok) throw new AdminRefused(encoded.detail, null);
    this.socket?.send(encoded.text);
  }

  private onFrame(frame: Uint8Array | string): void {
    const decoded = decodeFrame(frame, "server", LOCAL);
    if (decoded.ok) this.onMessage(decoded.message);
  }

  private onMessage(message: Message): void {
    switch (message.t) {
      case "welcome": this.welcomed?.(); this.welcomed = null; this.failed = null; return;
      case "res": {
        const waiter = this.waiting.get(message.req);
        if (!waiter) return;
        this.waiting.delete(message.req);
        if (message.ok) waiter.resolve(message.result);
        else waiter.reject(new AdminRefused(message.error.message));
        return;
      }
      case "bye": this.fail(new Error(`botlingd ended the session (${message.reason}${message.detail ? `: ${message.detail}` : ""})`)); return;
      default: return;
    }
  }

  private fail(error: Error): void {
    if (this.failed) { this.failed(error); this.failed = null; this.welcomed = null; }
    for (const waiter of this.waiting.values()) waiter.reject(error);
    this.waiting.clear();
    if (!this.closedFlag) { this.closedFlag = true; this.socket?.close(); }
  }
}
