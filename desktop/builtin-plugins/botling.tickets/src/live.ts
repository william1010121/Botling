// The tab's live progress (web side): while a part of the tab that shows tickets is visible, ask the program part for
// their live readings every 5 s (host.ts "live"; the app reads each ticket's `--watch` source); when it is hidden, let go
// ("liveStop"). The view draws the readings; this file only says when to ask.
import { liveViewId, whileVisible, type VisibilityWorld } from "../../../plugin-sdk/live";
import type { LiveReading } from "../../../plugin-sdk/live-source";

type Call = (method: string, params?: object) => Promise<unknown>;

/**
 * Watches the tickets `ids()` names while `element` is visible; `show` gets each ticket's readings, in its `--watch`
 * order (a ticket with no open `--watch` is absent). Returns a stop for when the element goes away.
 */
export function liveTickets(call: Call, element: Element, ids: () => string[], show: (readings: Record<string, LiveReading[]>) => void, options: { world?: VisibilityWorld; everyMs?: number } = {}): () => void {
  const view = liveViewId();
  let busy = false, visible = false, stopLater = false;
  const stop = () => { void call("liveStop", { view }).catch(() => {}); };
  const tick = () => {
    visible = true;
    if (busy) return;
    busy = true;
    (call("live", { view, ids: ids().slice(0, 20) }) as Promise<Record<string, LiveReading[]>>)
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

/** The longest short name of a source; a longer one keeps its end. */
const LABEL_MAX = 40;

/**
 * Short names for a ticket's sources, to tell runs side by side apart: each file's name, with as many of its folders
 * before it as it takes to differ from the others (`ocr-v2/train.log`, `ocr-v3/train.log`), and its host when only that
 * differs. The full source is the name's tooltip.
 */
export function sourceLabels(sources: readonly string[]): Map<string, string> {
  const parts = sources.map(source => {
    const ssh = /^ssh:([^:]+):(.*)$/s.exec(source);
    const segments = (ssh ? ssh[2]! : source).split("/").filter(part => part && part !== "." && part !== "~");
    return { source, host: ssh ? ssh[1]! : null, segments: segments.length ? segments : [source] };
  });
  const depth = parts.map(() => 1);
  const name = (i: number) => parts[i]!.segments.slice(-depth[i]!).join("/");
  for (let round = 0; round < 64; round++) {
    const groups = new Map<string, number[]>();
    parts.forEach((_, i) => groups.set(name(i), [...groups.get(name(i)) ?? [], i]));
    let longer = false;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      for (const i of group) if (depth[i]! < parts[i]!.segments.length) { depth[i] = depth[i]! + 1; longer = true; }
    }
    if (!longer) break;
  }
  const names = parts.map((_, i) => name(i));
  const shared = (i: number) => names.filter(other => other === names[i]).length > 1;
  const cut = (text: string) => text.length > LABEL_MAX ? "…" + text.slice(-(LABEL_MAX - 1)) : text;
  return new Map(parts.map((part, i) => [part.source, cut(shared(i) && part.host ? part.host + ":" + names[i] : names[i]!)]));
}
