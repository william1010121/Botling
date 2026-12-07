import "./theme";
import "./input-trace-shell";
import "./ui-zoom";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { CORE_STARTUP_FAILED } from "../contract/pilot";
import { Client, RequestFailed, type Bridge } from "./client";
import { WorkspaceStore } from "./store";

const bridge = (window as unknown as { botling?: Bridge }).botling;
const root = createRoot(document.getElementById("root")!);

if (!bridge) {
  root.render(<div className="banner">Botling's bridge is missing: open this page in the app.</div>);
} else {
  const client = new Client(bridge);
  const store = new WorkspaceStore((botId, haveComponents) => client.request({ type: "chat.snapshot", ...(botId ? { botId } : {}), ...(haveComponents ? { haveComponents } : {}) }), (botId, before, until) => client.request({ type: "chat.history", botId, before, ...(until ? { until } : {}) }));
  client.onEvent((event) => store.receive(event));
  // For end-to-end tests and diagnostics.
  (window as unknown as { __botlingStore: WorkspaceStore }).__botlingStore = store;
  void store.resync().catch((error: unknown) => {
    if (!(error instanceof RequestFailed) || error.error.code !== "core_unavailable" ||
        !error.error.message.startsWith(CORE_STARTUP_FAILED)) throw error;
    root.render(<App client={client} store={store} startupError={error.error.message} />);
  });
  root.render(<App client={client} store={store} />);
}
