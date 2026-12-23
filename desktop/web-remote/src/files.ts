// The files a bot's line links, on the Remote v1 page (docs/remote-v1.md): the chip or picture at the link's place (a
// picture's place keeps one height, so its arrival moves no words), the
// full screen preview, and the reading of the bytes. markdown.ts marks the links; `file.read` gives the pieces.
//
// One piece is out at a time, of one file, so the chat's own reads and words are never more than one piece behind: the
// preview's file first, then what a chip says about itself, then the pictures in view. A piece is sized to take about a
// second. A lost connection goes on from the last piece; a file that changed meanwhile starts over at the next tap.
// Bytes are held in memory only while their chat is shown (a preview's only while it is open), never stored.
import { fileKind } from "../../src/remote/file-links";
import type { FilePiece } from "../../src/remote/wire";
import type { CallResult } from "./client";
import { h, svg } from "./dom";
import type { PdfView } from "./pdf-view";

/** A picture up to this size is read by itself when it comes near; a larger one waits for a tap. */
export const AUTO_PICTURE_BYTES = 6 * 1024 * 1024;
const FIRST_PIECE = 16 * 1024;
const LEAST_PIECE = 8 * 1024;
const MOST_PIECE = 128 * 1024;
/** How long a piece is meant to take (ms). */
const PIECE_MS = 1_000;
/** Least time between two requests (ms): leaves the host's and the relay's message rate to the chat. */
const GAP_MS = 90;
/** Failed pieces in a row before a file is given up (a tap tries again). */
const TRIES = 4;

const zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language);
const W = zh ? {
  pdf: "PDF", image: "圖片", video: "影片", file: "檔案", offline: "需要連線", waiting: "等待連線…", loading: "讀取中", close: "關閉", download: "下載", share: "分享或儲存",
  retry: "再試一次", oldHost: "電腦上的 Botling 要更新才能顯示圖片", noKind: "手機無法顯示這種圖片", noPreview: "這個檔案只能下載", cannotPlay: "這支手機播不了這個格式，可以下載", cannotDraw: "無法預覽這個 PDF，可以下載",
  page: (n: number, all: number) => `第 ${n} 頁，共 ${all} 頁`,
  errors: { not_found: "電腦上找不到這個檔案了", forbidden: "這個檔案不能從手機讀取", too_large: "超過 100 MB，請在電腦上開", changed: "檔案在傳送途中變了", revoked: "這台裝置已取消配對", other: "讀不到這個檔案" },
} : {
  pdf: "PDF", image: "Picture", video: "Video", file: "File", offline: "Needs a connection", waiting: "Waiting for the connection…", loading: "Loading", close: "Close", download: "Download", share: "Share or save",
  retry: "Try again", oldHost: "Update Botling on the computer to see pictures", noKind: "A phone cannot show this kind of picture", noPreview: "This file can only be downloaded", cannotPlay: "This phone cannot play this format. You can download it.", cannotDraw: "This PDF cannot be shown. You can download it.",
  page: (n: number, all: number) => `Page ${n} of ${all}`,
  errors: { not_found: "That file is no longer on the computer", forbidden: "That file cannot be read from a phone", too_large: "Over 100 MB: open it on the computer", changed: "The file changed while it was being sent", revoked: "This device is no longer paired", other: "Could not read that file" },
};

const ICONS = {
  pdf: "M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6",
  file: "M7 3h7l5 5v13H7zM14 3v5h5",
  video: "M4 6h11v12H4zM15 10l5-3v10l-5-3",
  image: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4",
  download: "M12 4v11M7 11l5 5 5-5M5 20h14",
  share: "M12 15V4M8 8l4-4 4 4M7 12H5v8h14v-8h-2",
  close: "M6 6l12 12M18 6L6 18",
  retry: "M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5",
};
type Kind = FilePiece["kind"];

export function sizeText(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
  return `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} MB`;
}

