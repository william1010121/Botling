// The page the chat's ticket pane opens a report in (src/main/ticket-report-page.ts): the same document the 研究工單 tab
// draws (report-md-frame.ts for report.md and its cards, report-frame.ts for report.html), in a frame that fills the view
// and scrolls by itself. The frame has no sandbox permission at all, so no script runs in it. Built as a browser script
// (build.json `web` bundle) that main puts inline in the page.
import { reportDocument } from "./report-frame";
import { reportBackdropCss, reportMdDocument } from "./report-md-frame";

export type ReportPageData = { theme: "dark" | "light" } & (
  { format: "md"; text: string; cards: Record<string, string | null> } | { format: "html"; text: string });

function draw(data: ReportPageData) {
  const frame = document.createElement("iframe");
  frame.title = "工單研究報告";
  frame.setAttribute("sandbox", "");
  Object.assign(frame.style, { display: "block", width: "100%", height: "100%", border: "0", colorScheme: data.theme });
  const html = data.format === "md" ? reportMdDocument(data.text, new Map(Object.entries(data.cards))) : reportDocument(data.text).replace("<head>", `<head><style>${reportBackdropCss()}</style>`);
  // The tab's frame is as tall as its report and hides its own scrollbar; this one is the view's scroll area.
  frame.srcdoc = html.replace("</head>", "<style>html{scrollbar-width:auto}body{padding-left:14px;padding-right:14px}</style></head>");
  document.body.append(frame);
}

(globalThis as { ticketReport?: typeof draw }).ticketReport = draw;
