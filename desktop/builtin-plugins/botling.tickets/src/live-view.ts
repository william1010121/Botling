// The tab's live parts of an open question (web side), apart from web.ts: the live slot's tail and the points kept from it
// (progress.ts, metrics.ts), the program part's pushes (`ui.emit("live")`), the shown ticket's `--watch` readings every 5 s
// (live.ts) with the allow button for a host not allowed yet, and the worker's own card (live-card.ts) fed every reading.
import type { Ticket } from "./store";
import { type LiveTail, patchLive } from "./progress";
import { type History, feed } from "./metrics";
import { allowHost, liveTickets } from "./live";
import { LiveCards, themeOf } from "./live-card";
import { questionsOf, type QaHost } from "./qa";
import type { LiveReading } from "../../../plugin-sdk/live-source";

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
  /** The ids whose `--watch` to read now (the shown ticket's). */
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

export function liveView(host: LiveViewHost) {
  let disposed = false;
  // The live slot under an open question's steps, by `T-xx:n` (progress.ts `LiveTail`); a missing entry hides it. The
  // program part pushes it (`ui.emit("live", { key, tail })`), and the open card is patched in place, with no redraw.
  const live = new Map<string, LiveTail>();
  // The points read from every reading of a question's log (metrics.ts): each carries only the newest lines.
  const histories = new Map<string, History>();
  // The worker's own card for a ticket (`step … --card`, live-card.ts), fed every reading of its `--watch` source.
  const cards = new LiveCards(id => host.call("card", { id }) as Promise<{ path: string; at: string; html: string } | null>,
    () => themeOf(), () => { if (!disposed) host.redraw(); });
  // Where a card's frame waits during a draw (hidden, still in the page, so moving it back does not reload it).
  const dock = document.createElement("div");
  dock.hidden = true;
  host.qa.append(dock);
  const same = (a: LiveTail | undefined, b: LiveTail) => !!a && a.at === b.at && a.reading === b.reading
    && a.best === b.best && a.approve === b.approve && a.error === b.error && a.lines.join("\n") === b.lines.join("\n");
  function setLive(key: string, tail: LiveTail | null) {
    if (tail && same(live.get(key), tail)) return;
    if (tail) {
      live.set(key, tail);
      histories.set(key, feed(histories.get(key) ?? null, tail.lines));
    } else {
      live.delete(key);
      histories.delete(key);
    }
    patchLive(host.qa, key, tail, histories.get(key) ?? null);
  }
  const stopLive = host.on?.("live", data => {
    const push = readLive(data);
    if (push && !disposed) setLive(push.key, push.tail);
  });
  // The shown ticket's `--watch` source (live.ts): read every 5 s while its questions are on screen, then drawn as a push
  // is. A host the user has not allowed yet shows an allow button in the slot (progress.ts `pg-allow`), never a sheet.
  const approvals = new Map<string, LiveReading>();
  const watchReadings = (readings: Record<string, LiveReading> | null) => {
    if (disposed || !readings || typeof readings !== "object") return;
    // A source two shown tickets watch carries its tail on one of them only (host.ts): the others take it from there.
    const tails = new Map(Object.values(readings).flatMap(one => one?.tail?.length ? [[one.source, one.tail] as const] : []));
    for (const [id, read] of Object.entries(readings)) {
      const reading = read.tail?.length || !tails.has(read.source) ? read : { ...read, tail: tails.get(read.source) };
      const watch = host.ticket(id)?.watch;
      if (!watch) continue;
      cards.push(id, reading);
      const key = id + ":" + watch.q;
      approvals.delete(key);
      if (reading.status === "approve" && reading.approval && host.requestApproval) {
        approvals.set(key, reading);
        setLive(key, { lines: [], at: null, approve: reading.approval.host });
      } else if (reading.progress || (reading.status === "error" && reading.error)) {
        // A failed read keeps what the last good read showed and says why the newest one failed.
        const last = live.get(key), error = reading.status === "error" ? reading.error : null;
        const at = reading.readAt === null ? last?.at ?? null : new Date(reading.readAt).toISOString();
        setLive(key, reading.progress
          ? { lines: reading.tail?.length ? reading.tail : reading.progress.lines, at, reading: reading.progress.detail, error }
          : { lines: last?.lines ?? [], at, reading: last?.reading ?? null, best: last?.best, error });
      }
    }
  };
  const stopWatch = typeof IntersectionObserver === "function" ? liveTickets(host.call, host.qa, host.watched, watchReadings) : () => {};
  const allow = (event: Event) => {
    const reading = approvals.get((event as CustomEvent<string>).detail);
    if (reading && host.requestApproval) void allowHost(host.requestApproval, host.botId, reading).catch(() => false);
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
    draw(ticket: Ticket, fill: (parts: Pick<QaHost, "live" | "history" | "card">) => void) {
      const card = ticket.card && questionsOf(ticket)[ticket.card.q - 1]?.answer === null ? ticket.card : null;
      cards.keep(new Set(card ? [ticket.id] : []));
      cards.park(dock);
      fill({
        live: (id, n) => live.get(id + ":" + n) ?? null,
        history: (id, n) => histories.get(id + ":" + n) ?? null,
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
