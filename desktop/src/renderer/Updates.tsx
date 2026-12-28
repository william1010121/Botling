import { useState } from "react";
import type { UpdateView } from "../contract";
import type { Client } from "./client";
import { needsConfirm } from "./update-entry";
import { UpdateConfirm } from "./UpdateEntry";

/** Two separate actions: downloading never quits, and a normal quit never installs. */
export function UpdateActions({ client, state, onChange, lang = null }: { client: Client; state: UpdateView; onChange: (view: UpdateView) => void; lang?: string | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState<{ key: string; version: string; workers: number; turns: number; warnings: []; unseen: boolean } | null>(null);
  const stage = async () => {
    setBusy(true); setError(null);
    try { onChange(await client.request({ type: "updates.stage" })); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  };
  const restart = async () => {
    setBusy(true); setError(null); setAsk(null);
    try { await client.request({ type: "updates.restart" }); }
    catch (failure) { setError((failure as Error).message); setBusy(false); }
  };
  /** The sidebar button's question (UpdateEntry.tsx): what runs is read now, and a restart that would interrupt it asks first. */
  const press = async () => {
    if (ask) { setAsk(null); return; }
    setBusy(true); setError(null);
    const now = await client.request({ type: "devInstall.view" }).catch(() => null);
    if (now && !needsConfirm(now, [])) return restart();
    setAsk({ key: "release", version: state.readyVersion!, workers: now?.workers ?? 0, turns: now?.turns ?? 0, warnings: [], unseen: !now });
    setBusy(false);
  };
  return <>
    {state.readyVersion ? <span className="rail-update">
        <button type="button" disabled={busy} aria-haspopup="dialog" aria-expanded={ask !== null} onClick={() => void press()}>Restart to update</button>
        {ask && <div className="rail-update-pop" role="dialog">
          <UpdateConfirm ask={ask} lang={lang} onGo={() => void restart()} onClose={() => setAsk(null)} />
        </div>}
      </span>
      : state.newer?.asset && <button type="button" disabled={busy || !!state.installError} onClick={() => void stage()}>{busy ? "Downloading…" : "Download update"}</button>}
    {(error || state.installError) && <span role="status">{error || state.installError}</span>}
  </>;
}
