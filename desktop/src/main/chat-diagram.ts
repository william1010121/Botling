import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { isChatDiagram, isDiagramSource, type ChatDiagram } from "../contract/chat-diagram";

const RENDER_TIMEOUT = 5_000;
const MAX_ACTIVE = 2;

export function isChatDiagramSender(
  event: { sender: { id: number; mainFrame: { url: string } }; senderFrame: { url: string } | null },
  appContents: ReadonlySet<number>,
  shellUrl: string,
): boolean {
  const { sender, senderFrame } = event;
  return appContents.has(sender.id) && senderFrame !== null && senderFrame === sender.mainFrame && senderFrame.url === shellUrl;
}

export function createChatDiagramRenderer(builtinPluginsDir: string) {
  // Always the shipped bundle. The source can select neither executable code nor an asset path.
  const entry = join(builtinPluginsDir, "botling.report", "build-report.cjs");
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
