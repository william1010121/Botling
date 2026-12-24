// A ticket's report opened from the chat's ticket pane (its own, or one of a ticket merged into it): report.md with its
// cards, or report.html, drawn by the 研究工單 tab's own code (botling.tickets report-page.ts) in a page of the app's report
// view. The files are read by the tickets store's one reader; the page runs that drawing script and nothing else.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { findReport, readFoundReport } from "../../plugin-sdk/tickets/store";

const inline = (script: string) => script.replace(/<\/script/gi, "<\\/script");
const hash = (script: string) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`;

/** The page of the report `url` names, or null when it names no ticket report; `script`: the plugin's bin/report-page.js. */
export function ticketReportPage(url: string, script: () => string, theme: "dark" | "light"): { html: string; csp: string } | null {
  let path = url;
  if (/^file:/i.test(url)) { try { path = fileURLToPath(url.replace(/[?#].*$/, "")); } catch { return null; } }
  const found = findReport(path);
  const report = found && readFoundReport(found);
  if (!report) return null;
  const data = report.format === "md" ? { format: "md", text: report.text, cards: Object.fromEntries(report.cards) } : { format: "html", text: report.text };
  const draw = inline(script());
  const call = `ticketReport(${JSON.stringify({ ...data, theme }).replace(/</g, "\\u003c")})`;
  // The frame the report is drawn in (srcdoc) inherits this policy as well as carrying its own.
  const csp = `default-src 'none'; script-src ${hash(draw)} ${hash(call)}; style-src 'unsafe-inline'; img-src data:; font-src data:; `
    + "form-action 'none'; base-uri 'none'";
  return {
    html: `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden}`
      + `</style></head><body><script>${draw}</script><script>${call}</script></body></html>`,
    csp,
  };
}

export const reportPageScript = (builtinPlugins: string) => () => readFileSync(`${builtinPlugins}/botling.tickets/bin/report-page.js`, "utf8");
