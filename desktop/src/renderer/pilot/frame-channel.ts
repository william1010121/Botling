import { frameReply, parseFrameRequest } from "../../../../Web/src/frame-protocol";
import { pilotFrameCall, type PilotFrameCall, type PilotResult } from "../../contract/pilot";

export type FrameScope = Omit<PilotFrameCall, "command" | "params">;
export type PendingCall = { id: number; call: PilotFrameCall };

export function connectPilotFrame(
  frame: Window, scope: FrameScope, commands: readonly string[], data: unknown,
  propose: (request: PendingCall) => void,
) {
  const { port1, port2 } = new MessageChannel();
  const nonce = crypto.randomUUID();
  let ready = false;
  let closed = false;
  let active: number | undefined;
  let nextRequest = 0;
  port1.onmessageerror = () => close();
  port1.onmessage = ({ data: incoming }) => {
    if (closed) return;
    if (!ready) {
      if (incoming !== nonce) return close();
      ready = true;
      port1.postMessage({ ccb: "event", name: "ready", data });
      return;
    }
    const now = performance.now();
    if (now < nextRequest || active !== undefined) return;
    nextRequest = now + 250;
    const request = parseFrameRequest(incoming);
    if (request?.ccb !== "call") return;
    if (!commands.includes(request.method)) {
      port1.postMessage(frameReply(request.id, false, 403));
      return;
    }
    try {
      const params = JSON.stringify(request.params);
      if (params === undefined || new TextEncoder().encode(params).length > 60 * 1024) {
        port1.postMessage(frameReply(request.id, false, 413));
        return;
      }
      const parsed = pilotFrameCall.safeParse({ ...scope, command: request.method, params: JSON.parse(params) });
      if (!parsed.success) throw new Error("Invalid frame call");
      active = request.id;
      propose({ id: request.id, call: parsed.data });
    } catch {
      port1.postMessage(frameReply(request.id, false, 400));
    }
  };
  frame.postMessage({ ccb: "pilot-connect", nonce }, "*", [port2]);
  function close() {
    closed = true;
    port1.close();
  }
  return {
    close,
    reply(id: number, result: PilotResult) {
      if (closed || active !== id) return;
      active = undefined;
      port1.postMessage(frameReply(id, result.ok, result.ok ? result.value : result.status));
    },
  };
}
