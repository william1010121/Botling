import { createConnection, type Socket } from "node:net";

/** True when something accepts connections on `path`. */
export function socketAnswers(path: string, timeoutMs = 1_000): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (answer: boolean) => { if (done) return; done = true; socket.destroy(); resolve(answer); };
    const socket: Socket = createConnection(path);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    setTimeout(() => finish(false), timeoutMs).unref?.();
  });
}
