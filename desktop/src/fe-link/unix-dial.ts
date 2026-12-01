// The front-end link's dial over botlingd's local Unix socket (protocol v1 §5.2, §6.1): each frame is a 4-byte
// big-endian length and the JSON text. Node only (no Electron), so tests run it against a plain `net` server.
import { createConnection } from "node:net";
import { FrameSplitter, packFrame } from "../protocol/frame";
import type { Dial } from "./link-types";

export interface UnixDialOptions {
  path: string;
  /** Told why a dial failed (ENOENT / ECONNREFUSED: no server listening). */
  onError?: (error: NodeJS.ErrnoException) => void;
}

export function unixDial(options: UnixDialOptions): Dial {
  return (handlers) => {
    const socket = createConnection(options.path);
    const splitter = new FrameSplitter();
    let closed = false;
    const close = (detail?: string) => {
      if (closed) return;
      closed = true;
      socket.off("connect", onConnect);
      socket.off("data", onData);
      socket.destroy();
      handlers.close(detail);
    };
    const onConnect = () => { if (!closed) handlers.open(); };
    const onData = (chunk: Buffer) => {
      if (closed) return;
      const split = splitter.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      if (!split.ok) { close(split.detail); return; }
      for (const frame of split.frames) { if (closed) return; handlers.frame(frame); }
    };
    const onError = (error: NodeJS.ErrnoException) => {
      if (closed) return;
      try { options.onError?.(error); }
      finally { close(error.code ?? error.message); }
    };
    socket.once("connect", onConnect);
    socket.on("data", onData);
    // Keep the error listener through Node's close event: destroy can still be followed by a queued error.
    socket.on("error", onError);
    socket.once("close", () => {
      socket.off("error", onError);
      close("closed");
    });
    return {
      send(frame: string) { if (!closed) socket.write(packFrame(frame)); },
      // FeLink calls this from its session scope. The admin CLI uses the same synchronous close port.
      close() { close("closed by the front end"); },
    };
  };
}
