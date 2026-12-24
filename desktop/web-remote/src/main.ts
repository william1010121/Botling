// Remote v1 page entry (docs/remote-v1.md): served by the user's own relay at /, talks to /ws on the same origin.
import { RemoteApp } from "./app";
import { HostConnection, pair } from "./client";
import { idbBackend, OfflineCache } from "./offline";
import { PageStore, type LockFn } from "./store";
import { keepPageCurrent } from "./update";
import { applyLook } from "./settings";

const url = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`;
// One lock per unconfirmed action across this origin's tabs (Web Locks); a page without it falls back to its own lock,
// which does not cover other tabs (what that allows: store.ts).
const locks = (navigator as unknown as { locks?: { request<T>(name: string, fn: () => Promise<T> | T): Promise<T> } }).locks;
const lock: LockFn | undefined = locks ? (name, fn) => locks.request(name, fn) : undefined;
const store = new PageStore(localStorage, lock, sessionStorage);
// This script runs in the head, before anything is painted: the chosen theme first, the page once its body is there.
applyLook(store.prefs());
function start(): void {
  const app = new RemoteApp(document.getElementById("app")!, {
    store,
    offline: new OfflineCache(typeof indexedDB === "undefined" ? null : idbBackend(indexedDB)),
    url,
    connect: (pairing, options) => new HostConnection(pairing, options),
    pair,
    nav: {
      push: (depth = 1) => history.pushState({ chat: true, depth }, ""),
      back: (steps = 1) => history.go(-steps),
      onChat: () => { const state = history.state as { chat?: boolean; depth?: number } | null; return state?.chat === true ? state.depth ?? 1 : false; },
      onPop: (run) => addEventListener("popstate", run),
    },
    standalone: (navigator as unknown as { standalone?: boolean }).standalone === true || matchMedia("(display-mode: standalone)").matches,
    // The pairing secret is in the fragment (never sent to a server): read it once, then take it out of the address bar.
    takeFragment: () => {
      const fragment = location.hash;
      // The chat the address names stays in it.
      if (fragment.startsWith("#chat=")) return "";
      if (fragment) history.replaceState(history.state, "", location.pathname + location.search);
      return fragment;
    },
    address: {
      read: () => location.hash,
      write: (hash) => history.replaceState(history.state, "", location.pathname + location.search + hash),
    },
    version: "__BOTLING_PAGE_VERSION__",
    checkUpdate: () => updates.check(),
  });
  // The network changed, or the page is back from the browser's keep: what was open is likely gone.
  addEventListener("online", () => app.resume(true));
  addEventListener("pageshow", (event) => app.resume(event.persisted));
  addEventListener("focus", () => app.resume());
  addEventListener("offline", () => app.netDown());
  addEventListener("pagehide", () => app.pause());
  // In front: caught up at once and every 30 s per host; hidden: no catch-up reads (notices still read what they name).
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") app.resume(); else app.pause(); });
  const updates = keepPageCurrent(() => app.unsaved);
  // iOS shows a pressed state (`:active`) only on a page that listens for touches.
  document.addEventListener("touchstart", () => undefined, { passive: true });
}
if (document.getElementById("app")) start();
else document.addEventListener("DOMContentLoaded", start);
