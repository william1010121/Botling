import { WorkflowCoordinator, workflowGoal } from "../../contract/workflow";
import { setComposerHost, DeliveryUncertain } from '../../../../Web/src/composer-host';
import { fromShell, toShell, onTransportDisconnect, nativeChat } from './transport';
import { UploadQueue } from './upload-queue';
import { ComposerRequests, ACCEPTANCE_TIMEOUT_MS } from './composer-requests';
import { pageDraftStore } from './draft-keep';

let modelRequestID = 0;
const modelRequests = new Map<number, {resolve: (value: any) => void; reject: (error: Error) => void}>();
function modelRequest(botID: string, operation: string, value?: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const requestID = ++modelRequestID;
    // A configure acknowledgement must settle before another user turn can be sent.
    const timer = operation === 'save' ? undefined : setTimeout(() => {
      modelRequests.delete(requestID); reject(new Error('Model request timed out. Retry.'));
    }, 15000);
    modelRequests.set(requestID, {resolve: result => {clearTimeout(timer); resolve(result);}, reject: error => {clearTimeout(timer); reject(error);}});
    toShell({botling:'action',action:{type:'composerModels',botID,requestID,operation,value}});
  });
}
fromShell(message => {
  if(message.botling !== 'composerModelsResult') return;
  const pending=modelRequests.get(message.requestID); modelRequests.delete(message.requestID);
  if(message.error) pending?.reject(new Error(message.error)); else pending?.resolve(message.value);
});
let fileRequestID = 0;
const fileRequests = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
function projectRequest(botID: string, type: string, value: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const requestID = ++fileRequestID;
    const timer = setTimeout(() => { fileRequests.delete(requestID); reject(new Error('File request timed out')); }, 10000);
    fileRequests.set(requestID, { resolve: result => { clearTimeout(timer); resolve(result); }, reject: error => { clearTimeout(timer); reject(error); } });
    toShell({botling: 'action', action: {type, botID, requestID, value}});
  });
}
fromShell(message => {
  if(message.botling !== 'projectFilesResult') return;
  const pending = fileRequests.get(message.requestID); fileRequests.delete(message.requestID);
  if(message.error) pending?.reject(new Error(message.error)); else pending?.resolve(message.value);
});
const sending = new Set<string>();
// Dropped files being attached by their path (no size limit: nothing is read here).
const attaching = new Map<string, number>();
async function attachByPath(botID: string, file: File): Promise<void> {
  attaching.set(botID, (attaching.get(botID) ?? 0) + 1);
  let attached = false;
  try { attached = await nativeChat!.attachFile(file, botID); } catch { attached = false; }
  finally { const left = (attaching.get(botID) ?? 1) - 1; if (left) attaching.set(botID, left); else attaching.delete(botID); }
  // No path (a pasted picture, a file the page made) or refused: read it here as before.
  if (!attached) { try { uploads.add(botID, file); } catch (error) { warning = error instanceof Error ? error.message : String(error); } }
  render();
}
let selected: string | undefined;
let picker = false;
let warning = '';
let status: HTMLElement | null = null;
const requests = new ComposerRequests(action => toShell({ botling: 'action', action }), () => queueMicrotask(render), pageDraftStore());
onTransportDisconnect(() => requests.disconnect());
export function readOriginal(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const timer = setTimeout(() => { reject(new Error(`Reading ${file.name} timed out; no upload was dispatched.`)); reader.abort(); }, ACCEPTANCE_TIMEOUT_MS);
    reader.onloadend = () => clearTimeout(timer);
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.onabort = () => reject(new Error(`Reading ${file.name} was cancelled`));
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      if (comma < 0) reject(new Error(`Could not encode ${file.name}`));
      else resolve(result.slice(comma + 1));
    };
    try { reader.readAsDataURL(file); } catch (error) { clearTimeout(timer); reject(error); }
  });
}
const uploads = new UploadQueue(async (botID, file) => {
  const base64 = await readOriginal(file);
  let uncertainID: string | undefined;
  try {
    await requests.request({ type: 'addFileData', botID, name: file.name || `Pasted image.${file.type.split('/')[1] || 'png'}`, base64 }, result => { if (uncertainID) uploads.settle(uncertainID, result); });
  } catch (error) {
    if (error instanceof DeliveryUncertain) uncertainID = error.requestID;
    throw error;
  }
}, render);
function render(): void {
  const composer = document.querySelector('.composer');
  if (!composer) return;
  if (!status?.isConnected) { status = document.createElement('div'); status.className = 'composer-upload-status'; status.setAttribute('role', 'status'); composer.append(status); }
  status.replaceChildren();
  if (warning || picker) { const line = document.createElement('div'); line.textContent = warning || 'Choosing / adding attachments…'; status.append(line); }
  for (const item of uploads.items.filter(item => item.botID === selected)) {
    const row = document.createElement('div');
    row.textContent = `${item.file.name}: ${item.state === 'failed' || item.state === 'uncertain' ? item.error : item.state === 'queued' ? 'Queued…' : 'Adding…'}`;
    if (item.state === 'failed') {
      const retry = document.createElement('button'); retry.textContent = 'Retry'; retry.onclick = () => uploads.retry(item); row.append(retry);
    }
    if (item.state !== 'uploading' && item.state !== 'uncertain') {
      const remove = document.createElement('button'); remove.textContent = 'Remove'; remove.onclick = () => uploads.remove(item); row.append(remove);
    }
    status.append(row);
  }
  for (const delivery of (selected ? requests.unknown(selected) : []).filter(item => item.type !== 'send')) {
    const row = document.createElement('div');
    row.textContent = 'Attachment delivery unconfirmed. It may already be attached. Check the attachment list before adding it again. ';
    const checked = document.createElement('button'); checked.textContent = 'I checked attachments — discard queued copy';
    checked.onclick = () => {
      const item = uploads.items.find(item => item.requestID === delivery.requestID);
      if (item) uploads.remove(item);
      requests.forget(delivery.requestID);
    };
    row.append(checked); status.append(row);
  }
}
fromShell(message => {
  if (message.botling === 'composerResult') {
    requests.response(message.requestID, { ok: message.ok, ...(message.error ? { error: message.error } : {}), ...(message.uncertain ? { uncertain: true } : {}) });
  } else if (message.botling === 'state') {
    selected = message.state.botID; queueMicrotask(render);
  }
});
let workflowDefault: { botID: string; choice: WorkflowCoordinator } | undefined;
export function syncWorkflowDefault(botID: string, engine: WorkflowCoordinator["engine"] | undefined): void {
  workflowDefault = engine ? { botID, choice: { engine, model: null, effort: null } } : undefined;
}

