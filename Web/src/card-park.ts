// A half-filled choices card (ticks, typed words) lives only inside its frame. When the chat's list is emptied
// (another chat, everything drawn again) the unanswered ones are moved aside, still loaded, and moved back into
// their card's next drawing. `moveBefore` keeps the page in a frame; without it (WebKit) they are drawn anew.
import { releaseFrames } from "./component-frames";
import { resizeFrame, type ComponentFrame } from "./component-page";
import { frameOf } from "./frame-protocol";

/** The most frames kept aside; the oldest go first. */
const parkLimit = 20;
/** By the card's key (its message's id), so one card's words never show on another. */
const parked = new Map<string, ComponentFrame>();
/** Frames that sent their answer or skip: nothing left to keep (and a failed one is drawn anew, to try again). */
const sent = new WeakSet<Element>();
let shelf: HTMLElement | null = null;

type Movable = Element & { moveBefore?: (node: Node, before: Node | null) => void };

window.addEventListener("message", (event) => {
  if ((event.data as { ccb?: unknown } | null)?.ccb !== "answer") return;
  const frame = frameOf(document.querySelectorAll<ComponentFrame>("iframe.component-frame"), event.source);
  if (frame) sent.add(frame);
});

function unanswered(data: string | undefined): boolean {
  try {
    const value = JSON.parse(data ?? "") as { chosen?: unknown; answer?: unknown; picks?: unknown };
    return value.chosen == null && value.answer == null && value.picks == null;
  } catch { return false; }
}

/** Before `list` is emptied. */
export function parkCards(list: Element): void {
  for (const frame of list.querySelectorAll<ComponentFrame>("iframe.component-frame")) {
    const key = frame.ccbKey;
    if (!key?.endsWith("/choices") || frame.ccbPending != null || frame.classList.contains("incoming") || sent.has(frame) || !unanswered(frame.ccbData)) continue;
    if (!shelf?.isConnected) {
      shelf = document.createElement("div");
      shelf.hidden = true;
      document.body.append(shelf);
    }
    const aside = shelf as Movable;
    if (!aside.moveBefore) return;
    parked.get(key)?.remove();
    parked.delete(key);
    aside.moveBefore(frame, null);
    parked.set(key, frame);
    if (parked.size > parkLimit) {
      const [oldest, gone] = parked.entries().next().value!;
      gone.remove();
      parked.delete(oldest);
    }
  }
}

/** After `list` was drawn: a kept frame takes the place of its card's new one, unless the card now shows something else. */
export function restoreCards(list: Element): void {
  if (!parked.size) return;
  for (const fresh of list.querySelectorAll<ComponentFrame>("iframe.component-frame")) {
    const key = fresh.ccbKey;
    const kept = key ? parked.get(key) : undefined;
    if (!kept) continue;
    parked.delete(key!);
    const parent = fresh.parentElement as Movable | null;
    if (kept.ccbDrawn !== fresh.ccbDrawn || !parent?.moveBefore || !parent.isConnected) { kept.remove(); continue; }
    kept.ccbAnswer = fresh.ccbAnswer;
    kept.ccbSave = fresh.ccbSave;
    kept.ccbDetail = fresh.ccbDetail;
    releaseFrames(fresh);
    parent.moveBefore(kept, fresh);
    if (fresh.ccbSize && kept.ccbSize !== fresh.ccbSize) resizeFrame(kept, fresh.ccbSize);
    fresh.remove();
  }
}
