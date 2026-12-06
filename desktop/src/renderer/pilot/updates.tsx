import { useRef, useState, type ReactNode } from "react";
import type { PilotBridge, PilotShellNotice } from "../../contract/pilot";
import { Icon } from "../icons";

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

export function PilotUpdateControls({ bridge, canRestartCore, shellNotice, children }: {
  bridge: Pick<PilotBridge, UpdateAction>; canRestartCore: boolean; shellNotice?: PilotShellNotice; children: ReactNode;
}) {
  const [menu, setMenu] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const { busy, error, run: update, clearError } = usePilotUpdates(bridge);
  function run(action: UpdateAction) {
    setMenu(false);
    return update(action);
  }

  return <>
    <header className="title-strip">
      {children}
      <div className="rail-new pilot-update-menu">
        <button type="button" className="bar-icon" aria-label="Pilot 更新" title="Pilot 更新"
          aria-expanded={menu} disabled={!!busy || confirm} onClick={() => setMenu(!menu)}>
          <Icon name="refresh" size={13} />
        </button>
        {menu && <div className="rail-new-menu right">
          <button type="button" className="soft-button" onClick={() => void run("pilotReloadUi")}>重新載入畫面</button>
          {canRestartCore && <button type="button" className="soft-button"
            onClick={() => void run("pilotRestartCore")}>重啟本機 Core</button>}
          <button type="button" className="soft-button" onClick={() => {
            setMenu(false);
            clearError();
            setConfirm(true);
          }}>重啟 App…</button>
        </div>}
      </div>
    </header>
    {shellNotice && <p role="alert" className="notice warn">
      {shellNotice === "incomplete" ? "畫面覆寫缺少必要檔案或無法讀取，已載入隨附畫面。" : "畫面覆寫啟動失敗，已載入隨附畫面。"}
    </p>}
    {confirm && <section className="notice pilot-restart-card" aria-label="主 Bot 的 App 重啟確認">
      <span>主 Bot · 重啟 App 會中斷本機執行中的工作。</span>
      <button type="button" className="soft-button" disabled={!!busy} onClick={() => {
        setConfirm(false);
        clearError();
      }}>取消</button>
      <button type="button" className="primary-button" disabled={!!busy}
        onClick={() => void run("pilotRestartApp")}>{busy ? "正在重啟…" : "確認重啟"}</button>
    </section>}
    {busy === "pilotRestartCore" && <p role="status" className="notice">正在重啟本機 Core…</p>}
    {error && <p role="alert" className="notice warn">{error}</p>}
  </>;
}
