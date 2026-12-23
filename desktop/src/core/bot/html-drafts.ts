// Draft cards: a successful html_preview of the chat bot's own turn is shown on the reply in progress before html_render.
// They live in the running turn's memory only (no file, no chat line, no history), so they are gone with the turn or the app.
// The same memory holds what each preview drew under a short code, which html_render takes instead of the HTML.
import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { HTML_DRAFTS_LIMIT, HTML_RENDERS_PER_LINE, HTML_RESERVED_HEIGHT_MAX, HTML_RESERVED_HEIGHT_MIN, HTML_TITLE_LIMIT, type HtmlDraftView } from "../../contract/html-render";
import type { HtmlData } from "../app-tools/html-data";
import type { KeptPreview } from "../app-tools/html-render";

/** The tool's schema has checked `data` by the time a preview or an attachment succeeded. */
type Source = { file?: unknown; html?: unknown; data?: unknown };
/** What a preview drew (html-preview.ts `HtmlPreviewOutput`). */
type Shot = { document: string; contentHeight: number; pageErrors: readonly string[] };
type Draft = HtmlDraftView & { key?: string; data?: HtmlData; stamp: string; document: string; started: number; done: number };

/** The tool's schema has checked it (a path, or none) by the time a preview or an attachment succeeded. */
const fileOf = (source: Source) => source.file === undefined ? undefined : resolve(String(source.file));
/** What makes a file's chart the same chart: the page and the data it was given (one template draws many). */
const keyOf = (source: Source) => {
  const file = fileOf(source);
  return file === undefined || source.data === undefined ? file : `${file}\0${JSON.stringify(source.data)}`;
};
/** How the data files are now: the document only names them, so a changed file is otherwise the same draft. */
const stampOf = (data: unknown) => (data as HtmlData | undefined ?? []).map(({ file }) => {
  try { const { mtimeMs, size } = statSync(file); return `${mtimeMs}:${size}`; }
  catch { return ""; }
}).join();
const reserved = (height: number) => Math.max(HTML_RESERVED_HEIGHT_MIN, Math.min(HTML_RESERVED_HEIGHT_MAX, Math.round(height)));

export class HtmlDrafts {
  private list: Draft[] = [];
  private clock = 0;
  private slots = 0;
  /** What html_render attached in this turn: a later preview of it draws no second copy. */
  private readonly files = new Set<string>();
  private readonly documents = new Set<string>();
  /** What html_render can attach by code, oldest first. */
  private readonly previews = new Map<string, KeptPreview>();

  /**
   * The code for a preview that succeeded; none with page errors. Random, so a code from an earlier turn finds nothing
   * here rather than another chart.
   */
  keep(source: Source, shot: Shot): string | undefined {
    if (shot.pageErrors.length) return undefined;
    const code = `pv-${randomBytes(6).toString("hex")}`;
    const file = fileOf(source);
    this.previews.set(code, { document: shot.document, height: reserved(shot.contentHeight), ...(file === undefined ? {} : { file }),
      ...(source.data === undefined ? {} : { data: source.data as HtmlData }) });
    if (this.previews.size > HTML_DRAFTS_LIMIT) this.previews.delete(this.previews.keys().next().value!);
    return code;
  }

  kept(code: string): KeptPreview | undefined { return this.previews.get(code); }

  /** The turn ended: no code is taken any more. */
  forget(): void { this.previews.clear(); }

  /** Taken before a preview runs, so calls that overlapped are told apart from a later call. */
  start(): number { return ++this.clock; }

  /**
   * A preview that succeeded. The same file replaces its draft. An inline one replaces the latest inline draft that had
   * finished before this call started (the model changed it); calls that overlapped are different charts. True when shown.
   */
  preview(messageId: string, source: Source, started: number, shot: Shot): boolean {
    const { document } = shot;
    const file = fileOf(source), key = keyOf(source);
    if (shot.pageErrors.length || (key !== undefined && this.files.has(key)) || this.documents.has(document)) return false;
    const open = this.list.filter(draft => !draft.adoptedBy);
    let draft = key !== undefined ? open.find(each => each.key === key)
      : open.find(each => each.document === document) ?? open.filter(each => each.key === undefined && each.done < started).at(-1);
    const stamp = stampOf(source.data);
    if (draft && (draft.started > started || draft.document === document && draft.stamp === stamp)) return false;
    if (!draft) {
      if (open.length >= HTML_RENDERS_PER_LINE) this.list.splice(this.list.indexOf(open[0]!), 1);
      draft = { id: "", slot: `p${++this.slots}`, title: "HTML", document, stamp, started, done: 0, ...(key === undefined ? {} : { key }) };
      if (file !== undefined) draft.title = basename(file, extname(file)).slice(0, HTML_TITLE_LIMIT) || "HTML";
      this.list.push(draft);
    }
    draft.id = createHash("sha256").update(JSON.stringify([messageId, "draft", draft.slot, document, stamp])).digest("hex");
    draft.height = reserved(shot.contentHeight);
    Object.assign(draft, { document, stamp, data: source.data as HtmlData | undefined, started, done: ++this.clock });
    return true;
  }

  /**
   * html_render attached `document` as `renderId`: it takes over the draft of the same file, else of the same document,
   * else (inline html edited after its preview) the latest inline draft. True when a draft was taken.
   */
  adopt(source: Source, document: string, renderId: string): boolean {
    const key = keyOf(source);
    if (key !== undefined) this.files.add(key);
    this.documents.add(document);
    const open = this.list.filter(draft => !draft.adoptedBy);
    const draft = open.find(each => key !== undefined && each.key === key) ?? open.find(each => each.document === document)
      ?? (source.html === undefined ? undefined : open.filter(each => each.key === undefined).at(-1));
    if (!draft) return false;
    draft.adoptedBy = renderId;
    return true;
  }

  view(): HtmlDraftView[] {
    return this.list.map(({ id, slot, title, height, adoptedBy }) => ({ id, slot, title, height, ...(adoptedBy ? { adoptedBy } : {}) }));
  }

  /** The data files the draft's preview was given. */
  data(id: string): HtmlData | undefined {
    return this.list.find(each => each.id === id && !each.adoptedBy)?.data;
  }

  /** The draft's document as `chat.htmlRender` answers it; null for any other id. */
  html(id: string): string | null {
    const draft = this.list.find(each => each.id === id && !each.adoptedBy);
    return draft ? Buffer.from(draft.document, "utf8").toString("base64") : null;
  }
}
