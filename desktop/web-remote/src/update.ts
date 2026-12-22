// Remote v1 page (docs/remote-v1.md): registers the worker that keeps the page's files (sw.js), and picks up a newly
// deployed version: asked at each start and each return to the front; once a new worker has taken over, the page loads
// again the next time it is hidden (what was typed is kept, store.ts), or at its next start at the latest.

/** `busy`: a reload now would lose something (a pairing under way, words not kept). */
export function keepPageCurrent(busy: () => boolean, reload: () => void = () => location.reload()): void {
  const workers = navigator.serviceWorker;
  if (!workers) return;
  let controlled = workers.controller !== null;
  let stale = false;
  workers.addEventListener("controllerchange", () => {
    // The first worker of a page without one takes over the files it already runs: nothing to load again.
    if (controlled) stale = true;
    controlled = true;
  });
  const check = async (registration: ServiceWorkerRegistration) => {
    try { await registration.update(); } catch {
      // Offline, or the relay was put back to one without the worker: then the kept page must go, or it would stay.
      try {
        if ((await fetch("/sw.js", { cache: "no-store" })).status !== 404) return;
        await registration.unregister();
        for (const name of await caches.keys()) if (name.startsWith("botling-page-")) await caches.delete(name);
      } catch { /* offline: the kept page is what there is */ }
    }
  };
  workers.register("/sw.js", { updateViaCache: "none" }).then((registration) => {
    void check(registration);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void check(registration);
      else if (stale && !busy()) reload();
    });
  }, () => undefined);
}
