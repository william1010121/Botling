// The sidebar's Update button, in "+ New ▾"'s place while there is something to update to. Two sources:
// - a newer release on GitHub: a click downloads it (progress in the button), then it restarts into it;
// - a developer build whose install card waits in the main bot's chat: the click presses that card's button.
// A restart that would interrupt workers or turns, or a build whose card warns, asks first in a small popover.
// Only the user's own press here does it: nothing else in the app calls `devInstall.install`.
import { useCallback, useEffect, useRef, useState } from "react";
import type { UpdateView } from "../contract";
import type { DevInstallView, DevInstallWarning } from "../contract/dev-install";
import type { Client } from "./client";
import { Icon } from "./icons";
import { ShellOverlay } from "./ShellOverlay";
import { combinedEntry, needsConfirm, updateEntry, updateLabel, updateWords, type UpdateEntry, type UpdateLocal } from "./update-entry";

/** Main checks at most every 6 hours (Updater.check); asking more often only reads what it saved. */
const ASK_EVERY_MS = 30 * 60_000;
const PROGRESS_EVERY_MS = 700;
/** The core answers from memory; this is how soon a card posted or answered in chat shows on the button. */
const BUILD_EVERY_MS = 3_000;
/** A release restart quits within seconds; a window still here after this did not restart. */
const RESTARTING_LIMIT_MS = 60_000;

/** `key`: the card the popover is about ("release" for a newer release). */
type Ask = { key: string; version: string; workers: number; turns: number; warnings: DevInstallWarning[]; unseen: boolean };
export interface Update {
  entry: UpdateEntry;
  /** The popover's content while it is open. */
  ask: Ask | null;
  press(): void;
  confirm(): void;
  close(): void;
}

