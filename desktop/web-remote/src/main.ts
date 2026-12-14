// Remote v1 page entry (docs/remote-v1.md): served by the user's own relay at /, talks to /ws on the same origin.
import { RemoteApp } from "./app";
import { HostConnection, pair } from "./client";
import { PageStore } from "./store";

const url = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`;
const app = new RemoteApp(document.getElementById("app")!, {
  store: new PageStore(localStorage),
  url,
  connect: (pairing, options) => new HostConnection(pairing, options),
  pair,
  // The pairing secret is in the fragment (never sent to a server): read it once, then take it out of the address bar.
  takeFragment: () => {
    const fragment = location.hash;
    if (fragment) history.replaceState(null, "", location.pathname + location.search);
    return fragment;
  },
});
for (const event of ["online", "focus", "pageshow"]) addEventListener(event, () => app.resume());
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") app.resume(); });
