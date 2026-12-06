import { pilotAssetPath, pilotId, pilotPluginId, pilotRevision } from "../../contract/pilot";
import { pilotFrameOrigin, pilotOrigin } from "../../contract/pilot-wire";
import { pilotHtmlRequest } from "./html-render";
import type { PilotSocket } from "./socket";

const mime = new Map([
  ["html", "text/html"], ["js", "text/javascript"], ["css", "text/css"],
  ["png", "image/png"], ["jpg", "image/jpeg"], ["webp", "image/webp"],
]);

export function pilotAssetRequest(url: string) {
  if (!url.startsWith(pilotFrameOrigin + "/")) return;
  const match = /^([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/.exec(url.slice(pilotFrameOrigin.length + 1));
  if (!match) return;
  const [, machineId, plugin, revision, file] = match;
  if (!pilotId.safeParse(machineId).success || !pilotPluginId.safeParse(plugin).success || !pilotRevision.safeParse(revision).success ||
    !pilotAssetPath.safeParse(file).success) return;
  const type = mime.get(file.split(".").at(-1) ?? "");
  if (type) return { machineId, path: `/api/plugins/${plugin}/revisions/${revision}/assets/${file}`, type,
    base: `${pilotFrameOrigin}/${machineId}/${plugin}/${revision}/` };
}

type PilotNavigationFrame = { parent: PilotNavigationFrame | null; url: string };

export function allowPilotFrameNavigation(
  main: PilotNavigationFrame,
  event: { isMainFrame: boolean; url: string; frame: PilotNavigationFrame | null; initiator?: PilotNavigationFrame | null },
) {
  if (event.isMainFrame || event.frame?.parent !== main) return false;
  if (!pilotHtmlRequest(event.url) && pilotAssetRequest(event.url)?.type !== "text/html") return false;
  return event.initiator === main || (!event.initiator && (!event.frame.url || event.frame.url === "about:blank"));
}

export async function servePilotAsset(request: Request, lookup?: (machineId: string) => Pick<PilotSocket, "asset"> | undefined) {
  const asset = request.method === "GET" && pilotAssetRequest(request.url);
  if (!asset) return new Response(null, { status: 404 });
  const result = await lookup?.(asset.machineId)?.asset(asset.path, asset.type);
  if (!result?.ok) return new Response(null, { status: result?.status ?? 503 });
  const csp = [
    "sandbox allow-scripts", "default-src 'none'", "base-uri 'none'", "form-action 'none'",
    `frame-ancestors ${pilotOrigin}`, `script-src ${asset.base}`, `style-src ${asset.base}`, `img-src ${asset.base}`,
  ].join("; ");
  return new Response(new Uint8Array(result.bytes), {
    headers: {
      "Content-Type": asset.type, "Content-Security-Policy": csp, "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
    },
  });
}
