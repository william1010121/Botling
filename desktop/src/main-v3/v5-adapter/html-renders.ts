// Core v5's `html_render` attachments (core-v5 visuals/, `PilotMessage.htmlRenders`) in the v3 window's chat, through v3's own
// card slot: each ref becomes one `DisplayView` of the built-in component `HTML_RENDER_COMPONENT`, which the chat draws like
// any library component (a sandboxed `botling-card://page/<token>` frame under COMPONENT_CSP, renderer/chat-frame/
// component-frames.ts). That card is trusted code of this file; it puts the render's document into a nested
// `<iframe sandbox="allow-scripts">` (opaque origin: no access to the card, the chat or the app page, no storage, no
// popups, no top navigation). The document is Core v5's own (`renderDocument`): offline CSP first in its head, WebRTC
// removed, author `<meta>`/`<base>`/frames stripped; this file refuses one whose head does not start with such a policy
// (`offlineDocument`). It inherits the card page's policy too (connect-src 'none'), and the app's `will-frame-navigate`
// refuses any navigation it starts. Its height comes only from that frame's own `botling-html-height` message, bounded to
// 1–4096 px (as the Pilot window's renderer/pilot/html-render.tsx), and its light/dark follows the chat's look.
//
// Documents are read from Core v5 (`GET /api/bots/:project/html-renders/:id`, socket only) before a snapshot or a history page
// is applied, only for the refs that project's own rows name, and kept here by project and id (a bounded LRU; a machine
// switch drops all). A ref whose document is missing, refused or not read yet still shows: its title and a note.
import type { DisplayView } from "../../contract";
import type { PilotHtmlRender } from "../../contract/pilot";

import {
  HTML_RENDERS_PER_LINE, HTML_RENDER_COMPONENT, HTML_RENDER_ID, HTML_REQUEST_ID, offlineDocument,
} from "../../contract/html-render";
export {
  HTML_DOCUMENT_LIMIT, HTML_MAX_HEIGHT, HTML_RENDER_COMPONENT, HTML_RENDER_INFO, offlineDocument, offlinePolicy,
} from "../../contract/html-render";

/** What the window keeps of documents at once (base64 characters); the least recently used go first. */
const KEPT_CHARS = 32 * 1024 * 1024;
const READ_LANES = 4;

export type HtmlRead = (projectId: string, id: string) => Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }>;

/** Whether `id` may name a render in a request path (L-006): 64 lowercase hex, nothing else. */
export function renderIdOk(id: unknown): id is string {
  return typeof id === "string" && HTML_RENDER_ID.test(id);
}

export function renderProjectOk(projectId: unknown): projectId is string {
  return typeof projectId === "string" && HTML_REQUEST_ID.test(projectId);
}

/** The path Core v5 serves a render at, or null for an id or project that may not form one. */
export function htmlRenderPath(projectId: string, id: string): string | null {
  return renderProjectOk(projectId) && renderIdOk(id) ? `/api/bots/${projectId}/html-renders/${id}` : null;
}

/** Documents by project and render id, read once (a refused or missing one is not asked for again until a machine switch). */
export class HtmlRenderStore {
  /** `<project>/<id>` → the document as base64, least recently used first. */
  private readonly kept = new Map<string, string>();
  private chars = 0;
  private readonly refused = new Set<string>();
  private readonly reading = new Map<string, Promise<void>>();
  private epoch = 0;

  constructor(private readonly read: HtmlRead | null, private readonly audit: (entry: string) => void = () => undefined,
    private readonly limit = KEPT_CHARS) {}

  /** Another machine went on screen: nothing of the old one is shown, and reads still under way are dropped when they settle. */
  clear(): void {
    this.epoch += 1;
    this.kept.clear();
    this.chars = 0;
    this.refused.clear();
    this.reading.clear();
  }