export function useUpdate(client: Client, enabled = true): Update {
  const [view, setView] = useState<UpdateView | null>(null);
  const [dev, setDev] = useState<DevInstallView | null>(null);
  /** A press that failed, and the card it was on: a newer card does not inherit it. */
  const [devError, setDevError] = useState<{ cardId: string; message: string } | null>(null);
  const [local, setLocal] = useState<UpdateLocal>({ downloading: false, error: null, failedStep: null });
  const [ask, setAsk] = useState<Ask | null>(null);
  const [restarting, setRestarting] = useState<string | null>(null);
  const lastDev = useRef<DevInstallView | null>(null);
  const alive = useRef(true);
  const busy = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const askRelease = useCallback(() => {
    void client.request({ type: "updates.check", manual: false }).then((next) => { if (alive.current) setView(next); }, () => {});
  }, [client]);
  /** The waiting build and what runs now, or null when the server cannot say (the button then offers no build). */
  const askBuild = useCallback(async (): Promise<DevInstallView | null> => {
    let next: DevInstallView | null = null;
    try { next = (await client.request({ type: "devInstall.view" })) ?? null; }
    // The server stops for an install before the window goes: keep saying "updating" until its time limit.
    catch { const last = lastDev.current; next = last?.installing && Date.now() < last.installing.until ? last : null; }
    lastDev.current = next;
    if (alive.current) setDev(next);
    return next;
  }, [client]);
  useEffect(() => {
    if (!enabled) return;
    askRelease();
    void askBuild();
    const releases = setInterval(askRelease, ASK_EVERY_MS);
    const builds = setInterval(() => void askBuild(), BUILD_EVERY_MS);
    return () => { clearInterval(releases); clearInterval(builds); };
  }, [enabled, askRelease, askBuild]);
  // The download's progress comes from asking while it runs.
  useEffect(() => {
    if (!local.downloading) return;
    const timer = setInterval(askRelease, PROGRESS_EVERY_MS);
    return () => clearInterval(timer);
  }, [local.downloading, askRelease]);

  useEffect(() => {
    if (restarting === null) return;
    const timer = setTimeout(() => setRestarting(null), RESTARTING_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [restarting]);

  const entry = enabled ? combinedEntry(updateEntry(view, local), dev, devError && devError.cardId === dev?.pending?.cardId ? devError.message : null, restarting) : { kind: "none" as const };
  // A popover about a card answered or replaced meanwhile closes: its warnings were that card's.
  const shown = entry.kind === "build" ? entry.cardId
    : entry.kind === "error" && entry.retry === "install" ? dev?.pending?.cardId ?? null
    : entry.kind === "ready" || (entry.kind === "error" && entry.retry === "restart") ? "release" : null;
  useEffect(() => { if (ask && ask.key !== shown) setAsk(null); }, [ask, shown]);

  const download = async () => {
    setLocal({ downloading: true, error: null, failedStep: null });
    try { const next = await client.request({ type: "updates.stage" }); if (alive.current) setView(next); setLocal({ downloading: false, error: null, failedStep: null }); }
    catch (failure) { if (alive.current) setLocal({ downloading: false, error: (failure as Error).message, failedStep: "download" }); }
  };
  const restart = async (version: string) => {
    setLocal({ downloading: false, error: null, failedStep: null });
    setRestarting(version);
    try { await client.request({ type: "updates.restart" }); }
    catch (failure) { if (alive.current) { setRestarting(null); setLocal({ downloading: false, error: (failure as Error).message, failedStep: "restart" }); } }
  };
  const install = async (cardId: string) => {
    setDevError(null);
    try { await client.request({ type: "devInstall.install", cardId }); }
    catch (failure) { if (alive.current) setDevError({ cardId, message: (failure as Error).message }); }
    await askBuild();
  };

  /** One press at a time: what runs is read again now, then either it goes ahead or the popover says what it would interrupt. */
  const restartPress = async (target: UpdateEntry, confirmed: string | null) => {
    const now = await askBuild();
    const build = target.kind === "build" || (target.kind === "error" && target.retry === "install");
    const pending = now?.pending;
    // The card was answered or replaced since the button or the popover was drawn: the button shows what is there now; nothing is pressed.
    if (build && (!pending || (target.kind === "build" && pending.cardId !== target.cardId) || (confirmed !== null && confirmed !== pending.cardId))) return;
    const warnings = build ? pending!.warnings : [];
    // What runs cannot be read: a release restart says so first instead of going ahead as if nothing ran.
    if (confirmed === null && (now === null || needsConfirm(now, warnings))) {
      const key = build ? pending!.cardId : "release";
      if (alive.current) setAsk({ key, version: (target as { version: string }).version, workers: now?.workers ?? 0, turns: now?.turns ?? 0, warnings, unseen: now === null });
      return;
    }
    if (alive.current) setAsk(null);
    if (build) await install(pending!.cardId); else await restart((target as { version: string }).version);
  };
  const once = (work: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    void work().finally(() => { busy.current = false; });
  };

  return {
    entry,
    ask,
    press: () => {
      if (ask) { setAsk(null); return; }
      if (entry.kind === "available" || (entry.kind === "error" && entry.retry === "download")) once(download);
      else if (entry.kind === "build" || entry.kind === "ready" || entry.kind === "error") once(() => restartPress(entry, null));
    },
    confirm: () => { if (entry.kind !== "none" && entry.kind !== "updating" && ask) once(() => restartPress(entry, ask.key)); },
    close: () => setAsk(null),
  };
}

/** What a restart would interrupt, and the choice: the same words from the sidebar and from Settings. */
export function UpdateConfirm({ ask, lang, onGo, onClose }: { ask: Ask; lang: string | null; onGo: () => void; onClose: () => void }) {
  const words = updateWords(lang);
  return (<>
    <p className="rail-update-version">{words.to(ask.version)}</p>
    {ask.workers > 0 && <p>{words.workers(ask.workers)}</p>}
    {ask.turns > 0 && <p>{words.turns(ask.turns)}</p>}
    {ask.unseen && <p>{words.unseen}</p>}
    {ask.warnings.map((warning) => <p key={warning} className="rail-update-warning">{words.warnings[warning]}</p>)}
    <div className="rail-update-actions">
      <button type="button" className="go" onClick={onGo}>{words.go}</button>
      <button type="button" onClick={onClose}>{words.close}</button>
    </div>
  </>);
}

/** The button and its popover; `compact` is the folded column's icon-only one. */
export function UpdateButton({ update, lang, compact = false }: { update: Update; lang: string | null; compact?: boolean }) {
  const { entry, ask, close } = update;
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ask) return;
    const away = (event: PointerEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target)) close(); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); close(); } };
    document.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", away, true); window.removeEventListener("keydown", key); };
  }, [ask, close]);
  if (entry.kind === "none") return null;
  const words = updateWords(lang);
  const label = updateLabel(lang, entry);
  const title = entry.kind === "error" ? entry.message : entry.kind === "downloading" ? `${words.downloading} ${entry.version}`
    : entry.kind === "updating" ? `${words.updating} ${entry.version}` : words.to(entry.version);
  const percent = entry.kind === "downloading" ? entry.percent : null;
  return (
    <div ref={root} className={`rail-update${compact ? " compact" : ""}`}>
      <button type="button" className={`rail-update-button${entry.kind === "error" ? " error" : ""}`} disabled={entry.kind === "downloading" || entry.kind === "updating"}
        title={compact && entry.kind !== "error" ? `${label} · ${entry.version}` : title} aria-label={compact ? label : undefined}
        aria-haspopup="dialog" aria-expanded={ask !== null} onClick={update.press}>
        <Icon name={entry.kind === "ready" ? "uturn" : "download"} size={13} />{!compact && <span>{label}</span>}
        {percent !== null && <span className="rail-update-bar" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${percent}%` }} /></span>}
      </button>
      {ask && (
        <ShellOverlay><div className="rail-update-pop" role="dialog" aria-label={words.to(ask.version)}>
          <UpdateConfirm ask={ask} lang={lang} onGo={update.confirm} onClose={close} />
        </div></ShellOverlay>
      )}
    </div>
  );
}
