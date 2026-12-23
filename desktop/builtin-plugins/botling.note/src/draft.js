// The unsaved words go to the program part while they are typed (drafts.ts): the app removes this frame with no
// warning (another tab, another bot), and nothing posted while it is being removed arrives. Each call costs the app a
// stored receipt, so it goes at a pause, not at each key.

/** Quiet time after which the words are sent. */
export const DRAFT_PAUSE_MS = 300;
/** Typing on with no pause: sent at least this often. */
export const DRAFT_MAX_MS = 1500;

export function draftSender(ccb, snapshot) {
  let timer = null;
  let since = 0; // when the oldest unsent change was made; 0: nothing waits
  let composing = false; // an input method's text is not words yet
  function send(retry) {
    clearTimeout(timer);
    timer = null;
    since = 0;
    const draft = snapshot();
    if (!draft) return;
    Promise.resolve(ccb.host.call("draft", draft)).catch(() => {
      if (!retry || since) return;
      since = Date.now();
      timer = setTimeout(send, 1000, false);
    });
  }
  function wait() {
    clearTimeout(timer);
    timer = composing ? null : setTimeout(send, Math.max(0, Math.min(DRAFT_PAUSE_MS, since + DRAFT_MAX_MS - Date.now())), true);
  }
  /** The words changed. */
  function touch() {
    since ||= Date.now();
    wait();
  }
  /** The tab is being left (the page takes the focus, a shortcut is pressed, it is hidden): what waits goes now. */
  const now = () => { if (since) send(true); };
  const on = [
    [window, "blur", now],
    [document, "keydown", (e) => { if (e.metaKey || e.ctrlKey || e.altKey) now(); }],
    [document, "visibilitychange", () => { if (document.visibilityState === "hidden") now(); }],
    [document, "compositionstart", () => { composing = true; clearTimeout(timer); }],
    [document, "compositionend", () => { composing = false; if (since) wait(); }],
    // A way to leave that may not blur the frame. Only the crossing counts: a pointer resting outside says nothing.
    [document.documentElement, "mouseleave", () => { if (!composing) now(); }],
  ];
  // Not the window's blur in capture: that would be every element's.
  for (const [target, name, run] of on) target.addEventListener(name, run, name !== "blur");
  return {
    touch,
    /** A write of the whole note is on its way: it carries what was waiting. */
    cancel() { clearTimeout(timer); timer = null; since = 0; },
    stop() {
      now();
      for (const [target, name, run] of on) target.removeEventListener(name, run, name !== "blur");
    },
  };
}
