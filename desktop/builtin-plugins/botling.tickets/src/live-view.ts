// The tab's live parts of an open question (web side), apart from web.ts: the live slot's tail and the points kept from it
// (progress.ts, metrics.ts), the program part's pushes (`ui.emit("live")`), the shown ticket's `--watch` readings every 5 s
// (live.ts; one slot per source) with the allow button for a host not allowed yet, and the worker's own card
// (live-card.ts) fed every reading of each source.
import type { Ticket } from "../../../plugin-sdk/tickets/store";
import { type LiveSlot, type LiveTail, patchLive, slotKey } from "./progress";
import { type History, feed } from "./metrics";
import { allowHost, liveTickets, sourceLabels } from "./live";
import { LiveCards, themeOf } from "./live-card";
import { questionsOf, type QaHost } from "./qa";
import { type LiveReading, parseLiveSource } from "../../../plugin-sdk/live-source";

type Approve = (ask: { botId: string; command: string; folder: string; card?: string; detail?: string }) => Promise<{ allowed?: boolean } | undefined>;

export type LiveViewHost = Readonly<{
  botId: string;
  /** The questions' box: live slots are patched in it, and it is the element whose visibility starts the reading. */
  qa: HTMLElement;
  call(method: string, params?: object): Promise<unknown>;
  on?(name: string, handler: (data: unknown) => void): () => void;
  requestApproval?: Approve;
  /** The listed ticket `id`, or undefined. */
  ticket(id: string): Ticket | undefined;
  /** The ids whose `--watch`es to read now (the shown ticket's). */
  watched(): string[];
  /** A card became ready or failed: draw again (not while unmounted or loading). */
  redraw(): void;
}>;

/** A live push as the program part sends it (`ui.emit("live", …)`): question `key` (`T-xx:n`) and its tail, or null to clear. */
export function readLive(data: unknown): { key: string; tail: LiveTail | null } | null {
  if (!data || typeof data !== "object") return null;
  const { key, tail } = data as Record<string, unknown>;
  if (typeof key !== "string" || !/^T-\d{1,9}:\d{1,3}$/.test(key)) return null;
  if (tail === null) return { key, tail: null };
  if (!tail || typeof tail !== "object") return null;
  const { lines, at, reading, best } = tail as Record<string, unknown>;
  const text = (value: unknown) => typeof value === "string" ? value : null;
  if (!Array.isArray(lines) || !lines.every(line => typeof line === "string")) return null;
  return { key, tail: { lines: lines.slice(-50), at: text(at), reading: text(reading), best: text(best) } };
}

/** The ssh host a source reads from, or null (a local file, or not a source). */
function hostOf(source: unknown): string | null {
  try {
    const parsed = typeof source === "string" ? parseLiveSource(source) : null;
    return parsed?.kind === "ssh" ? parsed.host : null;
  } catch { return null; }
}

