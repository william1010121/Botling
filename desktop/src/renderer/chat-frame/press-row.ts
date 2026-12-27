/**
 * A press beside the floating worker window, at that fraction of the chat page's width and height (the app page and
 * a native chat view can be zoomed apart, so not their pixels): presses the worker row there, in the waits pane or
 * the ticket pane. False: none is there.
 */
export function pressRow(x: number, y: number): boolean {
  const hit = document.elementFromPoint(x * window.innerWidth, y * window.innerHeight);
  const row = hit?.closest(".wait-ask, .ticket-icon") ? null : hit?.closest<HTMLElement>(".wait-row.opens, .run-row.opens");
  row?.click();
  return !!row;
}
