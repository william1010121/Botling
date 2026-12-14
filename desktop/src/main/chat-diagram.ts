import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { CHAT_DIAGRAM_CHANNEL, isChatDiagram, isDiagramSource, type ChatDiagram } from "../contract/chat-diagram";

const RENDER_TIMEOUT = 5_000;
const MAX_ACTIVE = 2;

export function isChatDiagramSender(
  event: { sender: { id: number; mainFrame: { url: string } }; senderFrame: { url: string } | null },
  appContents: ReadonlySet<number>,
  shellUrl: string,
): boolean {
  const { sender, senderFrame } = event;
  return appContents.has(sender.id) && senderFrame !== null && senderFrame.url === shellUrl && senderFrame === sender.mainFrame;
}

type DiagramSenderEvent = Parameters<typeof isChatDiagramSender>[0];
type DiagramIpc = { handle(channel: string, handler: (event: DiagramSenderEvent, source: unknown) => unknown): void };

export function registerChatDiagramIpc(
  ipc: DiagramIpc,
  appContents: ReadonlySet<number>,
  shellUrl: string,
  render: (source: unknown) => Promise<ChatDiagram | null>,
): void {
  ipc.handle(CHAT_DIAGRAM_CHANNEL, (event, source) => {
    if (!isChatDiagramSender(event, appContents, shellUrl)) return null;
    return render(source);
  });
}

/**
 * The folder of the chat diagram worker and its fonts (build.mjs buildChatVisual): packaged, beside app.asar where
 * electron-builder.config.cjs ships `out/chat-visual` as the extraResource `chat-visual`; a dev run, `out/chat-visual`
 * under the desktop folder.
 */
export function chatVisualDir(where: { isPackaged: boolean; resourcesPath: string; root: string }): string {
  return where.isPackaged ? join(where.resourcesPath, "chat-visual") : join(where.root, "out", "chat-visual");
}

/** `chatVisualDir`: the shipped chat-visual folder (see `chatVisualDir()`). */
export function createChatDiagramRenderer(chatVisualDir: string) {
  // Always the shipped bundle. The source can select neither executable code nor an asset path.
  const entry = join(chatVisualDir, "chat-diagram.cjs");
  let active = 0;
  return async (source: unknown): Promise<ChatDiagram | null> => {
    if (!isDiagramSource(source) || active >= MAX_ACTIVE) return null;
    ++active;
    let worker: Worker | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      worker = new Worker(entry, {
        workerData: source, env: {}, execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 96, stackSizeMb: 4 },
      });
      const job = worker;
      return await new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), RENDER_TIMEOUT);
        job.once("message", (value: unknown) => resolve(isChatDiagram(value) ? value : null));
        job.once("error", () => resolve(null));
        job.once("exit", () => resolve(null));
      });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      try { await worker?.terminate(); } catch { /* already closed */ } finally { --active; }
    }
  };
}
