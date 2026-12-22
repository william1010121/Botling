import { post } from "./bridge";
import { t } from "./i18n";

/**
 * A report a reply links (a .md or .html in the bot's artifacts folder), drawn as a button the user may press
 * (2026-11-21: no preview for a .md, no auto-open; the user chooses). The core hands the data of the old preview card
 * with no `src` and a `report` kind (desktop/src/core/page-preview.ts): the title, the file name and the file's URL. Pressing asks the app
 * to open it in its own view (`openReport`). Kept apart from the message body so a redesign of the chat restyles it alone.
 */
export interface ReportButtonData { url: string; title: string; name: string }

const folderIcon = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;
const reportIcon = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h6"/></svg>`;

function parse(raw: string): Record<string, unknown> | null {
  try { const data = JSON.parse(raw) as unknown; return data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null; } catch { return null; }
}

/** True when a preview entry is a report button's data: the core marks a linked .md/.html report `report` and gives it no `src`. */
export function isReportEntry(raw: string): boolean {
  const data = parse(raw);
  return !!data && (data.report === "md" || data.report === "html") && typeof data.src !== "string";
}

/** The button a report entry stands for, or null when its file is not there (or it has no URL to open). */
export function reportButtonData(raw: string): ReportButtonData | null {
  const data = parse(raw);
  if (!data || !isReportEntry(raw) || data.missing === true || typeof data.url !== "string" || !data.url) return null;
  const name = typeof data.name === "string" ? data.name : "";
  const title = typeof data.title === "string" && data.title.trim() ? data.title : name;
  return { url: data.url, title, name };
}

/** Shows the report's file selected in its folder, by the lightbox's route (`revealFile`); shim.ts counts this press as the user's. */
function revealButton(card: ReportButtonData): HTMLButtonElement {
  const mac = /Mac/i.test(navigator.platform);
  const reveal = document.createElement("button");
  reveal.type = "button";
  reveal.className = "report-reveal";
  reveal.dataset.url = card.url;
  reveal.innerHTML = folderIcon;
  reveal.title = t(mac ? "lightbox.showInFinder" : "report.showInFolder");
  reveal.setAttribute("aria-label", t(mac ? "report.revealLabel" : "report.showInFolderLabel", { title: card.title }));
  reveal.addEventListener("click", (event) => {
    // As the open button below: not also an ordinary link press.
    event.stopPropagation();
    post({ type: "revealFile", url: card.url });
  });
  return reveal;
}

export function reportCard(card: ReportButtonData): HTMLElement {
  const element = document.createElement("div");
  element.className = "report-card";
  const names = document.createElement("div");
  names.className = "report-names";
  const title = document.createElement("div");
  title.className = "report-title";
  title.textContent = card.title;
  names.append(title);
  if (card.name && card.name !== card.title) {
    const kind = document.createElement("div");
    kind.className = "report-kind";
    kind.textContent = card.name;
    names.append(kind);
  }
  const open = document.createElement("button");
  open.className = "report-open";
  open.dataset.url = card.url;
  open.innerHTML = `${reportIcon}<span></span>`;
  open.querySelector("span")!.textContent = t("report.open");
  open.setAttribute("aria-label", t("report.openLabel", { title: card.title }));
  open.addEventListener("click", (event) => {
    // The document also handles clicks on [data-url] as ordinary links.
    event.stopPropagation();
    post({ type: "openReport", url: card.url, label: card.title });
  });
  // Together, so a narrow chat moves both under the title rather than squeezing it away.
  const actions = document.createElement("div");
  // Not `.report-actions`: that is the report box's button row (chat/02).
  actions.className = "report-card-actions";
  actions.append(revealButton(card), open);
  element.append(names, actions);
  return element;
}
