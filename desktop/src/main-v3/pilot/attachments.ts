import { pilotId } from "../../contract/pilot";
import { pilotOrigin } from "../../contract/pilot-wire";
import type { PilotSocket } from "./socket";

const mime = "application/octet-stream";
const prefix = pilotOrigin + "/attachments/";

export async function servePilotAttachment(request: Request, lookup?: (machineId: string) => Pick<PilotSocket, "attachment"> | undefined) {
  const match = request.method === "GET" && request.url.startsWith(prefix)
    && /^([^/]+)\/([A-Za-z0-9_-]{1,64})\/([1-9]\d{0,15})\/(0|[1-9]\d{0,15})$/.exec(request.url.slice(prefix.length));
  if (!match) return new Response(null, { status: 404 });
  const [, machineId, projectId, messageId, id] = match;
  if (!pilotId.safeParse(machineId).success) return new Response(null, { status: 404 });
  if (![messageId, id].every((value) => Number.isSafeInteger(Number(value)))) return new Response(null, { status: 404 });
  const result = await lookup?.(machineId)?.attachment(projectId, messageId, id);
  if (!result?.ok) return new Response(null, { status: result?.status ?? 503 });
  return new Response(new Uint8Array(result.bytes), {
    headers: {
      "Content-Type": mime, "Content-Disposition": "attachment", "Cache-Control": "no-store",
      "Content-Security-Policy": "sandbox; default-src 'none'", "X-Content-Type-Options": "nosniff",
    },
  });
}
