// A picture or video a line shows whose file was deleted since (user decision 2026-12-15: Botling keeps no copy of a
// posted file, so a line shows the file as it is now, and a deleted one is gone). The line then shows a one-line label,
// 「檔案已刪除」, instead of a dead player or a broken picture.
//
// Why a probe: the page cannot read the response (the chat page's policy has `connect-src 'none'`) and a picture or
// video that fails to load says nothing of why. After one fails, the host's probe URL (`setGoneProbe`; desktop:
// contract/attachment-url.ts `goneProbeURL`) is loaded as a picture: it loads only when the file is deleted. Anything
// else (offline, refused, another error) leaves the element as it was, or what the caller shows for it.
import { t } from "./i18n";

let goneProbe: (src: string) => string | null = () => null;

/** How the host asks whether a failed picture's file was deleted: its probe URL, or null when it cannot tell. */
export function setGoneProbe(probe: (src: string) => string | null): void {
  goneProbe = probe;
}

/** Calls back with whether the file behind a picture or video source that failed to load was deleted. */
export function whetherDeleted(src: string, then: (deleted: boolean) => void): void {
  const probe = src ? goneProbe(src) : null;
  if (!probe) { then(false); return; }
  const image = new Image();
  image.addEventListener("load", () => then(true), { once: true });
  image.addEventListener("error", () => then(false), { once: true });
  image.src = probe;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const FILE_X_PATHS = ["M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z", "M14 3v5h5", "m9.5 12.5 5 5", "m14.5 12.5-5 5"];

/** The crossed-out file icon (13 px, the stroke of the chat's other icons), built as nodes. */
function fileX(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  const attrs: Record<string, string> = {
    width: "13", height: "13", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
  };
  for (const [name, value] of Object.entries(attrs)) svg.setAttribute(name, value);
  for (const d of FILE_X_PATHS) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/** The label a deleted file's picture or video becomes: 「檔案已刪除」, with the file's name on hover. */
export function deletedLabel(name: string): HTMLElement {
  const label = document.createElement("span");
  label.className = "file-chip gone";
  label.append(fileX(), t("messages.fileDeleted"));
  if (name) {
    label.title = name;
    label.setAttribute("aria-label", `${name} · ${t("messages.fileDeleted")}`);
  }
  return label;
}

/** Puts the deleted label (or, when the file is not deleted, `otherwise()` if given) in place of a media element that failed. */
export function replaceFailedMedia(media: HTMLImageElement | HTMLVideoElement, name: string, otherwise?: () => HTMLElement): void {
  whetherDeleted(media.getAttribute("src") ?? "", (deleted) => {
    if (!media.isConnected) return;
    if (deleted) media.replaceWith(deletedLabel(name));
    else if (otherwise) media.replaceWith(otherwise());
  });
}

const MARKDOWN_MEDIA = "img.media, video.media";

/**
 * Watches the pictures and videos a line's text shows (`markdown.ts` `mediaHTML`): one that fails to load and whose
 * file was deleted becomes the deleted label. An attachment strip's own (message-body.ts) handles its own.
 */
export function installDeletedMedia(root: Document): void {
  root.addEventListener("error", (event) => {
    const media = event.target;
    if (!(media instanceof HTMLImageElement || media instanceof HTMLVideoElement)) return;
    if (!media.matches(MARKDOWN_MEDIA) || media.closest(".attachments")) return;
    replaceFailedMedia(media, media.getAttribute("alt") || media.getAttribute("aria-label") || "");
  }, true);
}
