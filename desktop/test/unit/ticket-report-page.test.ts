// The pane's report buttons (src/main/ticket-report-page.ts through link.open): a ticket's own report and a merged part's,
// report.md with its cards or report.html, drawn in the app's report view; nothing reached through a link.
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { Command } from "../../src/contract";
import { linkCommands } from "../../src/main/commands/links";
import type { MainCommandContext } from "../../src/main/commands/context";
import { ticketReportPage } from "../../src/main/ticket-report-page";
import { foreign } from "../helpers/typed-fakes";
import { tempDir } from "../helpers";

vi.mock("electron", () => ({ shell: { showItemInFolder: vi.fn(), openPath: vi.fn(async () => ""), openExternal: vi.fn(async () => {}) } }));

function project() {
  const folder = tempDir("report-page");
  const own = join(folder, ".bot", "tickets", "T-01");
  const part = join(own, "merged", "T-02");
  mkdirSync(join(part, "cards"), { recursive: true });
  writeFileSync(join(own, "report.html"), "<p>own </script> report</p>");
  writeFileSync(join(part, "report.md"), '# Part\n\n<render file="cards/s1.html"/>\n');
  writeFileSync(join(part, "cards", "s1.html"), "<b>a card</b>");
  return { folder, own, part };
}

const page = (path: string) => ticketReportPage(pathToFileURL(path).href, () => "/* draw */", "dark");

function open() {
  const added: { html: string; csp?: string }[] = [];
  const context = foreign<MainCommandContext>({
    core: { call: async () => ({ result: true, linked: true }) }, openedResults: [], browserFor: () => null,
    addPage: (html: string, _panel: boolean, _markdown: boolean, _id: undefined, csp?: string) => { added.push({ html, csp }); return "botling-card://page/x"; },
    reportTheme: () => "dark", appDark: () => true, reportPageScript: () => "/* draw */",
  });
  const { handlers } = linkCommands(context);
  const press = (path: string) => handlers["link.open"]!(foreign<Command>({
    type: "link.open", botId: "bot-a", source: "user", url: pathToFileURL(path).href, report: true,
  }) as never, foreign({}));
  return { added, press };
}

describe("a ticket's report from the pane", () => {
  it("opens the ticket's own HTML report and a merged part's Markdown report with its cards", async () => {
    const { own, part } = project(), app = open();
    await expect(app.press(join(own, "report.html"))).resolves.toEqual({ opened: true, previewURL: "botling-card://page/x" });
    await expect(app.press(join(part, "report.md"))).resolves.toEqual({ opened: true, previewURL: "botling-card://page/x" });
    expect(app.added[0]!.html).toContain('"format":"html"');
    expect(app.added[1]!.html).toContain('"format":"md"');
    expect(app.added[1]!.html).toContain("a card");
  });

  it("runs the drawing script and the call only, whatever the report holds", () => {
    const { own } = project();
    const made = page(join(own, "report.html"))!;
    const scripts = [...made.html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(found => found[1]!);
    expect(scripts).toHaveLength(2);
    for (const script of scripts) expect(made.csp).toContain(`'sha256-${createHash("sha256").update(script).digest("base64")}'`);
    expect(made.csp).toContain("default-src 'none'");
    expect(made.csp).not.toContain("script-src 'unsafe-inline'");
  });

  it("reads nothing reached through a link, and no other file", () => {
    const { folder, own, part } = project(), outside = tempDir("outside");
    writeFileSync(join(outside, "report.md"), "# secret");
    writeFileSync(join(part, "notes.md"), "# n");
    expect(page(join(part, "notes.md"))).toBeNull();
    mkdirSync(join(own, "merged", "T-03"));
    symlinkSync(join(outside, "report.md"), join(own, "merged", "T-03", "report.md"));
    expect(page(join(own, "merged", "T-03", "report.md"))).toBeNull();
    symlinkSync(outside, join(folder, ".bot", "tickets", "T-04"));
    expect(page(join(folder, ".bot", "tickets", "T-04", "report.md"))).toBeNull();
    // A card that is a link is drawn as missing.
    writeFileSync(join(outside, "card.html"), "secret card");
    writeFileSync(join(part, "report.md"), '<render file="cards/s2.html"/>\n');
    symlinkSync(join(outside, "card.html"), join(part, "cards", "s2.html"));
    expect(page(join(part, "report.md"))!.html).not.toContain("secret card");
  });
});
