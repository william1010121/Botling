// The unsaved words go to the program part as they are typed (drafts.ts): the app removes this frame with no warning
// (another tab, another bot), and nothing posted while it is being removed arrives.

/** The least time between two sends: under the page's pace for a frame's calls (10 a second). */
export const DRAFT_GAP_MS = 150;

export function draftSender(ccb, snapshot) {
  let timer = null;
  let last = 0;
  function send(retry) {
    clearTimeout(timer);
    timer = null;
    const draft = snapshot();
    if (!draft) return;
    last = Date.now();
    Promise.resolve(ccb.host.call("draft", draft)).catch(() => {
      if (retry && timer === null) timer = setTimeout(send, 1000, false);
    });
  }
  /** The words changed: sent now, or as soon as the pace allows. */
  function touch() {
    if (timer !== null) return;
    const wait = last + DRAFT_GAP_MS - Date.now();
    if (wait <= 0) send(true);
    else timer = setTimeout(send, wait, true);
  }
  /** Leaving is likely (the page takes the focus, a shortcut is pressed): what waits goes now. */
  const now = () => { if (timer !== null) send(true); };
  const onKey = (e) => { if (e.metaKey || e.ctrlKey || e.altKey) now(); };
  window.addEventListener("blur", now);
  document.addEventListener("keydown", onKey, true);
  return {
    touch,
    /** A write of the whole note is on its way: it carries what was waiting. */
    cancel() { clearTimeout(timer); timer = null; },
    stop() {
      now();
      window.removeEventListener("blur", now);
      document.removeEventListener("keydown", onKey, true);
    },
  };
}
