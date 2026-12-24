import type { WorkerRoute, WorkerRoutes } from "../../desktop/src/contract/views-settings";

/** Optional acknowledged desktop transport; the native 1.x bridge stays unchanged. */
/** `uncertain`: no answer came and it could not be told whether it arrived (shown as unconfirmed, never as not sent). */
export interface DeliveryResult { ok: boolean; error?: string; uncertain?: boolean }
/** A lost acknowledgement is not evidence that the core rejected the operation. */
export class DeliveryUncertain extends Error {
  constructor(readonly requestID: string) {
    super('Delivery unconfirmed. It may already have been accepted. Sending again can duplicate it. Check the chat and attachments first.');
  }
}
export interface ProjectFile { path: string; url: string }
export interface FilePreview { text: string; status: "text" | "truncated" | "binary" | "unavailable" }
export type ModelEngine = 'claude' | 'codex' | 'agy';
export interface CodexWorkerSettings { model: string | null; effort: string | null; fast: boolean | null }
export interface ModelPreferences {
  graphicMode?: boolean;
  polishedMode?: boolean; slidesMode?: boolean;
  /** Ticket mode, and the ticket the next message is expected to go to ("new", or null to let the bot decide). */
  ticketMode?: boolean; ticketTarget?: string | null;
  botId: string; engines: ModelEngine[]; model: string | null; codexModel: string | null; agyModel: string | null; effort: string | null;
  /** The ⚙ popover's extra fields (the bot's own settings, as the bot settings page reads them). */
  primaryEffective?: ModelEngine; efforts?: Partial<Record<ModelEngine, string | null>>;
  subagentModel?: string | null; subagentEffort?: string | null; codexWorkers?: CodexWorkerSettings | null;
  agyWorkerModel?: string | null; agyWorkerEffort?: string | null;
  workerRoutes?: WorkerRoutes;
  workerRoute?: WorkerRoute | null;
}
export type ModelChange = Partial<Pick<ModelPreferences, 'ticketMode' | 'ticketTarget' | 'graphicMode' | 'polishedMode' | 'slidesMode' | 'model' | 'codexModel' | 'agyModel' | 'effort' | 'subagentModel' | 'subagentEffort' | 'codexWorkers' | 'agyWorkerModel' | 'agyWorkerEffort' | 'efforts'>>;
export interface ModelCatalog { status: string; message: string; models: {id: string; name: string; isDefault: boolean; efforts: string[] | null}[] }

export interface ComposerHost {
  modelSettings?(botID: string): Promise<ModelPreferences>;
  /** `refresh`: ask the engine again instead of the kept list. */
  modelCatalog?(botID: string, engine: ModelEngine, refresh?: boolean): Promise<ModelCatalog>;
  configureModels?(botID: string, change: ModelChange): Promise<ModelPreferences>;
  /** Opens this bot's full settings page in the app ("Full settings…" in the ⚙ popover). */
  openBotSettings?(): void;
  searchFiles?(botID: string, query: string): Promise<{files: ProjectFile[]; limited: boolean}>;
  previewFile?(botID: string, path: string): Promise<FilePreview>;
  send(action: { type: 'send'; botID: string; text: string; to?: string }, lateResult?: (result: DeliveryResult) => void): Promise<void>;
  upload?(file: File): void;
  uncertainSend?(botID: string): string | undefined;
  releaseUncertain?(requestID: string): void;
}
export let composerHost: ComposerHost | null = null;
export function setComposerHost(host: ComposerHost | null): void { composerHost = host; }
