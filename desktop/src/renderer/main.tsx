import "./theme";
import "./input-trace-shell";
import "./ui-zoom";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { Client, type Bridge } from "./client";
import { reportStartup } from "./startup-report";
import { WorkspaceStore } from "./store";

const bridge = (window as unknown as { botling?: Bridge }).botling;
const root = createRoot(document.getElementById("root")!);

if (!bridge) {
  root.render(<div className="banner">Botling's bridge is missing: open this page in the app.</div>);
} else {
  const client = new Client(bridge);
  const startup = reportStartup((botId?: string, haveComponents?: string, switchTrace?: string) => client.request({
    type: "chat.snapshot", ...(botId ? { botId } : {}), ...(haveComponents ? { haveComponents } : {}), ...(switchTrace ? { switchTrace } : {}),
  }), () => store, bridge.startupMark ? (name) => bridge.startupMark!(name) : undefined, (run) => requestAnimationFrame(() => run()));
  const store: WorkspaceStore = new WorkspaceStore(startup.fetch, (botId, before, until) => client.request({ type: "chat.history", botId, before, ...(until ? { until } : {}) }));
  client.onEvent((event) => store.receive(event));
  // For end-to-end tests and diagnostics.
  (window as unknown as { __botlingStore: WorkspaceStore }).__botlingStore = store;
  startup.watch();
  void store.resync();
  root.render(<App client={client} store={store} />);
}
