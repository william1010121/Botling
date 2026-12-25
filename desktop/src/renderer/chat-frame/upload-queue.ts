import { DeliveryUncertain, type DeliveryResult } from "../../../../Web/src/composer-host";
// The wire permits 40,000,000 base64 characters. Keep originals unchanged and encode one at a time.
export const MAX_UPLOAD_BYTES = 30_000_000;
export interface UploadItem { botID: string; file: File; state: 'queued' | 'uploading' | 'failed' | 'uncertain'; error?: string; tooLarge?: boolean; requestID?: string }
// The link's refusal of a command over the frame limit ("Not sent: too large to send.").
const TOO_LARGE = /too large to send/i;
export class UploadQueue {
  readonly items: UploadItem[] = [];
  private running = false;
  constructor(private upload: (botID: string, file: File) => Promise<void>, private changed: () => void) {}
  blocked(botID: string): boolean { return this.items.some(item => item.botID === botID); }
  add(botID: string, file: File): void {
    if (!file.size || file.size > MAX_UPLOAD_BYTES) throw new Error('Choose a nonempty file up to 30 MB. Larger files can use the + picker.');
    if (this.items.length >= 50 || this.items.reduce((sum, item) => sum + item.file.size, file.size) > 2 * MAX_UPLOAD_BYTES) throw new Error('Wait for the queued attachments before adding more.');
    this.items.push({ botID, file, state: 'queued' }); this.changed(); this.schedule();
  }
  retry(item: UploadItem): void { if (item.state !== 'failed' || item.tooLarge || !this.items.includes(item)) return; item.state = 'queued'; delete item.error; this.changed(); this.schedule(); }
  remove(item: UploadItem): void { if (item.state === 'uploading') return; const index = this.items.indexOf(item); if (index >= 0) this.items.splice(index, 1); this.changed(); }
  settle(requestID: string, result: DeliveryResult): void {
    const item = this.items.find(entry => entry.requestID === requestID && entry.state === 'uncertain');
    if (!item) return;
    if (result.ok) this.items.splice(this.items.indexOf(item), 1);
    else { item.state = 'failed'; this.explain(item, result.error || 'Request failed'); delete item.requestID; }
    this.changed();
  }
  private explain(item: UploadItem, error: string): void { item.error = error; item.tooLarge = TOO_LARGE.test(error); }
  private schedule(): void {
    if (this.running) return;
    this.running = true;
    // Let the queued indicator paint before reading/encoding the first file.
    setTimeout(() => { void this.drain(); }, 0);
  }
  private async drain(): Promise<void> {
    let item: UploadItem | undefined;
    while ((item = this.items.find(entry => entry.state === 'queued'))) {
      item.state = 'uploading'; this.changed();
      try { await this.upload(item.botID, item.file); this.items.splice(this.items.indexOf(item), 1); }
      catch (error) {
        item.state = error instanceof DeliveryUncertain ? 'uncertain' : 'failed';
        if (error instanceof DeliveryUncertain) item.requestID = error.requestID;
        this.explain(item, error instanceof Error ? error.message : String(error));
      }
      this.changed();
    }
    this.running = false;
  }
}