const workflowPreferences = new Map<string, WorkflowCoordinator>();
const workflowKey = (botId: string) => `botling.workflow.coordinator.${botId}`;
function workflowCoordinator(botId: string): WorkflowCoordinator | undefined {
  const selected = workflowPreferences.get(botId);
  if (selected) return selected;
  try { return WorkflowCoordinator.safeParse(JSON.parse(localStorage.getItem(workflowKey(botId)) ?? "null")).data; }
  catch { return undefined; }
}

setComposerHost({
  workflowCoordinator,
  saveWorkflowCoordinator(botID, choice) {
    const value = WorkflowCoordinator.safeParse(choice).data;
    if (!value) return undefined;
    workflowPreferences.set(botID, value);
    try { localStorage.setItem(workflowKey(botID), JSON.stringify(value)); } catch { /* Retain the current session's choice. */ }
    return value;
  },
  modelSettings: botID => modelRequest(botID, 'settings'),
  modelCatalog: (botID, engine) => modelRequest(botID, 'catalog', engine),
  configureModels: (botID, change) => modelRequest(botID, 'save', change),
  openBotSettings: () => toShell({botling: 'action', action: {type: 'shellCommand', command: 'botSettings'}}),
  searchFiles: (botID, query) => projectRequest(botID, "searchProjectFiles", query),
  previewFile: (botID, path) => projectRequest(botID, "previewProjectFile", path),
  uncertainSend(botID) { return requests.unknown(botID).find(item => item.type === 'send')?.requestID; },
  releaseUncertain(requestID) { requests.forget(requestID); },
  async send(action, lateResult) {
    const unknown = requests.unknown(action.botID).find(item => item.type === 'send');
    if (unknown) throw new DeliveryUncertain(unknown.requestID);
    if (requests.unknown(action.botID).length) throw new Error('Check the unconfirmed attachments before sending.');
    if (uploads.blocked(action.botID) || attaching.has(action.botID) || picker) throw new Error('Finish or remove the pending attachments before sending.');
    if (sending.has(action.botID)) throw new Error('Still waiting for acceptance.');
    sending.add(action.botID);
    const coordinator = workflowGoal(action.text) !== undefined
      ? workflowCoordinator(action.botID) ?? (workflowDefault?.botID === action.botID ? workflowDefault.choice : undefined)
      : undefined;
    try { await requests.request(coordinator ? { ...action, coordinator } : action, lateResult); } finally { sending.delete(action.botID); }
  },
  upload(file) {
    const botID = document.documentElement.dataset.chat;
    try {
      if (!botID || sending.has(botID)) throw new Error('Wait for message acceptance before adding attachments.');
      warning = '';
      if (nativeChat && typeof nativeChat.attachFile === 'function') void attachByPath(botID, file);
      else uploads.add(botID, file);
    } catch (error) { warning = error instanceof Error ? error.message : String(error); render(); }
  },
});
export function pickAttachments(): void {
  const botID = document.documentElement.dataset.chat;
  if (!botID || picker) return;
  if (requests.unknown(botID).some(item => item.type === 'pickFiles')) { render(); return; }
  if (sending.has(botID)) { warning = 'Wait for message acceptance before adding attachments.'; render(); return; }
  picker = true; warning = ''; render();
  void requests.request({ type: 'pickFiles', botID }).catch(error => { if (!(error instanceof DeliveryUncertain)) warning = String(error); }).finally(() => { picker = false; render(); });
}
