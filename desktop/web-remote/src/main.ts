// Remote v1 page entry (docs/remote-v1.md): served by the user's own relay at /, talks to /ws on the same origin.
import { RemoteApp } from "./app";
import { HostConnection, pair } from "./client";
import { idbBackend, OfflineCache } from "./offline";
import { PageStore, type LockFn } from "./store";
import { keepPageCurrent } from "./update";

const url = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`;
// One lock per unconfirmed action across this origin's tabs (Web Locks); a page without it falls back to its own lock,
// which does not cover other tabs (what that allows: store.ts).
const locks = (navigator as unknown as { locks?: { request<T>(name: string, fn: () => Promise<T> | T): Promise<T> } }).locks;
const lock: LockFn | undefined = locks ? (name, fn) => locks.request(name, fn) : undefined;
const app = new RemoteApp(document.getElementById("app")!, {
  store: new PageStore(localStorage, lock),
  offline: new OfflineCache(typeof indexedDB === "undefined" ? null : idbBackend(indexedDB)),
  url,
  connect: (pairing, options) => new HostConnection(pairing, options),
  pair,
  nav: {
    push: () => history.pushState({ chat: true }, ""),
    back: () => history.back(),
    onChat: () => (history.state as { chat?: boolean } | null)?.chat === true,
    onPop: (run) => addEventListener("popstate", run),
  },
  standalone: (navigator as unknown as { standalone?: boolean }).standalone === true || matchMedia("(display-mode: standalone)").matches,
  // The pairing secret is in the fragment (never sent to a server): read it once, then take it out of the address bar.
  takeFragment: () => {
    const fragment = location.hash;
    if (fragment) history.replaceState(null, "", location.pathname + location.search);
    return fragment;
  },
});
for (const event of ["online", "focus", "pageshow"]) addEventListener(event, () => app.resume());
addEventListener("offline", () => app.netDown());
addEventListener("pagehide", () => app.pause());
// In front: caught up at once and every 30 s per host; hidden: no catch-up reads (notices still read what they name).
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") app.resume(); else app.pause(); });
keepPageCurrent(() => app.pairBusy || app.pairLink !== null || !!document.querySelector<HTMLInputElement>(".sheet-other")?.value);
// iOS shows a pressed state (`:active`) only on a page that listens for touches.
document.addEventListener("touchstart", () => undefined, { passive: true });
