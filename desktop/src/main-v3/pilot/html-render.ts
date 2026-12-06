import { pilotFrameScheme, pilotHtmlOrigin, pilotHtmlScheme, pilotOrigin } from "../../contract/pilot-wire";
import type { PilotSocket } from "./socket";

const prefix = pilotHtmlOrigin + "/";
const csp = [
  "sandbox allow-scripts", "default-src 'none'", "base-uri 'none'", "form-action 'none'",
  "object-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  "img-src data:", `frame-ancestors ${pilotOrigin}`,
].join("; ");

export function pilotHtmlRequest(url: string) {
  if (!url.startsWith(prefix)) return;
  const match = /^([A-Za-z0-9_-]{1,64})\/([a-f0-9]{64})$/.exec(url.slice(prefix.length));
  if (match) return `/api/bots/${match[1]}/html-renders/${match[2]}`;
}

// Pilot uses the dedicated profile and local protocols for its shell, attachments and frames.
const pilotSchemes = new Set(["botling-pilot", pilotFrameScheme, pilotHtmlScheme, "data", "blob", "about"]);

export function allowPilotResource(url: string) {
  return pilotSchemes.has(url.split(":", 1)[0]);
}

export async function servePilotHtml(request: Request, socket?: Pick<PilotSocket, "html">) {
  const path = request.method === "GET" && pilotHtmlRequest(request.url);
  if (!path) return new Response(null, { status: 404 });
  const result = await socket?.html(path);
  if (!result?.ok) return new Response(null, { status: result?.status ?? 503 });
  return new Response(new Uint8Array(result.bytes), {
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": csp,
      "X-Content-Type-Options": "nosniff", "X-DNS-Prefetch-Control": "off",
      "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), usb=(), display-capture=()",
    },
  });
}
