// The app page's two startup milestones (startup-marks.ts): its first snapshot is here, and it has been drawn.
export interface StartupReportStore {
  getView(): { ready: boolean };
  subscribe(listener: () => void): () => void;
}

/**
 * Reports `snapshot.painted` two frames after the store first shows a snapshot, and returns the fetch to use: the same
 * one, reporting `snapshot.renderer` when its first answer arrives. A page without the report channel changes nothing.
 */
export function reportStartup<A extends unknown[], R>(
  fetch: (...args: A) => Promise<R>,
  store: () => StartupReportStore,
  report: ((name: "snapshot.renderer" | "snapshot.painted") => void) | undefined,
  frame: (run: () => void) => void,
): { fetch: (...args: A) => Promise<R>; watch(): void } {
  let received = false;
  return {
    fetch: async (...args) => {
      const answer = await fetch(...args);
      if (!received) { received = true; report?.("snapshot.renderer"); }
      return answer;
    },
    watch() {
      if (!report) return;
      const stop = store().subscribe(() => {
        if (!store().getView().ready) return;
        stop();
        // The first frame commits what the store changed; the second starts after it was painted.
        frame(() => frame(() => report("snapshot.painted")));
      });
    },
  };
}
