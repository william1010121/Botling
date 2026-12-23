// Remote v1 page (docs/remote-v1.md): registers the worker that keeps the page's files (sw.js), and picks up a newly
// deployed version: asked at each start and each return to the front; once a new worker has taken over, the page loads
// again the next time it is hidden (what was typed is kept, store.ts), or at its next start at the latest.

export type UpdateResult = "current" | "reloading" | "later" | "failed";

/** A check asked for that has not ended by now failed (a worker whose install never settles). */
export const CHECK_MS = 30_000;

/**
 * The relay's answer for sw.js, past the HTTP cache (the worker does not keep that file); null: not reached. A
 * browser's `update()` alone does not say: it may resolve with no network.
 */
async function askRelay(): Promise<Response | null> {
  if (navigator.onLine === false) return null;
  try { return await fetch("/sw.js", { cache: "no-store" }); } catch { return null; }
}

/** `busy`: a reload now would lose something (a pairing under way, words not kept). */
export function keepPageCurrent(busy: () => boolean, reload: () => void = () => location.reload()): { check(): Promise<UpdateResult> } {
  const workers = navigator.serviceWorker;
  // Without a worker the relay is asked about each file at each load: loading again is the check.
  const again = (): UpdateResult => { if (busy()) return "later"; reload(); return "reloading"; };
  if (!workers) return { check: async () => (await askRelay()) ? again() : "failed" };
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
  /** `given`: the time is up and the check has been said to have failed, so nothing is loaded after it. */
  const look = async (given: () => boolean): Promise<UpdateResult> => {
    try {
      const registration = await workers.getRegistration();
      // Already taken over: the new version is here, with a network or without.
      if (stale) return again();
      const answer = await askRelay();
      if (given()) return "failed";
      // Without a worker, loading again with no network would leave the browser's error page. A relay without sw.js
      // (404) still serves the page.
      if (!registration) return answer && (answer.ok || answer.status === 404) ? again() : "failed";
      if (!answer?.ok) return "failed";
      // A page loaded past its worker (a hard reload) has one all the same.
      const had = workers.controller !== null || Boolean(registration.active);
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
    if (given()) return "failed";
    return stale ? again() : "current";
  };
  return {
    /** The settings page's "check for updates": a new version is taken and the page loaded again. */
    async check() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let late = false;
      const out = new Promise<UpdateResult>((resolve) => { timer = setTimeout(() => { late = true; resolve("failed"); }, CHECK_MS); });
      try { return await Promise.race([look(() => late), out]); } finally { clearTimeout(timer); }
    },
  };
}
