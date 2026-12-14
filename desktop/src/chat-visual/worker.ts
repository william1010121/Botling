// The chat diagram worker (bundled as out/chat-visual/chat-diagram.cjs): the main process starts it for one diagram
// (src/main/chat-diagram.ts) and it posts back the rendered diagram or null.
import { parentPort, workerData } from "node:worker_threads";
import { renderChatDiagramRequest } from "./chat-diagram";

if (parentPort) {
  const port = parentPort;
  void renderChatDiagramRequest(workerData).then(
    result => port.postMessage(result),
    () => port.postMessage(null),
  );
}
