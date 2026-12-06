import { createContext, useContext, useState, useSyncExternalStore } from "react";
import type { PilotBridge, PilotInput } from "../../contract/pilot";
import type { PilotWrites } from "./model";

export const PilotActions = createContext<{ post: PilotBridge["post"]; writes: PilotWrites; machineId?: string } | null>(null);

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

export function useDraft(key: string, fallback = "") {
  const { writes } = usePilotActions();
  const text = useSyncExternalStore(writes.listen, () => writes.draft(key) ?? fallback);
  return [text, (value: string) => writes.setDraft(key, value, fallback)] as const;
}

export function useWrite(key: string) {
  const { writes } = usePilotActions();
  useSyncExternalStore(writes.listen, writes.revision);
  const [error, setError] = useState<number>();
  async function run(input: () => PilotInput) {
    if (writes.busy(key)) return;
    setError(undefined);
    const result = await writes.run(key, input);
    if (result && !result.ok) setError(result.status);
    return result;
  }
  return { busy: writes.busy(key), error, run, pending: writes.pending(key) };
}

export function ErrorText({ status }: { status?: number }) {
  return status ? <div role="alert" className="error">{failure(status)}</div> : null;
}
