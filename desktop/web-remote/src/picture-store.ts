// Remote v1 page (docs/remote-v1.md): the pictures chosen and not sent yet, kept in this browser (IndexedDB, a database
// of its own) so a reload or iOS closing the page does not lose them. This is only the copy on disk: `pictures.ts` holds
// every record in memory too, so a browser without storage (or a full one) still sends them while the page stays open.
// A record goes when its message was taken, when it is removed from the tray, and when its host is removed.

export interface PictureRecord {
  /** The upload's id at the host (`upload.begin`). */
  id: string;
  hostId: string;
  botId: string;
  name: string;
  mime: "image/jpeg" | "image/png";
  size: number;
  sha256: string;
  data: ArrayBuffer;
  /** A small `data:` URL (the page's CSP allows no `blob:`). */
  thumb: string;
  at: number;
}

export interface PictureDisk {
  all(): Promise<PictureRecord[]>;
  /** False: not stored (no storage, or full). */
  put(record: PictureRecord): Promise<boolean>;
  remove(id: string): Promise<void>;
}

const DB = "botling-remote-pictures";
const STORE = "pictures";

/** The browser's IndexedDB; every failure (private mode, quota, none at all) is swallowed: memory is what counts. */
export class IndexedPictureDisk implements PictureDisk {
  private opened: Promise<IDBDatabase | null> | null = null;

  constructor(private readonly factory: IDBFactory | undefined = typeof indexedDB === "undefined" ? undefined : indexedDB) {}

  private open(): Promise<IDBDatabase | null> {
    this.opened ??= new Promise((resolve) => {
      try {
        const request = this.factory?.open(DB, 1);
        if (!request) return resolve(null);
        request.onupgradeneeded = () => { request.result.createObjectStore(STORE, { keyPath: "id" }); };
        request.onsuccess = () => {
          // iOS may drop the connection of a page long in the background: opened again the next time.
          request.result.onclose = () => { this.opened = null; };
          resolve(request.result);
        };
        request.onerror = request.onblocked = () => resolve(null);
      } catch { resolve(null); }
    });
    return this.opened;
  }

  private async run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
    const db = await this.open();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const transaction = db.transaction(STORE, mode);
        const request = work(transaction.objectStore(STORE));
        transaction.oncomplete = () => resolve(request.result);
        transaction.onerror = transaction.onabort = () => resolve(null);
      } catch { resolve(null); }
    });
  }

  async all(): Promise<PictureRecord[]> { return (await this.run("readonly", (store) => store.getAll() as IDBRequest<PictureRecord[]>)) ?? []; }
  async put(record: PictureRecord): Promise<boolean> { return await this.run("readwrite", (store) => store.put(record)) !== null; }
  async remove(id: string): Promise<void> { await this.run("readwrite", (store) => store.delete(id)); }
}
