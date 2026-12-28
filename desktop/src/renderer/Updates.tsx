// Settings → Updates: "Check for updates" says what it found, and one Update press downloads and restarts (a .deb opens
// the download page; a run from source is updated from source). The state is the sidebar button's (update-store.ts).
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SettingsChange, SettingsView } from "../contract";
import type { Client } from "./client";
import { Group, Row, Toggle } from "./settings-controls";
import { errorText, serviceLines, updateLabel, updateStatus, updateWords } from "./update-entry";
import { causeLine, settingsEntry, updateStore } from "./update-store";
import { UpdateConfirm } from "./UpdateEntry";

export function Updates({ client, settings, change }: { client: Client; settings: SettingsView; change: (next: SettingsChange) => void }) {
  const store = updateStore(client);
  const state = useSyncExternalStore(store.subscribe, store.get);
  const { view, checking, checkFailed, ask } = state;
  const entry = settingsEntry(state);
  const lang = settings.effectiveLanguage;
  const words = updateWords(lang);
  const [linkError, setLinkError] = useState<string | null>(null);
  // This page is gone once it is closed: a download it started then waits instead of restarting by itself.
  const here = useRef(false);
  useEffect(() => { here.current = true; const stop = store.watch(); return () => { here.current = false; stop(); store.leave("settings"); }; }, [store]);
  useEffect(() => { store.refresh(); }, [store, settings.updateCheck]);
  const press = useCallback(() => store.press("settings", () => here.current), [store]);
  const openReleasePage = () => {
    setLinkError(null);
    void client.request({ type: "updates.open" }).catch((failure) => setLinkError(causeLine(failure)));
  };
  const working = entry.kind === "downloading" || entry.kind === "updating";
  const service = entry.kind === "service" ? view?.oldService : null;
  const label = service ? words.now : entry.kind === "downloading" && entry.percent !== null ? `${words.downloading} ${entry.percent}%` : updateLabel(lang, entry);
  // A download that failed before this window could hear it is in `error`; a failed check is the status line's.
  const unheard = view && view.checkError === null && !view.noRelease ? view.error : null;
  const problem = entry.kind === "error" ? errorText(lang, entry)
    : linkError !== null ? words.releaseFailed(linkError)
    : unheard ? words.stepFailed.download(causeLine(unheard.replace(/^Download failed: /, ""))) : null;
  const note = view?.updateBy === "source" ? words.fromSource : view?.updateBy === "page" && view.newer ? words.deb : null;
  return (
    <Group title={words.title}>
      <Toggle label={words.auto} checked={settings.updateCheck} onChange={(value) => change({ key: "updateCheck", value })} />
      <Row label={words.status} hint={<>
        <div role="status">{updateStatus(lang, view, checking, checkFailed)}</div>
        {note && <div>{note}</div>}
        {service && serviceLines(lang, service).map((line) => <div key={line}>{line}</div>)}
        {problem && <div className="settings-problem" role="alert">{problem}</div>}
      </>}>
        <span className="settings-actions update-actions">
          <button type="button" disabled={checking || working} onClick={() => { setLinkError(null); void store.check(); }}>{checking ? words.checking : words.check}</button>
          {entry.kind !== "none" && (
            <button type="button" className="go" disabled={working} onClick={press}
              title={entry.kind === "page" ? words.page(entry.version) : service ? words.finish(entry.version) : words.to(entry.version)}>{label}</button>
          )}
          {view?.newer && view.updateBy !== "page" && <button type="button" onClick={openReleasePage}>{words.releasePage}</button>}
        </span>
      </Row>
      {ask?.place === "settings" && (
        <div className="rail-update-pop inline" role="dialog" aria-label={words.to(ask.version)}>
          <UpdateConfirm ask={ask} lang={lang} onGo={store.confirm} onClose={store.close} />
        </div>
      )}
    </Group>
  );
}
