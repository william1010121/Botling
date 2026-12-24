// A report page's frame keeps its own keys (a sandboxed frame inside another: nothing there can tell the app page). Escape
// pressed in one is sent on to the app page, where the floating small report closes on it (renderer/TicketReport.tsx).
import type { WebContents } from "electron";

export function forwardFrameEscape(contents: WebContents): void {
  contents.on("before-input-event", (_event, input) => {
    if (input.type !== "keyDown" || input.key !== "Escape") return;
    // The report itself is a srcdoc frame inside the report page's frame.
    let frame = contents.focusedFrame;
    // Or the chat page embedded in the floating report to show a step's replies.
    while (frame && !frame.url.startsWith("botling-card://") && !(frame.parent && frame.url.startsWith("botling-chat://"))) frame = frame.parent;
    if (!frame) return;
    void contents.executeJavaScript(`window.dispatchEvent(new Event("botling:frame-escape"))`).catch(() => {});
  });
}

/**
 * The same silence for a report's height. Its frame runs no script at all (sandbox=""), so nothing is run in it: main reads
 * the laid-out box of its document over the debugging protocol, detaches again, and tells the app page, so the floating
 * small report is only as tall as its content. No height (DevTools holds the debugger, say): the window takes the full one.
 */
export function forwardReportHeight(contents: WebContents): void {
  let turn = Promise.resolve();
  // Each report's frame is measured once: reading its whole tree again at every later frame load would cost for nothing.
  const measured = new Set<string>();
  contents.on("did-frame-finish-load", () => {
    turn = turn.then(async () => {
      const reports = contents.mainFrame.framesInSubtree.filter(frame => frame.url === "about:srcdoc"
        && frame.parent?.url.startsWith("botling-card://page/") && !measured.has(`${frame.processId}:${frame.routingId}`));
      if (!reports.length) return;
      // Only the page the floating window shows: other report pages (cards in the chat behind it) are left alone.
      const wanted: unknown = await contents.executeJavaScript(`document.querySelector(".ticket-report-body iframe")?.getAttribute("src")`);
      for (const frame of reports) {
        const page = frame.parent!.url;
        if (page !== wanted) continue;
        const height = await measure(contents, page);
        if (height === null) continue;
        measured.add(`${frame.processId}:${frame.routingId}`);
        const detail = JSON.stringify({ page, height });
        await contents.executeJavaScript(`window.dispatchEvent(new CustomEvent("botling:report-height",{detail:${detail}}))`);
      }
    }).catch(() => {});
  });
}

/** The frame is at times not listed or laid out the moment it says it loaded: asked a few times before giving up. */
async function measure(contents: WebContents, page: string): Promise<number | null> {
  for (let left = 3; ; left -= 1) {
    const height = await readHeight(contents, page).catch(() => null);
    if (height !== null || !left) return height;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

interface DomNode { nodeId: number; nodeName: string; children?: DomNode[]; contentDocument?: DomNode }

/** The height of the document framed inside the report page `url`, or null when it cannot be read. */
async function readHeight(contents: WebContents, url: string): Promise<number | null> {
  const protocol = contents.debugger;
  if (protocol.isAttached()) return null;
  protocol.attach("1.3");
  try {
    const { targetInfos } = await protocol.sendCommand("Target.getTargets") as { targetInfos: { targetId: string; type: string; url: string }[] };
    const target = targetInfos.find(info => info.type === "iframe" && info.url === url);
    if (!target) return null;
    const { sessionId } = await protocol.sendCommand("Target.attachToTarget", { targetId: target.targetId, flatten: true }) as { sessionId: string };
    const { root } = await protocol.sendCommand("DOM.getDocument", { depth: -1, pierce: true }, sessionId) as { root: DomNode };
    const inner = (node: DomNode, framed: boolean): DomNode | undefined => {
      if (framed && node.nodeName === "HTML") return node;
      if (node.contentDocument) return inner(node.contentDocument, true);
      for (const child of node.children ?? []) { const found = inner(child, framed); if (found) return found; }
      return undefined;
    };
    const html = inner(root, false);
    if (!html) return null;
    const { model } = await protocol.sendCommand("DOM.getBoxModel", { nodeId: html.nodeId }, sessionId) as { model: { height: number } };
    // One more pixel: the box comes rounded, and a fraction short shows a scrollbar.
    return Math.ceil(model.height) + 1;
  } finally {
    protocol.detach();
  }
}
