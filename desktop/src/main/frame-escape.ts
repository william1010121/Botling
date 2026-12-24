// A report page's frame keeps its own keys (a sandboxed frame inside another: nothing there can tell the app page). Escape
// pressed in one is sent on to the app page, where the floating small report closes on it (renderer/TicketReport.tsx).
import type { WebContents } from "electron";

export function forwardFrameEscape(contents: WebContents): void {
  contents.on("before-input-event", (_event, input) => {
    if (input.type !== "keyDown" || input.key !== "Escape") return;
    // The report itself is a srcdoc frame inside the report page's frame.
    let frame = contents.focusedFrame;
    while (frame && !frame.url.startsWith("botling-card://")) frame = frame.parent;
    if (!frame) return;
    void contents.executeJavaScript(`window.dispatchEvent(new Event("botling:frame-escape"))`).catch(() => {});
  });
}
