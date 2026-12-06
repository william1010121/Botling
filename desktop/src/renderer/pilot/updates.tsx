import { useCallback, useRef, useState } from "react";
import type { PilotBridge, PilotShellNotice } from "../../contract/pilot";
import { Icon } from "../icons";
import { useDismiss } from "./composer";

type UpdateAction = "pilotReloadUi" | "pilotRestartCore" | "pilotRestartApp";
const errors: Record<UpdateAction, string> = {
  pilotReloadUi: "無法重新載入畫面。",
  pilotRestartCore: "無法重啟本機 Core。",
  pilotRestartApp: "無法重啟 App。",
};

export function usePilotUpdates(bridge: Pick<PilotBridge, UpdateAction>) {
  const [busy, setBusy] = useState<UpdateAction>();
  const [error, setError] = useState("");
  const pending = useRef(false);

  async function run(action: UpdateAction) {
    if (pending.current) return;
    pending.current = true;
    setBusy(action);
    setError("");
    try {
      await bridge[action]();
    } catch {
      setError(errors[action]);
    } finally {
      pending.current = false;
      setBusy(undefined);
    }
  }

  return { busy, error, run, clearError: () => setError("") };
}

/** The bundled screen came back because the override failed: said once under the top bar. */
export function ShellNotice({ notice }: { notice?: PilotShellNotice }) {
  if (!notice) return null;
  return <p role="alert" className="notice warn shell-notice">
    {notice === "incomplete" ? "畫面覆寫缺少必要檔案或無法讀取，已載入隨附畫面。" : "畫面覆寫啟動失敗，已載入隨附畫面。"}
  </p>;
}

/**
 * The ↻ icon at the right of the top bar: a menu of rows (the rail's `.rail-new-menu .rail-button` look), and the App restart
 * asked in a small card under it, so nothing pushes the page down.
 */
export function PilotUpdateMenu({ bridge, canRestartCore }: {
  bridge: Pick<PilotBridge, UpdateAction>; canRestartCore: boolean;
}) {
  const [menu, setMenu] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const { busy, error, run: update, clearError } = usePilotUpdates(bridge);
  const root = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => setMenu(false), []);
  useDismiss(menu, root, closeMenu);
  function run(action: UpdateAction) {
    setMenu(false);
    return update(action);
  }

  return <div ref={root} className="pilot-update-menu">
    {busy === "pilotRestartCore" && <span role="status" className="strip-status" data-status="working"><i />正在重啟本機 Core…</span>}
    <button type="button" className="bar-icon" aria-label="Pilot 更新" title="Pilot 更新" aria-haspopup="menu"
      aria-expanded={menu} disabled={!!busy || confirm} onClick={() => setMenu(!menu)}>
      <Icon name="refresh" size={14} />
    </button>
    {menu && <div className="pop-menu" role="menu" aria-label="Pilot 更新">
      <button type="button" role="menuitem" className="menu-row" onClick={() => void run("pilotReloadUi")}>
        <Icon name="refresh" size={13} />重新載入畫面</button>
      {canRestartCore && <button type="button" role="menuitem" className="menu-row"
        onClick={() => void run("pilotRestartCore")}><Icon name="uturn" size={13} />重啟本機 Core</button>}
      <button type="button" role="menuitem" className="menu-row" onClick={() => {
        setMenu(false);
        clearError();
        setConfirm(true);
      }}><Icon name="stop" size={13} />重啟 App…</button>
    </div>}
    {confirm && <section className="pop-card" aria-label="主 Bot 的 App 重啟確認">
      <p>主 Bot · 重啟 App 會中斷本機執行中的工作。</p>
      {error && <p role="alert" className="pop-card-error">{error}</p>}
      <div className="pop-card-actions">
        <button type="button" className="soft-button" disabled={!!busy} onClick={() => {
          setConfirm(false);
          clearError();
        }}>取消</button>
        <button type="button" className="primary-button" disabled={!!busy}
          onClick={() => void run("pilotRestartApp")}>{busy ? "正在重啟…" : "確認重啟"}</button>
      </div>
    </section>}
    {!confirm && error && <section className="pop-card" aria-label="更新失敗">
      <p role="alert" className="pop-card-error">{error}</p>
      <div className="pop-card-actions">
        <button type="button" className="soft-button" onClick={clearError}>知道了</button>
      </div>
    </section>}
  </div>;
}
