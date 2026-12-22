// Draft cards: a successful html_preview of the chat bot's own turn is shown on the reply in progress before html_render.
// They live in the running turn's memory only (no file, no chat line, no history), so they are gone with the turn or the app.
import { createHash } from "node:crypto";
import { basename, extname, resolve } from "node:path";
import { HTML_RENDERS_PER_LINE, HTML_RESERVED_HEIGHT_MAX, HTML_RESERVED_HEIGHT_MIN, HTML_TITLE_LIMIT, type HtmlDraftView } from "../../contract/html-render";

type Source = { file?: unknown; html?: unknown };
/** What a preview drew (html-preview.ts `HtmlPreviewOutput`). */
type Shot = { document: string; contentHeight: number; pageErrors: readonly string[] };
type Draft = HtmlDraftView & { file?: string; document: string; started: number; done: number };

/** The tool's schema has checked it (a path, or none) by the time a preview or an attachment succeeded. */
const fileOf = (source: Source) => source.file === undefined ? undefined : resolve(String(source.file));

export class HtmlDrafts {
  private list: Draft[] = [];
  private clock = 0;
  private slots = 0;
  /** What html_render attached in this turn: a later preview of it draws no second copy. */
  private readonly files = new Set<string>();
  private readonly documents = new Set<string>();

  /** Taken before a preview runs, so calls that overlapped are told apart from a later call. */
  start(): number { return ++this.clock; }

  /**
   * A preview that succeeded. The same file replaces its draft. An inline one replaces the latest inline draft that had
   * finished before this call started (the model changed it); calls that overlapped are different charts. True when shown.
   */
  preview(messageId: string, source: Source, started: number, shot: Shot): boolean {
    const { document } = shot;
    const file = fileOf(source);
    if (shot.pageErrors.length || (file !== undefined && this.files.has(file)) || this.documents.has(document)) return false;
    const open = this.list.filter(draft => !draft.adoptedBy);
    let draft = file !== undefined ? open.find(each => each.file === file)
      : open.find(each => each.document === document) ?? open.filter(each => each.file === undefined && each.done < started).at(-1);
    if (draft && (draft.started > started || draft.document === document)) return false;
    if (!draft) {
      if (open.length >= HTML_RENDERS_PER_LINE) this.list.splice(this.list.indexOf(open[0]!), 1);
      draft = { id: "", slot: `p${++this.slots}`, title: "HTML", document, started, done: 0, ...(file === undefined ? {} : { file }) };
      if (file !== undefined) draft.title = basename(file, extname(file)).slice(0, HTML_TITLE_LIMIT) || "HTML";
      this.list.push(draft);
    }
    draft.id = createHash("sha256").update(JSON.stringify([messageId, "draft", draft.slot, document])).digest("hex");
    draft.height = Math.max(HTML_RESERVED_HEIGHT_MIN, Math.min(HTML_RESERVED_HEIGHT_MAX, Math.round(shot.contentHeight)));
    Object.assign(draft, { document, started, done: ++this.clock });
    return true;
  }

  /**
   * html_render attached `document` as `renderId`: it takes over the draft of the same file, else of the same document,
   * else (inline html edited after its preview) the latest inline draft. True when a draft was taken.
   */
  adopt(source: Source, document: string, renderId: string): boolean {
    const file = fileOf(source);
    if (file !== undefined) this.files.add(file);
    this.documents.add(document);
    const open = this.list.filter(draft => !draft.adoptedBy);
    const draft = open.find(each => file !== undefined && each.file === file) ?? open.find(each => each.document === document)
      ?? (source.html === undefined ? undefined : open.filter(each => each.file === undefined).at(-1));
    if (!draft) return false;
    draft.adoptedBy = renderId;
    return true;
  }

  view(): HtmlDraftView[] {
    return this.list.map(({ id, slot, title, height, adoptedBy }) => ({ id, slot, title, height, ...(adoptedBy ? { adoptedBy } : {}) }));
  }

  /** The draft's document as `chat.htmlRender` answers it; null for any other id. */
  html(id: string): string | null {
    const draft = this.list.find(each => each.id === id && !each.adoptedBy);
    return draft ? Buffer.from(draft.document, "utf8").toString("base64") : null;
  }
}