export interface FileArgs { botId: string; messageId: string; link: string; offset: number; length: number; version?: string }
export interface ChatFilesDeps {
  call(hostId: string, args: FileArgs): Promise<CallResult<FilePiece>>;
  /** Whether that host is connected, and whether its agent reads files (only meaningful while connected). */
  host(hostId: string): { live: boolean; files: boolean };
  scroller(): HTMLElement | null;
  /** A picture came and the chat grew: the page keeps its end in view. */
  onResize(resize: () => void): void;
  /** The system's back closes the preview (back.ts). */
  history: { overlayOpened(close: () => void): void; overlayClosed(): void };
  /** The PDF drawer (pdfview.js, loaded when first needed); tests give their own. */
  loadPdf?: () => Promise<typeof import("./pdf-view")>;
}

/** One linked file of the chat shown. */
interface Linked {
  key: string; hostId: string; botId: string; messageId: string; link: string; name: string;
  /** What the line calls it (the link's words). */
  label: string;
  /** A Markdown picture: shown in place. */
  picture: boolean;
  meta: { kind: Kind; type: string; size: number; version: string } | null;
  parts: ArrayBuffer[]; got: number; blob: Blob | null;
  /** The picture's address once read (a data: URL; the page's policy takes no blob: picture). */
  src: string | null;
  error: string | null;
  /** What it is read for: the preview, to say what it is, or to show it in place. */
  wants: { open: boolean; stat: boolean; show: boolean };
  tries: number;
  notBefore: number;
  /** Its chips and pictures in the chat's lines. */
  places: Map<number, HTMLElement>;
}

const STORE = "remote.files";

export class ChatFiles {
  /** The preview, over the whole page. */
  readonly el: HTMLElement;
  private readonly files = new Map<string, Linked>();
  private chat: string | null = null;
  /** Chat left and come back: its places are made anew. */
  private epoch = 0;
  private viewing: Linked | null = null;
  private pumping = false;
  private sentAt = 0;
  private piece = FIRST_PIECE;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private observer: IntersectionObserver | null | undefined;
  private readonly near = new WeakMap<Element, Linked>();
  private readonly bar: { name: HTMLElement; save: HTMLButtonElement; close: HTMLButtonElement };
  private readonly body: HTMLElement;
  private readonly content: HTMLElement;
  private readonly status: HTMLElement;
  /** What the preview shows now (the file's blob is in), and how to take it away. */
  private shown: { pdf: PdfView | null; url: string | null } | null = null;
  private showing = false;
  private zoom = 1;
  private back: Element | null = null;
  /** Hosts whose agent reads files, as last connected (kept, so a chat opened offline still has its chips). */
  private readonly able: Set<string>;

  constructor(private readonly deps: ChatFilesDeps) {
    let kept: unknown = [];
    try { kept = JSON.parse(localStorage.getItem(STORE) ?? "[]"); } catch { /* nothing kept */ }
    this.able = new Set(Array.isArray(kept) ? kept.filter((item): item is string => typeof item === "string") : []);
    const close = h("button", { class: "icon-btn viewer-close", "aria-label": W.close, title: W.close, onclick: () => this.close() }, svg(ICONS.close, W.close));
    const share = this.shares();
    const save = h("button", { class: "icon-btn viewer-save", "aria-label": share ? W.share : W.download, title: share ? W.share : W.download, onclick: () => this.save() }, svg(share ? ICONS.share : ICONS.download, share ? W.share : W.download));
    const name = h("div", { class: "viewer-name" });
    this.bar = { name, save, close };
    this.content = h("div", { class: "viewer-content" });
    this.status = h("div", { class: "viewer-status", role: "status" });
    this.body = h("div", { class: "viewer-body" }, this.content, this.status);
    this.el = h("div", { class: "viewer", role: "dialog", "aria-modal": "true", tabindex: "-1" }, h("div", { class: "viewer-bar" }, close, name, save), this.body);
    this.el.hidden = true;
    this.el.addEventListener("keydown", (event) => { if (event.key === "Escape") this.close(); });
    this.pinch();
  }

