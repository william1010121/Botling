import { t } from "./i18n";

/**
 * A long bot reply is read in the chat itself (2026-11-21: long results are written in the reply, not in a .md file).
 * Folding uses a deterministic 2× DOM height rule anchored on `--long-reply-fold` (default `11rem`): a reply folds to
 * `var(--long-reply-fold)` only when `!opened.has(key) && scrollHeight >= foldPx * 2`. The words stay whole in the page
 * (folding is CSS only), so Find, selection and copy see all of it.
 */
export const LONG_REPLY_FOLD_VAR = "--long-reply-fold";
export const LONG_REPLY_DEFAULT_REM = 11;
export const LONG_REPLY_FOLD_MULTIPLIER = 2;

/** Piece keys (message id/piece number) whose long reply the user opened; a redraw of the same message keeps the choice. */
const opened = new Set<string>();

/** Pure 2× DOM height predicate: folds only when measured scrollHeight reaches at least twice the fold height. */
export function shouldFoldHeight(scrollHeight: number, foldHeight: number): boolean {
  if (!Number.isFinite(scrollHeight) || !Number.isFinite(foldHeight)) return false;
  if (scrollHeight <= 0 || foldHeight <= 0) return false;
  return scrollHeight >= foldHeight * LONG_REPLY_FOLD_MULTIPLIER;
}

function rootFontSizePx(): number {
  const raw = typeof getComputedStyle === "function"
    ? parseFloat(getComputedStyle(document.documentElement).fontSize)
    : NaN;
  return Number.isFinite(raw) && raw > 0 ? raw : 16;
}

/** Resolve `--long-reply-fold` to pixels for `element`, falling back to `11rem` when styles are not computed. */
export function resolveFoldPx(element: HTMLElement): number {
  const rootPx = rootFontSizePx();
  if (typeof getComputedStyle === "function") {
    const raw = getComputedStyle(element).getPropertyValue(LONG_REPLY_FOLD_VAR).trim()
      || getComputedStyle(document.documentElement).getPropertyValue(LONG_REPLY_FOLD_VAR).trim();
    if (raw) {
      const num = parseFloat(raw);
      if (Number.isFinite(num) && num > 0) {
        if (raw.endsWith("px")) return num;
        if (raw.endsWith("rem")) return num * rootPx;
        if (raw.endsWith("em")) {
          const emPx = parseFloat(getComputedStyle(element).fontSize);
          return num * (Number.isFinite(emPx) && emPx > 0 ? emPx : rootPx);
        }
      }
    }
  }
  return LONG_REPLY_DEFAULT_REM * rootPx;
}

/**
 * Wrap a bot reply's markdown element in a height-measured container that folds to `var(--long-reply-fold)` only when
 * its rendered DOM height reaches at least 2× the fold height and the user has not expanded `messageId`.
 * Pass `forceOpen = true` (a reply with a chart card in it) to auto-expand without clipping.
 */
export function longReply(content: HTMLElement, messageId: string, forceOpen = false): HTMLElement {
  if (forceOpen) opened.add(messageId);
  const wrap = document.createElement("div");
  wrap.className = "long-reply-wrap";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "long-reply-toggle";
  toggle.hidden = true;
  toggle.setAttribute("aria-expanded", "false");

  // Folding changes the layout the height was measured in (a board's scrollbar goes and the words get wider), so the
  // folded reply may measure short, unfold, and measure tall again, for ever. So a long reply unfolds only when it also
  // measures shorter than it did right after it was last folded or opened: its content shrank (a chart drawn over its
  // source, a card closed) or got wider. Scroll heights are whole pixels: the same layout gives the same number.
  let shownHeight = Infinity; // Infinity: not long
  const measureHeight = () => Math.max(wrap.scrollHeight, content.scrollHeight);

  const show = (open: boolean) => {
    wrap.classList.toggle("collapsed", !open);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.textContent = t(open ? "longReply.collapse" : "longReply.expand");
  };

  toggle.addEventListener("click", () => {
    const open = wrap.classList.contains("collapsed");
    if (open) opened.add(messageId);
    else opened.delete(messageId);
    show(open);
    shownHeight = measureHeight(); // another layout: a fresh height to shrink from
  });

  wrap.append(content);
  const box = document.createElement("div");
  box.className = "long-reply-box";
  box.append(wrap, toggle);

  const measure = () => {
    if (!wrap.isConnected) return;
    const height = measureHeight();
    // A reply with no measured height never folds (shouldFoldHeight), so its fold height is not looked up: the style
    // read costs a computed-style pass per row, and a page of rows mounted at once (history paging) pays it per row.
    const tall = height > 0 && shouldFoldHeight(height, resolveFoldPx(wrap));
    if (!tall && height >= shownHeight) return;
    const wasLong = wrap.classList.contains("long-reply");
    wrap.classList.toggle("long-reply", tall);
    if (!tall) {
      shownHeight = Infinity;
      wrap.classList.remove("collapsed");
      toggle.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
      return;
    }
    toggle.hidden = false;
    show(opened.has(messageId));
    // Just folded: read now, with the fold on. The observer may not fire for the fold, and by its next call a chart may
    // have been drawn.
    shownHeight = wasLong ? Math.min(shownHeight, height) : measureHeight();
  };

  requestAnimationFrame(measure);
  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(measure);
    observer.observe(content);
  }
  return box;
}
