import { useEffect, useState } from "react";
import { UPDATE_MINUTES, type DoctorCheck, type DoctorView } from "../contract/doctor";
import type { Lang } from "../../../Web/src/i18n";
import type { Key } from "../../../Web/src/locales/en";
import { RequestFailed, type Client } from "./client";
import { Icon } from "./icons";
import { say } from "./shortcut-labels";

/** A kept answer older than this is looked up again when the page opens (no polling while it stays shut). */
const FRESH_MS = 10 * 60_000;
/** Whether `latest` is a later version than `version` (dotted numbers, as the core compares them). */
const newer = (latest: string | null, version: string | null) =>
  !!latest && !!version && latest.localeCompare(version, undefined, { numeric: true }) > 0;
/** Installed by a package manager but not starting: the core keeps its command on the row, and running it repairs it. */
const broken = (check: DoctorCheck) => !check.version && !!check.path && !!check.latest && !!check.updateCommand && check.fix === check.updateCommand;
/** Older than the newest known or than the oldest Botling takes, or in need of repair. */
const outdated = (check: DoctorCheck) => broken(check) || newer(check.latest, check.version) || newer(check.minimum, check.version);

export function DoctorSection({ client, lang }: { client: Client; lang?: Lang | null }) {
  const [result, setResult] = useState<DoctorView | null>(null);
  const [running, setRunning] = useState(false);
  /** True: the check failed; words: why an update was refused. */
  const [problem, setProblem] = useState<boolean | string>(false);
  const state = result;
  useEffect(() => {
    let live = true, updated = false;
    const off = client.onEvent(({ event }) => {
      if (event.type === "doctor.updated" && live) { updated = true; setResult(event.doctor); }
    });
    void client.request({ type: "doctor.view" }).then(async value => {
      if (!live) return;
      if (!updated) setResult(value);
      if (!value.includedLatest || !value.checks.length || Date.now() - (value.checkedAt ?? 0) > FRESH_MS) {
        if (live) setRunning(true);
        value = await client.request({ type: "doctor.run", includeLatest: true });
      }
      if (live) setResult(previous => updated && previous && (previous.checkedAt ?? 0) > (value.checkedAt ?? 0) ? previous : value);
    }).catch(() => { if (live) setProblem(true); }).finally(() => { if (live) setRunning(false); });
    return () => { live = false; off(); };
  }, [client]);
  const rerun = async () => {
    setRunning(true); setProblem(false);
    try { setResult(await client.request({ type: "doctor.run", includeLatest: true })); }
    catch { setProblem(true); }
    finally { setRunning(false); }
  };
  const busy = running || state?.isRunning;
  // `doctor.updated` carries the progress and the end; the answer only covers the moment before the first one.
  const update = (tool: DoctorCheck["tool"], confirmed?: boolean) => {
    setProblem(false);
    void client.request({ type: "doctor.update", tool, ...(confirmed === undefined ? {} : { confirmed }) }).then(value => setResult(previous => {
      const known = previous?.updates?.[tool]?.state;
      return known && known !== "confirm" ? previous : value;
      // An older background service refuses it until it has restarted: trying again does not help.
    }), (error: unknown) => setProblem(error instanceof RequestFailed && error.error.code === "conflict" ? error.error.message : true));
  };
  const updatable = state?.checks.filter(check => outdated(check) && !check.updateBlocked && state.updates?.[check.tool]?.state !== "running") ?? [];
  return <section className="settings-group" aria-label="Command-line tools">
    <h3>Command-line tools</h3>
    <div className="settings-card">
      {!state?.checks.length && !problem && <p role="status">Checking…</p>}
      {state?.checks.map(check => <DoctorRow key={check.tool} check={check} client={client} refresh={setResult} lang={lang}
        run={state.updates?.[check.tool]} onUpdate={confirmed => update(check.tool, confirmed)} />)}
      <div className="settings-actions" style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <button type="button" disabled={busy} onClick={() => void rerun()}>Run again</button>
        {updatable.length > 1 && <button type="button" className="doctor-update-all" onClick={() => { for (const check of updatable) update(check.tool); }}
          aria-label={say(lang, "shell.providerUpdate.all")} title={say(lang, "shell.providerUpdate.all")}><Icon name="downloadAll" /></button>}
        {busy ? <span role="status">Checking…</span> : state?.checkedAt && <span className="settings-hint">Checked {new Date(state.checkedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>}
      </div>
      {problem && <p className="settings-note" role="alert">{problem === true ? "The check could not finish. Run again to retry." : problem}</p>}
    </div>
    <p className="settings-note">Claude Code, Codex, and Antigravity checks spend no tokens. Antigravity checks only local integrity; Google sign-in is not tested.</p>
  </section>;
}
function DoctorRow({ check, client, refresh, lang, run, onUpdate }: {
  check: DoctorCheck; client: Client; refresh: (view: DoctorView) => void; lang?: Lang | null;
  run?: NonNullable<DoctorView["updates"]>[DoctorCheck["tool"]]; onUpdate: (confirmed?: boolean) => void;
}) {
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => { setCopied(false); setFailed(false); }, [check.fix]);
  const updating = run?.state === "running";
  const available = outdated(check);
  // How the last update ended, until the version it speaks of is no longer the one here.
  const ended = run && (run.state === "done" || run.state === "failed") && (!check.version || (run.to ?? run.from ?? check.version) === check.version) ? run : null;
  const asking = run?.state === "confirm" && available ? run : null;
  const canUpdate = available && !check.updateBlocked;
  // Where the button stands, the command it runs is a copy icon beside it instead of a line of its own.
  const replaced = canUpdate && !!check.fix && check.fix === check.updateCommand;
  const pinned = check.tool === "antigravity" && check.updateBlocked !== "other" && check.minimum === "1.4.3";
  const word = (key: Extract<Key, `shell.providerUpdate.${string}`>, values: Record<string, string | number> = {}) =>
    say(lang, key, { name: check.name, n: UPDATE_MINUTES[check.tool], ...values });
  const copy = () => {
    void client.request({ type: "doctor.copy", tool: check.tool }).then(value => { setCopied(value.copied); setFailed(!value.copied); }, () => setFailed(true));
  };
  const color = check.status === "ok" ? "var(--green)" : check.status === "warning" ? "var(--orange)" : "var(--error)";
  return <div className="settings-row" style={{ display: "block" }}>
    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
      <span role="img" aria-label={check.status === "ok" ? "OK" : check.status === "warning" ? "Warning" : "Failing"} style={{ width: 9, height: 9, borderRadius: "50%", background: color }} />
      <strong>{check.name}</strong><span className="settings-hint">{check.version ?? "—"}</span>
      {check.version && check.latest && <span className="settings-hint">{newer(check.latest, check.version) ? `→ ${check.latest}` : word("shell.providerUpdate.newest")}</span>}
      {(canUpdate || updating) && <span className="settings-actions" style={{ display: "flex", gap: 6, padding: 0 }}>
        <button type="button" className="doctor-update" data-tool={check.tool} disabled={updating} onClick={() => onUpdate()}
          aria-label={word("shell.providerUpdate.button", { version: check.latest ?? check.minimum })}
          title={word("shell.providerUpdate.button", { version: check.latest ?? check.minimum })}><Icon name="download" /></button>
        {replaced && <button type="button" disabled={updating} onClick={copy} aria-label={word("shell.providerUpdate.copy")} title={word("shell.providerUpdate.copy")}>
          <Icon name={copied ? "check" : "copy"} /></button>}
      </span>}
      {updating && <span className="settings-hint" role="status">{word("shell.providerUpdate.running")}</span>}
      <span className="settings-hint" style={{ marginLeft: "auto" }}>{pinned ? "pinned " : "needs "}{check.minimum}{pinned ? "" : "+"}</span>
    </div>
    <div style={{ paddingLeft: 19 }}>
      <p className="settings-hint" style={{ color: check.status === "ok" ? undefined : color }}>{check.summary}</p>
      {check.path && <p className="settings-hint" title={check.path} style={{ overflowWrap: "anywhere", userSelect: "text" }}>{check.path}</p>}
      {asking && <div role="alert">
        <p className="settings-hint" style={{ color: "var(--orange)" }}>{[
          asking.workers ? word("shell.providerUpdate.workers", { n: asking.workers }) : "",
          asking.turns ? word("shell.providerUpdate.turns", { n: asking.turns }) : "",
          word("shell.providerUpdate.disturb")].filter(Boolean).join(lang === "zh-Hant" ? "" : " ")}</p>
        <div className="settings-actions" style={{ display: "flex", gap: 8 }}>
          <button type="button" onClick={() => onUpdate(true)}>{word("shell.providerUpdate.anyway")}</button>
          <button type="button" onClick={() => onUpdate(false)}>{word("shell.providerUpdate.cancel")}</button>
        </div>
      </div>}
      {ended?.state === "done" && <p className="settings-hint" role="status">
        {word(!ended.from ? "shell.providerUpdate.repaired"
          : ended.to !== ended.from ? "shell.providerUpdate.done" : available ? "shell.providerUpdate.channel" : "shell.providerUpdate.current",
          { from: ended.from ?? "", version: ended.to ?? "" })}</p>}
      {ended?.state === "failed" && <p className="settings-hint" role="alert" style={{ color: "var(--error)", overflowWrap: "anywhere", userSelect: "text" }}>
        {word("shell.providerUpdate.failed", { why: (ended.reason === "exit" && ended.detail) || word(`shell.providerUpdate.${ended.reason ?? "exit"}`) })}
      </p>}
      {ended?.state === "failed" && ended.reason !== "exit" && ended.detail && <p className="settings-hint" style={{ overflowWrap: "anywhere", userSelect: "text" }}>{ended.detail}</p>}
      {check.updateBlocked && (available || check.updateBlocked === "pinned") && <p className="settings-hint">{word(`shell.providerUpdate.${check.updateBlocked}`)}</p>}
      {check.tool === 'antigravity' && <div className="settings-actions">
        <p className="settings-hint">Install verified ACP 1.4.3 and the Botling helper to ~/Library/Application Support/Botling/runtimes/antigravity/1.4.3 on the local disk, then save this path. Google sign-in remains separate.</p>
        <button type="button" disabled={installing} onClick={() => {
          setInstalling(true); setInstallError(null);
          void client.request({ type: 'agy.runtime.install' }).then(refresh, error => setInstallError(error instanceof Error ? error.message : 'Installation failed. Retry.')).finally(() => setInstalling(false));
        }}>{installing ? 'Installing…' : 'Install locally and configure'}</button>
        {installError && <p role="alert">{installError}</p>}
      </div>}
      {check.fix && !replaced && <div className="settings-actions" style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <code style={{ flex: 1, overflowWrap: "anywhere", userSelect: "text" }}>{check.fix}</code>
        <button type="button" title="Copy the command, then run it in Terminal" onClick={copy}>{copied ? "Copied" : "Copy"}</button>
      </div>}
      {failed && <p className="settings-hint" role="alert">Could not copy. Select the command to copy it.</p>}
    </div>
  </div>;
}
