import { useLayoutEffect, useRef, useState } from "react";
import type { PilotHtmlRender } from "../../contract/pilot";
import { pilotHtmlOrigin } from "../../contract/pilot-wire";
import { PluginSandboxFrame } from "../plugin-sandbox-frame";

export function htmlRenderHeight(event: MessageEvent, source: Window | null) {
  if (!source || event.source !== source || event.origin !== "null" ||
      event.data?.type !== "botling-html-height") return;
  const { height } = event.data;
  if (Number.isSafeInteger(height) && height >= 0) return Math.max(1, Math.min(height, 4096));
}

function HtmlRenderFrame({ machineId, projectId, id, title }: PilotHtmlRender & { machineId: string; projectId: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(160);
  useLayoutEffect(() => {
    const resize = (event: MessageEvent) => {
      const next = htmlRenderHeight(event, frame.current?.contentWindow ?? null);
      if (next !== undefined) setHeight(next);
    };
    window.addEventListener("message", resize);
    return () => window.removeEventListener("message", resize);
  }, []);
  return <PluginSandboxFrame frameRef={frame} className="pilot-html-render" title={title}
    url={`${pilotHtmlOrigin}/${machineId}/${projectId}/${id}`} style={{ height }} />;
}

export function HtmlRenders({ machineId, projectId, renders }: {
  machineId: string; projectId: string; renders?: readonly PilotHtmlRender[];
}) {
  return renders?.map((ref) => <HtmlRenderFrame key={ref.id} machineId={machineId} projectId={projectId} {...ref} />);
}
