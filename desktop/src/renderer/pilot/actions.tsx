import { createContext, useContext, useRef, useState } from "react";
import type { PilotBridge, PilotInput } from "../../contract/pilot";
import type { PilotWrites } from "./model";

export const PilotActions = createContext<{ post: PilotBridge["post"]; writes: PilotWrites } | null>(null);

export function usePilotActions() {
  const actions = useContext(PilotActions);
  if (!actions) throw new Error("Pilot actions are unavailable.");
  return actions;
}

export function failure(status: number) {
  if (status === 409) return "狀態已更新，請確認後重試。";
  if (status === 413) return "內容超出大小上限。";
  if (status === 415) return "資料格式不受支援。";
  if (status === 403) return "此操作未獲授權。";
  return status >= 500 ? "核心無法回應，請重試。" : `操作失敗（${status}）。`;
}

export function useWrite(key: string) {
  const { writes } = usePilotActions();
  const active = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<number>();
  async function run(input: () => PilotInput) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await writes.run(key, input);
      if (result && !result.ok) setError(result.status);
      return result;
    } finally {
      active.current = false;
      setBusy(false);
    }
  }
  return { busy, error, run, pending: writes.pending(key) };
}

export function ErrorText({ status }: { status?: number }) {
  return status ? <div role="alert" className="error">{failure(status)}</div> : null;
}
