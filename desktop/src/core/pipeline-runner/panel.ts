import { WorkflowPanelDraft } from "../../contract/workflow";
import type { BotStore } from "../store/bot-store";

const key = "workflowPanel";

export function workflowPanel(store: BotStore, panel?: WorkflowPanelDraft): WorkflowPanelDraft {
  const settings = store.loadSettings();
  const saved = Object.hasOwn(settings, key) ? settings[key] : undefined;
  if (panel === undefined) return WorkflowPanelDraft.safeParse(saved).data ?? null;
  if (panel !== null || saved !== undefined) store.saveSetting(key, panel ?? undefined);
  return panel;
}
