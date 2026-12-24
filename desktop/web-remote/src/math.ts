// Formulas on the Remote v1 page (docs/remote-v1.md, "Formulas"). A formula is a span holding its source as written
// until KaTeX (katex.js, katex.css and its fonts, the page's own files) has come, then typeset in place. Source that
// does not come or cannot be typeset stays: never a blank.

type Drawer = Pick<typeof import("./katex-view"), "draw">;

/** A load that failed is tried again by a formula drawn at least this much later (ms). */
const RETRY_MS = 5_000;

let load: () => Promise<Drawer> = fromPage;
let drawer: Drawer | null = null;
let loading = false;
let failedAt = -Infinity;
let tries = 0;
let around: (change: () => void) => void = (change) => change();
const waiting = new Set<HTMLElement>();
const unmeasured = new Set<HTMLElement>();
let copying: Document | null = null;

/** The stylesheet first: typeset nodes without it show every formula twice, unplaced. */
async function fromPage(): Promise<Drawer> {
  // A browser may remember a failed import of an address: each try has its own.
  const again = tries++ ? `?try=${tries}` : "";
  await new Promise<void>((done, fail) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = `/katex.css${again}`;
    link.onload = () => done();
    link.onerror = () => { link.remove(); fail(new Error("katex.css did not load")); };
    document.head.append(link);
  });
  const url = `/katex.js${again}`;
  return import(url) as Promise<Drawer>;
}

/** Tests give their own typesetter; with none, the page's is loaded again from the start. */
export function useMathLoader(next: () => Promise<Drawer> = fromPage): void {
  load = next;
  drawer = null;
  loading = false;
  failedAt = -Infinity;
  waiting.clear();
  unmeasured.clear();
}

/** `run` wraps what changes the height of formulas already on screen (the chat keeps its place). */
export function onMathDraw(run: (change: () => void) => void): void {
  around = run;
}

function paint(el: HTMLElement): void {
  const display = el.dataset.math === "display";
  try {
    drawer!.draw(el, el.dataset.tex!, display);
  } catch {
    el.dataset.bad = "";
    return;
  }
  el.dataset.done = "";
  if (display) return;
  // Whether it fits its line is seen once it is on the page.
  if (!unmeasured.size) requestAnimationFrame(fit);
  unmeasured.add(el);
}

/**
 * An inline formula stays in its line, where KaTeX breaks it at its relations. A piece of it wider than the line could
 * only push the page sideways, so that formula gets a scrolling box of its own (remote.css, `data-wide`).
 */
function fit(): void {
  const wide = [...unmeasured].filter((el) => {
    if (!el.isConnected) return false;
    let block = el.parentElement;
    while (block && getComputedStyle(block).display === "inline") block = block.parentElement;
    const room = block?.clientWidth ?? 0;
    return room > 0 && [...el.querySelectorAll(".katex-base")].some((piece) => piece.getBoundingClientRect().width > room);
  });
  unmeasured.clear();
  if (wide.length) around(() => { for (const el of wide) el.dataset.wide = ""; });
}

function fetchDrawer(): void {
  if (loading || Date.now() - failedAt < RETRY_MS) return;
  loading = true;
  const asked = load;
  void asked().then((got) => {
    if (asked !== load) return;
    drawer = got;
    loading = false;
    around(() => { for (const el of waiting) paint(el); });
    waiting.clear();
    // The fonts come after the first formulas are placed and change their size a little.
    document.fonts?.addEventListener?.("loadingdone", () => around(() => undefined));
  }, () => {
    if (asked !== load) return;
    loading = false;
    failedAt = Date.now();
    // Those no longer on screen are drawn anew if they come back.
    for (const el of waiting) if (!el.isConnected) waiting.delete(el);
  });
}

/** One formula. `source` is it as written, delimiters and all. */
export function mathNode(tex: string, display: boolean, source: string): HTMLElement {
  const el = document.createElement("span");
  el.className = "math";
  el.dataset.math = display ? "display" : "inline";
  el.dataset.tex = tex;
  // dom.ts `morph` leaves a node so named as it is: a typeset formula stays through redraws, a changed one is another.
  el.dataset.own = `${el.dataset.math} ${source}`;
  el.textContent = source;
  if (copying !== document) {
    copying = document;
    document.addEventListener("copy", copyTeX);
  }
  if (drawer) paint(el);
  else {
    waiting.add(el);
    fetchDrawer();
  }
  return el;
}

/** A formula's source as written (its name is its kind, a space, its source). */
const sourceOf = (el: Element): string => el.getAttribute("data-own")!.replace(/^\S+ /, "");

/** The words of a selection, each formula in it (or around it) as its TeX; null when it has no formula. */
export function selectionText(selection: Selection): string | null {
  if (selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  const common = range.commonAncestorContainer;
  const inside = (common instanceof Element ? common : common.parentElement)?.closest(".math");
  if (inside) return sourceOf(inside);
  const part = range.cloneContents();
  const found = part.querySelectorAll(".math");
  if (!found.length) return null;
  for (const el of found) el.replaceWith(el.getAttribute("data-math") === "display" ? `\n${sourceOf(el)}\n` : sourceOf(el));
  // A cloned piece has no layout: blocks and breaks become line ends by hand.
  for (const br of part.querySelectorAll("br")) br.replaceWith("\n");
  for (const block of part.querySelectorAll("p, li, h1, h2, h3, h4, h5, h6, pre, tr")) block.append("\n");
  return (part.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}

function copyTeX(event: ClipboardEvent): void {
  const selection = document.getSelection();
  const text = selection && event.clipboardData ? selectionText(selection) : null;
  if (text === null) return;
  event.clipboardData!.setData("text/plain", text);
  event.preventDefault();
}