  get open(): boolean { return this.viewing !== null; }

  // ---------- The chat's lines ----------

  /** What of a host and this chat changes how a line's links are drawn (in the line's redraw key). */
  sig(hostId: string): string { return `${this.supported(hostId)}/${this.old(hostId)}/${this.epoch}`; }

  /** A connected host whose agent reads no files. */
  private old(hostId: string): boolean {
    const host = this.deps.host(hostId);
    return host.live && !host.files;
  }

  private supported(hostId: string): boolean {
    const host = this.deps.host(hostId);
    if (host.live && host.files !== this.able.has(hostId)) {
      if (host.files) this.able.add(hostId); else this.able.delete(hostId);
      this.keepAble();
    }
    return this.able.has(hostId);
  }

  private keepAble(): void {
    try { localStorage.setItem(STORE, JSON.stringify([...this.able])); } catch { /* memory only */ }
  }

  /**
   * Puts a chip or a picture where a line marked a file link. An older agent: the link stays its name, and a picture
   * says why it is not shown.
   */
  decorate(nodes: HTMLElement[], hostId: string, botId: string, messageId: string): void {
    let marks = nodes.flatMap((node) => [...node.querySelectorAll<HTMLElement>(".md-file")]);
    if (!marks.length) return;
    const note = (mark: HTMLElement, words: string) => mark.append(h("span", { class: "file-note" }, words));
    if (!this.supported(hostId)) {
      if (this.old(hostId)) for (const mark of marks) if (mark.dataset.picture !== undefined) note(mark, W.oldHost);
      return;
    }
    marks = marks.filter((mark) => {
      if (fileKind(mark.dataset.name!)) return true;
      note(mark, W.noKind);
      return false;
    });
    const count = new Map<string, number>();
    for (const mark of marks) {
      const link = mark.dataset.file!, key = `${hostId}/${botId}/${messageId}/${link}`;
      let file = this.files.get(key);
      if (!file) {
        file = { key, hostId, botId, messageId, link, name: mark.dataset.name!, label: mark.textContent || mark.dataset.name!, picture: mark.dataset.picture !== undefined && /\.(png|jpe?g|gif|webp)$/i.test(mark.dataset.name!), meta: null, parts: [], got: 0, blob: null, src: null, error: null, wants: { open: false, stat: false, show: false }, tries: 0, notBefore: 0, places: new Map() };
        this.files.set(key, file);
      }
      const n = count.get(key) ?? 0;
      count.set(key, n + 1);
      let place = file.places.get(n);
      if (!place) {
        // `data-render`: an update of the line moves this element where it belongs and leaves its inside alone (dom.ts).
        place = document.createElement("span");
        place.className = file.picture ? "file-pic" : "file-place";
        place.dataset.render = `file/${link}/${n}/${this.epoch}`;
        file.places.set(n, place);
        this.paint(file);
        const observer = this.watcher();
        this.near.set(place, file);
        if (observer) observer.observe(place);
        else this.seen(file);
      }
      mark.replaceWith(place);
    }
  }

