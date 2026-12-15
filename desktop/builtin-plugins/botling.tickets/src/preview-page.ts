// The page `report --preview` draws in headless Chrome (preview.ts): the report as the tab's frame shows it (report-md-frame.ts,
// the same document, styles and card shadow roots), at the width given. Built as a browser script (build.json `web` bundle)
// that the CLI puts inline in the page. The frame allows same origin (never scripts) only so the page can measure its height;
// what is drawn in it is the tab's own document, whose policy allows no script either.
import { reportMdDocument } from "./report-md-frame";

export type PreviewData = { text: string; cards: Record<string, string | null>; theme: "dark" | "light"; width: number; height: number; top: number };

function draw(data: PreviewData) {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-same-origin");
  Object.assign(frame.style, {
    position: "absolute", left: "0", top: -data.top + "px", width: data.width + "px", height: data.height + "px",
    border: "0", colorScheme: data.theme,
  });
  frame.addEventListener("load", () => {
    const root = frame.contentDocument?.documentElement;
    // The whole report's height, read by the CLI's first pass from the dumped DOM.
    if (root) document.body.dataset.height = String(Math.ceil(root.scrollHeight));
  });
  frame.srcdoc = reportMdDocument(data.text, new Map(Object.entries(data.cards)));
  document.body.append(frame);
}

(globalThis as { ticketPreview?: typeof draw }).ticketPreview = draw;