  /** Reads the documents of `refs` (rows of project `projectId`) that are not kept yet; never throws. */
  async load(projectId: string, refs: Iterable<PilotHtmlRender>): Promise<void> {
    if (!this.read || !renderProjectOk(projectId)) return;
    const wanted = new Set<string>();
    for (const ref of refs) {
      if (!renderIdOk(ref.id)) continue;
      const key = `${projectId}/${ref.id}`;
      if (!this.kept.has(key) && !this.refused.has(key)) wanted.add(ref.id);
    }
    const ids = [...wanted];
    let next = 0;
    const lane = async () => { while (next < ids.length) await this.fetchOne(projectId, ids[next++]!); };
    await Promise.all(Array.from({ length: Math.min(READ_LANES, ids.length) }, lane));
  }

  private fetchOne(projectId: string, id: string): Promise<void> {
    const key = `${projectId}/${id}`;
    const running = this.reading.get(key);
    if (running) return running;
    const epoch = this.epoch;
    const work = (async () => {
      let result: Awaited<ReturnType<HtmlRead>>;
      try { result = await this.read!(projectId, id); } catch { result = { ok: false, status: 503 }; }
      // A machine switch meanwhile (CS-02): this read is the old machine's.
      if (epoch !== this.epoch) return;
      if (!result.ok) {
        // Gone or not this project's (404), or not a path it takes (400): asked again only after a machine switch.
        if (result.status === 404 || result.status === 400 || result.status === 413) this.refused.add(key);
        return;
      }
      const document = offlineDocument(result.bytes);
      if (document === null) {
        this.refused.add(key);
        this.audit(`Core v5 html_render ${id.slice(0, 12)} of ${JSON.stringify(projectId)} refused: not an offline document`);
        return;
      }
      this.keep(key, Buffer.from(document, "utf8").toString("base64"));
    })().finally(() => { if (this.reading.get(key) === work) this.reading.delete(key); });
    this.reading.set(key, work);
    return work;
  }

  private keep(key: string, base64: string): void {
    this.drop(key);
    this.kept.set(key, base64);
    this.chars += base64.length;
    for (const [old, value] of this.kept) {
      if (this.chars <= this.limit || old === key) break;
      this.kept.delete(old);
      this.chars -= value.length;
    }
  }

  private drop(key: string): void {
    const value = this.kept.get(key);
    if (value === undefined) return;
    this.kept.delete(key);
    this.chars -= value.length;
  }

  /** A kept document (base64), now the most recently used; undefined when it is not kept. */
  private take(projectId: string, id: string): string | undefined {
    const key = `${projectId}/${id}`;
    const value = this.kept.get(key);
    if (value === undefined) return undefined;
    this.kept.delete(key);
    this.kept.set(key, value);
    return value;
  }

  /** The cards a line shows for its refs, in order (at most 8): each with its document, or its title and a note. */
  displays(projectId: string, refs: readonly PilotHtmlRender[] | undefined): DisplayView[] {
    return (refs ?? []).slice(0, HTML_RENDERS_PER_LINE).map((ref) => {
      const title = typeof ref.title === "string" ? ref.title.slice(0, 120) : "";
      const html = renderProjectOk(projectId) && renderIdOk(ref.id) ? this.take(projectId, ref.id) : undefined;
      return htmlRenderDisplay(title, html);
    });
  }

  /** What a line's cards show, as one string: a line is told again when it changes (a document read, refs moved). */
  signature(projectId: string, refs: readonly PilotHtmlRender[] | undefined): string {
    if (!refs?.length) return "";
    return JSON.stringify(refs.slice(0, HTML_RENDERS_PER_LINE).map((ref) => [ref.id, ref.title, this.kept.has(`${projectId}/${ref.id}`)]));
  }
}

export function htmlRenderDisplay(title: string, html: string | undefined): DisplayView {
  return {
    name: HTML_RENDER_COMPONENT, data: JSON.stringify(html === undefined ? { title } : { title, html }), at: null,
    command: null, folder: null, detail: null, card: null, status: null, error: null, ranAt: null, images: null, every: null,
  };
}
