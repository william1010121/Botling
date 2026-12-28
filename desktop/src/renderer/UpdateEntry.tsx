// The sidebar's Update button, in "+ New ▾"'s place while there is something to update to. Two sources:
// - a newer release on GitHub: a click downloads it (progress in the button), then it restarts into it; a .deb, which
//   cannot update itself, gets the release's download page instead;
// - a developer build whose install card waits in the main bot's chat: the click presses that card's button.
// A restart that would interrupt workers, turns or an engine update, or a build whose card warns, asks first in a small popover.
// Only the user's own press here or in Settings → Updates does it: nothing else in the app calls `devInstall.install`.
// The state and what a press does are in update-store.ts, shared with Settings.
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { Client } from "./client";
import { Icon } from "./icons";
import { ShellOverlay } from "./ShellOverlay";
import { errorText, serviceLines, updateLabel, updateWords, type UpdateEntry } from "./update-entry";
import { railEntry, updateStore, type Ask } from "./update-store";

export interface Update {
  entry: UpdateEntry;
  /** The popover's content while it is open. */
  ask: Ask | null;
  /** The download page did not open here: the popover says why. */
  openFailed: boolean;
  press(): void;
  confirm(): void;
  close(): void;
}

export function useUpdate(client: Client, enabled = true): Update {
  const store = updateStore(client);
  const state = useSyncExternalStore(store.subscribe, store.get);
  useEffect(() => (enabled ? store.watch() : undefined), [enabled, store]);
  return {
    entry: enabled ? railEntry(state) : { kind: "none" },
    ask: enabled && state.ask?.place === "rail" ? { ...state.ask, ...(state.ask.key === "service" && state.view?.oldService ? { service: state.view.oldService } : {}) } : null,
    openFailed: state.openFailed === "rail",
    press: () => store.press("rail"),
    confirm: store.confirm,
    close: store.close,
  };
}

/** What a restart would interrupt, and the choice: the same words from the sidebar and from Settings. */
export function UpdateConfirm({ ask, lang, onGo, onClose }: { ask: Ask; lang: string | null; onGo: () => void; onClose: () => void }) {
  const words = updateWords(lang);
  return (<>
    <p className="rail-update-version">{ask.service ? words.finish(ask.version) : words.to(ask.version)}</p>
    {ask.service && serviceLines(lang, ask.service).map((line) => <p key={line}>{line}</p>)}
    {ask.workers > 0 && <p>{words.workers(ask.workers)}</p>}
    {ask.turns > 0 && <p>{words.turns(ask.turns)}</p>}
    {!!ask.updates && <p>{words.updates(ask.updates)}</p>}
    {ask.unseen && <p>{words.unseen}</p>}
    {ask.warnings.map((warning) => <p key={warning} className="rail-update-warning">{words.warnings[warning]}</p>)}
    <div className="rail-update-actions">
      <button type="button" className="go" onClick={onGo}>{ask.service ? words.now : words.go}</button>
      <button type="button" onClick={onClose}>{words.close}</button>
    </div>
  </>);
}

/** The button and its popover; `compact` is the folded column's icon-only one. */
export function UpdateButton({ update, lang, compact = false }: { update: Update; lang: string | null; compact?: boolean }) {
  const { entry, ask, close } = update;
  const reason = update.openFailed && entry.kind === "error" && entry.retry === "open" ? errorText(lang, entry) : null;
  const open = ask !== null || reason !== null;
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target)) close(); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); close(); } };
    document.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", away, true); window.removeEventListener("keydown", key); };
  }, [open, close]);
  if (entry.kind === "none") return null;
  const words = updateWords(lang);
  const label = updateLabel(lang, entry);
  const title = entry.kind === "error" ? errorText(lang, entry) : entry.kind === "downloading" ? `${words.downloading} ${entry.version}`
    : entry.kind === "updating" ? `${words.updating} ${entry.version}` : entry.kind === "page" ? words.page(entry.version)
    : entry.kind === "service" ? words.finish(entry.version) : words.to(entry.version);
  const percent = entry.kind === "downloading" ? entry.percent : null;
  return (
    <div ref={root} className={`rail-update${compact ? " compact" : ""}`}>
      <button type="button" className={`rail-update-button${entry.kind === "error" ? " error" : ""}`} disabled={entry.kind === "downloading" || entry.kind === "updating"}
        title={compact && entry.kind !== "error" && entry.kind !== "page" ? `${label} · ${entry.version}` : title}
        aria-label={entry.kind === "page" ? title : compact ? label : undefined}
        aria-haspopup="dialog" aria-expanded={ask !== null} onClick={update.press}>
        <Icon name={entry.kind === "ready" || entry.kind === "service" ? "uturn" : "download"} size={13} />{!compact && <span>{label}</span>}
        {percent !== null && <span className="rail-update-bar" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${percent}%` }} /></span>}
      </button>
      {ask && (
        <ShellOverlay><div className="rail-update-pop" role="dialog" aria-label={ask.service ? words.finish(ask.version) : words.to(ask.version)}>
          <UpdateConfirm ask={ask} lang={lang} onGo={update.confirm} onClose={close} />
        </div></ShellOverlay>
      )}
      {reason !== null && <ShellOverlay><div className="rail-update-pop" role="alert"><p>{reason}</p></div></ShellOverlay>}
    </div>
  );
}
