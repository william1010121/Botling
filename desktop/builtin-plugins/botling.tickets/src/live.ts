// The tab's live progress (web side): while a part of the tab that shows tickets is visible, ask the program part for
// their live readings every 5 s (host.ts "live"; the app reads each ticket's `--watch` source); when it is hidden, let go
// ("liveStop"). The view draws the readings; this file only says when to ask.
import { liveViewId, whileVisible, type VisibilityWorld } from "../../../plugin-sdk/live";
import type { LiveReading } from "../../../plugin-sdk/live-source";

type Call = (method: string, params?: object) => Promise<unknown>;

/**
 * Watches the tickets `ids()` names while `element` is visible; `show` gets the readings by ticket id (a ticket with no
 * open `--watch` is absent). Returns a stop for when the element goes away.
 */
export function liveTickets(call: Call, element: Element, ids: () => string[], show: (readings: Record<string, LiveReading>) => void, options: { world?: VisibilityWorld; everyMs?: number } = {}): () => void {
  const view = liveViewId();
  let busy = false, visible = false, stopLater = false;
  const stop = () => { void call("liveStop", { view }).catch(() => {}); };
  const tick = () => {
    visible = true;
    if (busy) return;
    busy = true;
    (call("live", { view, ids: ids().slice(0, 20) }) as Promise<Record<string, LiveReading>>)
      .then((readings) => { if (visible) show(readings); }, () => { /* the next tick asks again */ })
      .finally(() => {
        busy = false;
        // Hidden while that call was under way: it renewed the watch, so let go again now.
        if (stopLater) { stopLater = false; stop(); }
      });
  };
  const hidden = () => {
    visible = false;
    if (busy) stopLater = true;
    stop();
  };
  return whileVisible(element, tick, hidden, options);
}

/** The app's own "allow" sheet for a host whose reading is "approve" (once per host, in the project's folder). */
export async function allowHost(requestApproval: (ask: { botId: string; command: string; folder: string; card?: string; detail?: string }) => Promise<{ allowed?: boolean } | undefined>, botId: string, reading: LiveReading): Promise<boolean> {
  if (reading.status !== "approve" || !reading.approval) return false;
  const { host, command, folder } = reading.approval;
  const answer = await requestApproval({
    botId, command, folder, card: `研究工單：即時進度（${host}）`,
    detail: `允許後，Botling 只在工單顯示在畫面上時，用你的 ssh 設定每 5 秒讀一次 ${host} 上那個檔案的最後 64 KB（唯讀）。`,
  });
  return answer?.allowed === true;
}
