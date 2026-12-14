import type { BotView, SubagentRowView } from "../../contract";
import type { Client } from "../client";
import { StorageTab } from "../StorageTab";
import { say } from "../shortcut-labels";
import { WorkerAskBar } from "../Workers";
import { filesChanged } from "../../contract/files-changed";
import type { AskWorker } from "../worker-panel";
import type { WorkspaceView } from "../store";

/** The app's own Storage tab in the main area (StorageTab.tsx), in place of a plugin's tab. */
export function StoragePage({ client, bot, lang, onError }: { client: Client; bot: BotView; lang: Parameters<typeof say>[0]; onError: (failure: unknown) => void }) {
  return (
    <div className="main-tab storage-main" role="region" aria-label={say(lang, "storage.tab")}>
      <StorageTab key={bot.id} client={client} botId={bot.id} botName={bot.name} lang={lang} onError={onError} />
    </div>
  );
}

/** "Ask <owner>" and the files a worker changed, under the worker shown in the main area. */
export function WorkerBar({ client, bot, worker, subagent, onAsk,
  fail }: { client: Client; bot: BotView; worker: SubagentRowView; subagent: NonNullable<WorkspaceView["subagent"]>; onAsk: (ownerId: string,
  worker: AskWorker) => void; fail: (failure: unknown) => void }) {
  return (
    <WorkerAskBar owner={bot} worker={worker} files={filesChanged(subagent.steps)} onAsk={onAsk}
      canResume={subagent.status !== "running" && !!subagent.resumeRun}
      onOpenFile={(path) => { void client.request({ type: "worker.file", botId: bot.id, subagentId: worker.id, path }).catch(fail); }} />
  );
}
