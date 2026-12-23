// Remote v1 page (docs/remote-v1.md): registers the worker that keeps the page's files (sw.js), and picks up a newly
// deployed version: asked at each start and each return to the front; once a new worker has taken over, the page loads
// again the next time it is hidden (what was typed is kept, store.ts), or at its next start at the latest.

export type UpdateResult = "current" | "reloading" | "later" | "failed";

/** `busy`: a reload now would lose something (a pairing under way, words not kept). */
export function keepPageCurrent(busy: () => boolean, reload: () => void = () => location.reload()): { check(): Promise<UpdateResult> } {
  const workers = navigator.serviceWorker;
  // Without a worker the relay is asked about each file at each load: loading again is the check.
  const again = (): UpdateResult => { if (busy()) return "later"; reload(); return "reloading"; };
  if (!workers) return { check: async () => again() };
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
  return {
    /** The settings page's "check for updates": a new version is taken and the page loaded again. */
    async check() {
      try {
        const registration = await workers.getRegistration();
        if (!registration) return again();
        const had = workers.controller !== null;
        await registration.update();
        const next = registration.installing ?? registration.waiting;
        if (next && had) {
          await new Promise<void>((resolve) => {
            const done = () => { if (next.state === "activated" || next.state === "redundant") resolve(); };
            next.addEventListener("statechange", done);
            done();
          });
          // A deployment half done: the worker took none of it.
          if (next.state === "redundant") return "failed";
          stale = true;
        }
      } catch { return "failed"; }
      return stale ? again() : "current";
    },
  };
}
