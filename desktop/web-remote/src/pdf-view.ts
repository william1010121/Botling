// The PDF preview's drawing (docs/remote-v1.md), built apart (pdfview.js, with pdf.worker.js) and loaded only when a PDF
// is opened: pdf.js (Apache-2.0), the build for older Safari. Every page has its place from the start; only the pages near
// the view hold a canvas. No scripting, no forms, no WebAssembly; a link in the document opens only when it is http(s),
// in a new tab. Fetched, from the page's own origin and only for a PDF that does not embed them: character maps (CJK
// text) and the standard fonts (never the system's by name: the page's policy takes no font address).
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import { webUrl } from "./markdown";

GlobalWorkerOptions.workerSrc = "/pdf.worker.js";

/** The most pixels one page's canvas holds (a phone's canvas memory is limited). */
const MAX_PIXELS = 4_000_000;

export interface PdfView {
  /** The pages' width changed (zoom, rotation): the ones near the view are drawn again. */
  redraw(): void;
  destroy(): void;
}

interface Page { holder: HTMLElement; near: boolean; drawn: number; canvas: HTMLCanvasElement | null }

export async function openPdf(content: HTMLElement, data: ArrayBuffer, scroller: HTMLElement, pageLabel: (page: number, pages: number) => string): Promise<PdfView> {
  const task = getDocument({ data, isEvalSupported: false, useWasm: false, enableXfa: false, cMapUrl: "/cmaps/", cMapPacked: true, standardFontDataUrl: "/standard_fonts/", useSystemFonts: false });
  // A locked document is not asked about here: it is saved and opened by the phone.
  task.onPassword = () => { void task.destroy(); };
  let doc: PDFDocumentProxy, first: { width: number; height: number };
  try {
    doc = await task.promise;
    first = (await doc.getPage(1)).getViewport({ scale: 1 });
  } catch (error) {
    void task.destroy().catch(() => undefined);
    throw error;
  }
  const pages: Page[] = [];
  let generation = 1, closed = false, drawing = false;

  const drop = (page: Page) => {
    if (page.canvas) { page.canvas.width = page.canvas.height = 0; }
    page.canvas = null;
    page.drawn = 0;
    page.holder.replaceChildren();
  };

  /** One page at a time, the first near one that is not drawn at this width. */
  const draw = async (): Promise<void> => {
    if (drawing || closed) return;
    drawing = true;
    try {
      for (;;) {
        const index = pages.findIndex((page) => page.near && page.drawn !== generation);
        if (index < 0 || closed) return;
        const page = pages[index]!, at = generation;
        const source = await doc.getPage(index + 1);
        const natural = source.getViewport({ scale: 1 });
        page.holder.style.aspectRatio = `${natural.width} / ${natural.height}`;
        const width = page.holder.clientWidth || scroller.clientWidth || natural.width;
        const wanted = width * Math.min(window.devicePixelRatio || 1, 2) / natural.width;
        const viewport = source.getViewport({ scale: Math.min(wanted, Math.sqrt(MAX_PIXELS / (natural.width * natural.height))) });
        const canvas = document.createElement("canvas");
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.setAttribute("aria-hidden", "true");
        try {
          await source.render({ canvas, viewport }).promise;
        } catch {
          // This page stays blank; the others are still drawn.
          page.drawn = at;
          continue;
        }
        const links: HTMLElement[] = [];
        for (const note of await source.getAnnotations()) {
          const url = note.subtype === "Link" && typeof note.url === "string" ? webUrl(note.url) : null;
          if (!url) continue;
          const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(note.rect) as number[];
          const link = document.createElement("a");
          link.href = url;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.setAttribute("aria-label", url);
          link.style.left = `${Math.min(x1!, x2!) / viewport.width * 100}%`;
          link.style.top = `${Math.min(y1!, y2!) / viewport.height * 100}%`;
          link.style.width = `${Math.abs(x2! - x1!) / viewport.width * 100}%`;
          link.style.height = `${Math.abs(y2! - y1!) / viewport.height * 100}%`;
          links.push(link);
        }
        if (closed || !page.near) { canvas.width = canvas.height = 0; continue; }
        const old = page.canvas;
        page.holder.replaceChildren(canvas, ...links);
        if (old) old.width = old.height = 0;
        page.canvas = canvas;
        page.drawn = at;
      }
    } finally {
      drawing = false;
    }
  };

  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const page = pages[Number((entry.target as HTMLElement).dataset.page) - 1];
      if (!page) continue;
      page.near = entry.isIntersecting;
      if (!page.near) drop(page);
    }
    void draw().catch(() => undefined);
  }, { root: scroller, rootMargin: "100% 0px" });

  for (let n = 1; n <= doc.numPages; n++) {
    const holder = document.createElement("div");
    holder.className = "pdf-page";
    holder.dataset.page = String(n);
    holder.style.aspectRatio = `${first.width} / ${first.height}`;
    holder.setAttribute("role", "group");
    holder.setAttribute("aria-label", pageLabel(n, doc.numPages));
    pages.push({ holder, near: false, drawn: 0, canvas: null });
  }
  content.replaceChildren(...pages.map((page) => page.holder));
  for (const page of pages) observer.observe(page.holder);

  return {
    redraw() { generation++; void draw().catch(() => undefined); },
    destroy() {
      closed = true;
      observer.disconnect();
      for (const page of pages) drop(page);
      void task.destroy().catch(() => undefined);
    },
  };
}