export function liveView(host: LiveViewHost) {
  let disposed = false;
  // The live slots under an open question's steps, by `T-xx:n`, then by source (`--watch`, in the ticket's order; "" for a
  // push of the program part: `ui.emit("live", { key, tail })`). An open card is patched in place, with no redraw. Each
  // keeps the points read from every reading of its log (metrics.ts): a reading carries only the newest lines.
  const live = new Map<string, Map<string, { tail: LiveTail; history: History }>>();
  // The worker's own card for a ticket (`step … --card`, live-card.ts), fed every reading of its `--watch` sources.
  const cards = new LiveCards(id => host.call("card", { id }) as Promise<{ path: string; at: string; html: string } | null>,
    () => themeOf(), () => { if (!disposed) host.redraw(); });
  // Where a card's frame waits during a draw (hidden, still in the page, so moving it back does not reload it).
  const dock = document.createElement("div");
  dock.hidden = true;
  host.qa.append(dock);
  const same = (a: LiveTail | undefined, b: LiveTail) => !!a && a.at === b.at && a.reading === b.reading
    && a.best === b.best && a.approve === b.approve && a.error === b.error && a.lines.join("\n") === b.lines.join("\n");
  /**
   * The sources question `key` (`T-xx:n`) shows now: a push, then the ticket's `--watch`es named for that question, in
   * their order (one cleared by `--watch off` or moved to another question is gone at once), each with its short name.
   */
  function slots(key: string): LiveSlot[] {
    const kept = live.get(key);
    if (!kept) return [];
    const [id = "", n = ""] = key.split(":");
    const watches = (host.ticket(id)?.watch ?? []).map(watch => watch.source), labels = sourceLabels(watches);
    const own = new Set((host.ticket(id)?.watch ?? []).filter(watch => String(watch.q) === n).map(watch => watch.source));
    const pushed = kept.get("");
    return [
      ...(pushed ? [{ source: "", label: null, live: pushed.tail, history: pushed.history }] : []),
      ...watches.filter(source => own.has(source) && kept.has(source))
        .map(source => ({ source, label: labels.get(source) ?? null, live: kept.get(source)!.tail, history: kept.get(source)!.history })),
    ];
  }
  function setLive(key: string, source: string, tail: LiveTail | null) {
    const kept = live.get(key) ?? new Map<string, { tail: LiveTail; history: History }>();
    const old = kept.get(source);
    if (tail && same(old?.tail, tail)) return;
    if (tail) kept.set(source, { tail, history: feed(old?.history ?? null, tail.lines) });
    else kept.delete(source);
    if (kept.size) live.set(key, kept);
    else live.delete(key);
    patchLive(host.qa, key, slots(key));
  }
  const stopLive = host.on?.("live", data => {
    const push = readLive(data);
    if (push && !disposed) setLive(push.key, "", push.tail);
  });
  // The shown ticket's `--watch` sources (live.ts): read every 5 s while its questions are on screen, then drawn as a push
  // is, one slot per source. A host the user has not allowed yet shows an allow button in each of its slots (progress.ts
  // `pg-allow`), never a sheet; a press asks once for the host, whichever slot it came from.
  const approvals = new Map<string, LiveReading>();
  // Hosts on the app's sheet now, and hosts the user just allowed: their readings may still say "approve" until the
  // first read there ends, so their slots show no button meanwhile (no second sheet for the same host).
  const asking = new Set<string>(), allowed = new Set<string>();
  const watchReadings = (readings: Record<string, LiveReading[]> | null) => {
    if (disposed || !readings || typeof readings !== "object") return;
    const all = Object.values(readings).filter(Array.isArray).flat();
    // A source two shown tickets watch carries its tail on one of them only (host.ts): the others take it from there.
    const tails = new Map(all.flatMap(one => one?.tail?.length ? [[one.source, one.tail] as const] : []));
    // A host read since (or failing for another reason) asks again if it ever says "approve" again.
    for (const one of all) if (one?.status !== "approve") { const host$ = hostOf(one?.source); if (host$) allowed.delete(host$); }
    for (const [id, list] of Object.entries(readings)) {
      const watches = host.ticket(id)?.watch;
      if (!watches || !Array.isArray(list)) continue;
      const ticketReadings = list.map(read => read.tail?.length || !tails.has(read.source) ? read : { ...read, tail: tails.get(read.source) });
      cards.push(id, ticketReadings);
      for (const reading of ticketReadings) {
        const watch = watches.find(row => row.source === reading.source);
        if (!watch) continue;
        const key = id + ":" + watch.q, slot = slotKey(key, reading.source);
        const last = live.get(key)?.get(reading.source)?.tail;
        approvals.delete(slot);
        if (reading.status === "approve" && reading.approval && host.requestApproval) {
          const host$ = reading.approval.host;
          if (allowed.has(host$) || asking.has(host$)) {
            setLive(key, reading.source, { lines: last?.lines ?? [], at: last?.at ?? null, reading: allowed.has(host$) ? "已允許，讀取中…" : "等待允許…" });
          } else {
            approvals.set(slot, reading);
            setLive(key, reading.source, { lines: last?.lines ?? [], at: last?.at ?? null, approve: host$ });
          }
        } else if (reading.progress || (reading.status === "error" && reading.error)) {
          // A failed read keeps what the last good read showed and says why the newest one failed.
          const error = reading.status === "error" ? reading.error : null;
          const at = reading.readAt === null ? last?.at ?? null : new Date(reading.readAt).toISOString();
          setLive(key, reading.source, reading.progress
            ? { lines: reading.tail?.length ? reading.tail : reading.progress.lines, at, reading: reading.progress.detail, error }
            : { lines: last?.lines ?? [], at, reading: last?.reading ?? null, best: last?.best, error });
        }
      }
    }
  };
  const stopWatch = typeof IntersectionObserver === "function" ? liveTickets(host.call, host.qa, host.watched, watchReadings) : () => {};
  const allow = (event: Event) => {
    const reading = approvals.get((event as CustomEvent<string>).detail);
    const name = reading?.approval?.host;
    if (!reading || !name || !host.requestApproval || asking.has(name) || allowed.has(name)) return;
    asking.add(name);
    void allowHost(host.requestApproval, host.botId, reading).catch(() => false).then(yes => {
      asking.delete(name);
      if (yes && !disposed) allowed.add(name);
    });
  };
  host.qa.addEventListener("pg-allow", allow);
  // The app's theme switches <html data-theme> (panel-page.ts): the cards get it with their last data and draw again.
  const themes = new MutationObserver(() => cards.repaint());
  themes.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  return {
    /**
     * Draws `ticket`'s questions with `fill` (qa.ts `drawQa`), given its live parts. A card is shown while the question it
     * was named for is open; its frame is moved across the draw, not reloaded.
     */
    draw(ticket: Ticket, fill: (parts: Pick<QaHost, "live" | "card">) => void) {
      const card = ticket.card && questionsOf(ticket)[ticket.card.q - 1]?.answer === null ? ticket.card : null;
      cards.keep(new Set(card ? [ticket.id] : []));
      cards.park(dock);
      fill({
        live: (id, n) => slots(id + ":" + n),
        card: (id, n) => card && id === ticket.id && n === card.q ? cards.slot(id, card) : null,
      });
      cards.place(host.qa);
    },
    dispose() {
      disposed = true;
      stopLive?.();
      stopWatch();
      themes.disconnect();
      host.qa.removeEventListener("pg-allow", allow);
      cards.dispose();
    },
  };
}