  private watcher(): IntersectionObserver | null {
    if (this.observer !== undefined) return this.observer;
    if (typeof IntersectionObserver === "undefined") return this.observer = null;
    this.observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const file = this.near.get(entry.target);
        if (!entry.isIntersecting || !file) continue;
        this.observer!.unobserve(entry.target);
        this.seen(file);
      }
    }, { root: this.deps.scroller(), rootMargin: "600px 0px" });
    return this.observer;
  }

  /** A link came near the view: ask what it is; a picture is read. */
  private seen(file: Linked): void {
    if (file.picture) file.wants.show = true;
    else file.wants.stat = true;
    void this.pump();
  }

  private paint(file: Linked): void {
    for (const place of file.places.values()) {
      if (file.src) {
        if (place.dataset.said === "shot") continue;
        place.dataset.said = "shot";
        const image = h("img", { src: file.src, alt: file.label });
        image.addEventListener("error", () => this.broken(file));
        const button = h("button", { class: "file-shot", "aria-label": `${W.image} ${file.name}`, onclick: () => this.view(file) }, image);
        // Put in once its size is known, so a chat at its end stays there.
        void Promise.resolve(image.decode?.()).catch(() => undefined).then(() => this.deps.onResize(() => {
          if (file.src) place.replaceChildren(button);
        }));
        continue;
      }
      const kind = file.meta?.kind ?? kindOfName(file.name);
      const said = this.said(file);
      // Only a change redraws it: a chip replaced under a finger would lose the tap.
      const drawn = `${kind}/${!!file.error}/${said}`;
      if (place.dataset.said === drawn) continue;
      place.dataset.said = drawn;
      // A picture that cannot be read needs no picture's room.
      if (file.picture) place.className = file.error ? "file-pic failed" : "file-pic";
      place.replaceChildren(h("button", { class: `file-chip${file.error ? " failed" : ""}`, "aria-label": `${W[kind]} ${file.label}${said ? `, ${said}` : ""}`, onclick: () => this.view(file) },
        svg(ICONS[kind], W[kind]), h("span", { class: "file-name" }, file.label), h("span", { class: "file-meta" }, said)));
    }
  }

  /** The picture's bytes are not a picture the phone can draw. */
  private broken(file: Linked): void {
    file.src = null;
    file.blob = null;
    file.got = 0;
    file.error = "other";
    this.deps.onResize(() => this.paint(file));
  }

  /** A chip's few words: offline, what went wrong, how far it is, or its size. */
  private said(file: Linked): string {
    if (file.error) return W.errors[file.error as keyof typeof W.errors] ?? W.errors.other;
    if (file.blob) return sizeText(file.blob.size);
    if (!this.deps.host(file.hostId).live) return W.offline;
    if (!file.meta) return "";
    return file.got && (file.wants.open || file.wants.show) ? `${Math.floor(file.got / file.meta.size * 100)}% · ${sizeText(file.meta.size)}` : sizeText(file.meta.size);
  }

  /** Lets go of the files of lines not in `drawn` (older lines scrolled far off): a redraw of the line reads them again. */
  prune(drawn: ReadonlySet<string>): void {
    for (const [key, file] of this.files) {
      if (drawn.has(file.messageId) || file === this.viewing) continue;
      for (const place of file.places.values()) this.observer?.unobserve(place);
      file.parts = []; file.blob = null; file.src = null; file.places.clear();
      this.files.delete(key);
    }
  }

  /** The chat shown (null: none): another one, and what was held of the last goes. */
  show(chat: { hostId: string; botId: string } | null): void {
    const next = chat ? `${chat.hostId}/${chat.botId}` : null;
    if (next !== this.chat) {
      if (this.chat !== null) {
        this.close();
        for (const file of this.files.values()) { file.parts = []; file.blob = null; file.src = null; file.places.clear(); }
        this.files.clear();
        this.observer?.disconnect();
        this.observer = undefined;
        this.epoch++;
      }
      this.chat = next;
    }
    // The connection may have changed: the chips say so, and what waits goes on.
    for (const file of this.files.values()) this.paint(file);
    if (this.viewing) this.paintViewer();
    void this.pump();
  }

  /** A pairing removed. */
  forget(hostId: string): void {
    this.able.delete(hostId);
    this.keepAble();
  }

  // ---------- Reading ----------

  private wanted(file: Linked): boolean {
    const { open, stat, show } = file.wants;
    if (file.error || file.blob) return false;
    return open || (stat && !file.meta) || show;
  }

  /** The preview's file, then a chip's question, then a picture. */
  private next(now: number): { file: Linked | null; later: number } {
    let best: Linked | null = null, rank = 0, later = Infinity;
    for (const file of this.files.values()) {
      if (!this.wanted(file) || !this.deps.host(file.hostId).live) continue;
      if (file.notBefore > now) { later = Math.min(later, file.notBefore - now); continue; }
      const mine = file.wants.open ? 3 : file.wants.stat && !file.meta ? 2 : 1;
      if (mine > rank) { best = file; rank = mine; }
    }
    return { file: best, later };
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const wait = this.sentAt + GAP_MS - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        const { file, later } = this.next(Date.now());
        if (!file) {
          if (this.timer) clearTimeout(this.timer);
          this.timer = later === Infinity ? null : setTimeout(() => { this.timer = null; void this.pump(); }, later);
          return;
        }
        await this.fetch(file);
      }
    } finally {
      this.pumping = false;
    }
  }

  /** One piece of `file` (or only what it is). */
  private async fetch(file: Linked): Promise<void> {
    const statOnly = !file.wants.open && !file.wants.show;
    const started = this.sentAt = Date.now();
    const answer = await this.deps.call(file.hostId, {
      botId: file.botId, messageId: file.messageId, link: file.link, offset: file.got, length: statOnly ? 0 : this.piece, ...(file.got && file.meta ? { version: file.meta.version } : {}),
    }).catch((): CallResult<FilePiece> => ({ ok: false, error: { code: "internal", message: "" } }));
    // Left, or closed, while it was out: its bytes are not wanted.
    if (this.files.get(file.key) !== file || (!statOnly && !file.wants.open && !file.wants.show)) return;
    if (!answer.ok) {
      const { code } = answer.error;
      if (code === "busy" || code === "offline") file.notBefore = Date.now() + 500;
      else if ((code === "timeout" || code === "unavailable" || code === "internal") && ++file.tries < TRIES) { file.notBefore = Date.now() + 1_000; this.piece = LEAST_PIECE; }
      else {
        file.error = Object.hasOwn(W.errors, code) ? code : "other";
        file.parts = [];
        file.got = 0;
        if (code === "changed") file.meta = null;
      }
      this.changed(file);
      return;
    }
    const piece = answer.result;
    // Asked before the preview was closed and opened again: not the piece that comes next.
    if (!statOnly && piece.offset !== file.got) return;
    file.tries = 0;
    file.meta = { kind: piece.kind, type: piece.type, size: piece.size, version: piece.version };
    if (!statOnly) {
      const bytes = fromBase64(piece.data);
      file.parts.push(bytes);
      file.got += bytes.byteLength;
      // A file's short last piece says nothing about the connection's speed.
      if (file.got < file.meta.size) {
        const ms = Math.max(1, Date.now() - started);
        this.piece = Math.round(Math.min(MOST_PIECE, this.piece * 2, Math.max(LEAST_PIECE, bytes.byteLength * PIECE_MS / ms)));
      }
      // A large picture waits for a tap.
      if (file.wants.show && !file.wants.open && file.meta.size > AUTO_PICTURE_BYTES) {
        file.wants.show = false;
        file.picture = false;
        file.parts = [];
        file.got = 0;
        for (const place of file.places.values()) place.className = "file-place";
      } else if (file.got >= file.meta.size) {
        file.blob = new Blob(file.parts, { type: file.meta.type });
        file.parts = [];
        if (file.picture && file.meta.kind === "image") file.src = await dataUrl(file.blob);
        file.wants.show = false;
      }
    }
    this.changed(file);
  }

  private changed(file: Linked): void {
    if (this.files.get(file.key) !== file) return;
    this.paint(file);
    if (this.viewing === file) this.paintViewer();
  }

  // ---------- The preview ----------

  private view(file: Linked): void {
    if (this.viewing) return;
    this.viewing = file;
    file.wants.open = true;
    file.error = null;
    file.tries = 0;
    file.notBefore = 0;
    this.back = document.activeElement;
    this.zoom = 1;
    this.content.style.width = "";
    this.content.replaceChildren();
    this.bar.name.textContent = file.name;
    this.el.setAttribute("aria-label", file.name);
    this.el.hidden = false;
    this.el.focus({ preventScroll: true });
    this.deps.history.overlayOpened(() => this.closed());
    this.paint(file);
    this.paintViewer();
    void this.pump();
  }

  /** The close button, Escape, a swipe, or the chat going away. */
  close(): void {
    if (!this.viewing) return;
    this.deps.history.overlayClosed();
    this.closed();
  }

  private closed(): void {
    const file = this.viewing;
    if (!file) return;
    this.viewing = null;
    this.el.hidden = true;
    this.shown?.pdf?.destroy();
    if (this.shown?.url) URL.revokeObjectURL(this.shown.url);
    this.shown = null;
    this.content.replaceChildren();
    this.status.replaceChildren();
    file.wants.open = false;
    // Only an inline picture stays held; anything else read for the preview goes.
    if (!file.src) { file.blob = null; file.parts = []; file.got = 0; }
    this.paint(file);
    if (this.back instanceof HTMLElement && this.back.isConnected) this.back.focus({ preventScroll: true });
  }

  private paintViewer(): void {
    const file = this.viewing!;
    this.bar.save.disabled = !file.blob;
    if (file.error) {
      if (this.status.dataset.error === file.error && this.status.querySelector(".viewer-retry")) return;
      this.status.dataset.error = file.error;
      const retry = h("button", { class: "icon-btn viewer-retry", "aria-label": W.retry, title: W.retry, onclick: () => { file.error = null; file.tries = 0; file.meta = null; this.paint(file); this.paintViewer(); void this.pump(); } }, svg(ICONS.retry, W.retry));
      this.status.replaceChildren(h("span", {}, W.errors[file.error as keyof typeof W.errors] ?? W.errors.other), retry);
      return;
    }
    if (file.blob) {
      if (!this.shown && !this.showing) void this.present(file, file.blob);
      return;
    }
    const size = file.meta?.size ?? 0;
    const words = !this.deps.host(file.hostId).live ? W.waiting : size ? `${sizeText(file.got)} / ${sizeText(size)}` : W.loading;
    let bar = this.status.querySelector<HTMLElement>(".viewer-progress");
    if (!bar) {
      bar = h("div", { class: "viewer-progress", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-label": W.loading }, h("span", {}));
      this.status.replaceChildren(bar, h("span", { class: "viewer-words" }));
    }
    const percent = size ? Math.floor(file.got / size * 100) : 0;
    bar.setAttribute("aria-valuenow", String(percent));
    (bar.firstElementChild as HTMLElement).style.width = `${percent}%`;
    this.status.querySelector(".viewer-words")!.textContent = words;
  }

  private async present(file: Linked, blob: Blob): Promise<void> {
    this.showing = true;
    const here = () => this.viewing === file && file.blob === blob;
    const say = (words: string) => this.status.replaceChildren(h("span", {}, words));
    const shown: { pdf: PdfView | null; url: string | null } = { pdf: null, url: null };
    this.status.replaceChildren();
    try {
      const kind = file.meta?.kind;
      if (kind === "image") {
        const src = file.src ?? await dataUrl(blob);
        if (!here()) return;
        this.content.replaceChildren(h("img", { src, alt: file.name }));
      } else if (kind === "video") {
        shown.url = URL.createObjectURL(blob);
        const video = h("video", { src: shown.url, controls: true, playsinline: true, preload: "metadata", "aria-label": file.name });
        video.addEventListener("error", () => { if (here()) { video.remove(); say(W.cannotPlay); } });
        this.content.replaceChildren(video);
      } else if (kind === "pdf") {
        say(W.loading);
        const url = "/pdfview.js";
        const load = this.deps.loadPdf ?? (() => import(url) as Promise<typeof import("./pdf-view")>);
        const pdf = await load().then(async (module) => here() ? module.openPdf(this.content, await blob.arrayBuffer(), this.body, W.page) : null);
        if (!here()) { pdf?.destroy(); return; }
        shown.pdf = pdf;
        this.status.replaceChildren();
      } else say(`${W.noPreview} (${sizeText(blob.size)})`);
      if (here()) this.shown = shown;
    } catch {
      if (here()) { this.shown = shown; this.content.replaceChildren(); say(W.cannotDraw); }
    } finally {
      this.showing = false;
      // Closed and another opened while this one was being drawn.
      if (this.viewing && !this.shown && this.viewing.blob && !here()) this.paintViewer();
    }
  }

  // ---------- Saving ----------

  /** A touch device with the system's share sheet (Save to Files, Photos); elsewhere the browser's download. */
  private shares(): boolean {
    return typeof navigator !== "undefined" && typeof navigator.share === "function" && typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches === true;
  }

  /** Runs inside the tap: the share sheet takes no call after a wait. */
  private save(): void {
    const file = this.viewing;
    if (!file?.blob) return;
    const whole = new File([file.blob], file.name, { type: file.blob.type });
    if (this.shares() && navigator.canShare?.({ files: [whole] })) {
      navigator.share({ files: [whole] }).catch((error: unknown) => { if ((error as Error)?.name !== "AbortError") this.download(whole); });
    } else this.download(whole);
  }

  private download(file: File): void {
    const url = URL.createObjectURL(file);
    const link = h("a", { href: url, download: file.name });
    this.el.append(link);
    link.click();
    link.remove();
    // The browser reads it after the click: freed a little later.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  // ---------- Zoom ----------

  /** Two fingers make a picture or the pages wider; the pages near the view are then drawn again. */
  private pinch(): void {
    let start: { distance: number; zoom: number; x: number; y: number } | null = null;
    let ratio = 1;
    const distance = (event: TouchEvent) => Math.hypot(event.touches[0]!.clientX - event.touches[1]!.clientX, event.touches[0]!.clientY - event.touches[1]!.clientY);
    this.body.addEventListener("touchstart", (event) => {
      if (event.touches.length !== 2 || this.viewing?.meta?.kind === "video") return;
      const box = this.body.getBoundingClientRect();
      start = { distance: distance(event), zoom: this.zoom, x: (event.touches[0]!.clientX + event.touches[1]!.clientX) / 2 - box.left, y: (event.touches[0]!.clientY + event.touches[1]!.clientY) / 2 - box.top };
      ratio = 1;
    }, { passive: true });
    this.body.addEventListener("touchmove", (event) => {
      if (!start || event.touches.length !== 2) return;
      event.preventDefault();
      ratio = Math.min(4, Math.max(1, start.zoom * distance(event) / start.distance)) / start.zoom;
      this.content.style.transformOrigin = `${this.body.scrollLeft + start.x}px ${this.body.scrollTop + start.y}px`;
      this.content.style.transform = `scale(${ratio})`;
    }, { passive: false });
    const end = () => {
      if (!start) return;
      const { x, y, zoom } = start;
      start = null;
      this.content.style.transform = "";
      if (ratio === 1) return;
      const left = (this.body.scrollLeft + x) * ratio - x, top = (this.body.scrollTop + y) * ratio - y;
      this.zoom = zoom * ratio;
      this.content.style.width = this.zoom > 1 ? `${this.zoom * 100}%` : "";
      this.body.scrollLeft = left;
      this.body.scrollTop = top;
      this.shown?.pdf?.redraw();
    };
    this.body.addEventListener("touchend", end, { passive: true });
    this.body.addEventListener("touchcancel", end, { passive: true });
  }
}

function kindOfName(name: string): Kind {
  return /\.pdf$/i.test(name) ? "pdf" : /\.(mp4|m4v|mov|webm)$/i.test(name) ? "video" : /\.(png|jpe?g|gif|webp)$/i.test(name) ? "image" : "file";
}

function fromBase64(data: string): ArrayBuffer {
  const raw = atob(data);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes.buffer;
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

